import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { deleteEnvironment, openProject, patientRequests } from '#scripts/ci-environment.mjs';
import { appendGithubOutput } from '#scripts/github-output.mjs';

/*
 * The keys permit-node's CI gives its environments: node-sdk-ci-<run id>-<attempt>-n<label> from
 * ci.yaml, node-sdk-ci-<run id>-e2e-<attempt>-n<label> from backend-e2e.yaml, both also with the
 * suffix of an environment the integration suite creates, and node-acceptance-<run id>-<attempt>
 * from jobs that CI no longer has. Other repositories' CI shares the project, so the sweep takes no
 * other key.
 */
const ciKeyPattern = /^(?:node-sdk-ci-\d+(?:-[a-z0-9]+)+|node-acceptance-\d+-\d+)$/u;
// A younger environment may belong to a run that is still using it.
const minimumAgeHours = 1;
const perPage = 100;
const maxPages = 50;
const listPatienceMs = 180_000;
const environmentPatienceMs = 180_000;
const msPerHour = 3_600_000;

/** The sweep cannot run, or cannot see the environments. Maps to exit code 2. */
class UnusableSweepError extends Error {
  name = 'UnusableSweepError';
}

function isEnvironment(value) {
  return typeof value === 'object' && value !== null && typeof value.id === 'string';
}

async function openCiProject(options) {
  try {
    return await openProject({ ...options, patience: { remainingMs: listPatienceMs } });
  } catch (error) {
    throw new UnusableSweepError(error.message, { cause: error });
  }
}

async function listEnvironments({ request, projectId, sleep }) {
  const patience = { remainingMs: listPatienceMs };
  const { send } = patientRequests({ request, patience, sleep });
  const found = new Map();
  for (let page = 1; page <= maxPages; page += 1) {
    const path = `/v2/projects/${projectId}/envs?page=${page}&per_page=${perPage}`;
    const reply = await send({ method: 'GET', path });
    if (reply?.status !== 200) {
      const got = reply === undefined ? 'no HTTP response' : `HTTP ${reply.status}`;
      throw new UnusableSweepError(`Listing the CI project's environments got ${got}.`);
    }
    if (!Array.isArray(reply.body) || !reply.body.every(isEnvironment)) {
      throw new UnusableSweepError(`Page ${page} of the environments is not a list of them.`);
    }
    const known = found.size;
    for (const environment of reply.body) found.set(environment.id, environment);
    // An API that ignored the page number would repeat a full page, which adds nothing.
    if (reply.body.length < perPage || found.size === known) return [...found.values()];
  }
  throw new UnusableSweepError(`The environments fill more than ${maxPages} pages.`);
}

/**
 * Picks the environments that permit-node's CI made and that no run can still be using.
 * @param environments - The CI project's environments, as the API lists them.
 * @param now - The current time in milliseconds.
 * @param maxAgeHours - The age an environment must pass to be a leftover.
 * @returns The leftovers with their age, and the keys kept for being younger or having no date.
 */
export function selectLeftovers(environments, now, maxAgeHours) {
  const leftovers = [];
  const young = [];
  const undated = [];
  const ciEnvironments = environments.filter(
    ({ key }) => typeof key === 'string' && ciKeyPattern.test(key),
  );
  for (const { id, key, created_at: createdAt } of ciEnvironments) {
    const created = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
    const ageHours = (now - created) / msPerHour;
    if (Number.isNaN(created)) undated.push(key);
    else if (ageHours > maxAgeHours) leftovers.push({ id, key, created, ageHours });
    else young.push(key);
  }
  return { leftovers, young, undated };
}

function summarize({ selection, results, maxAgeHours, deleting }) {
  const mode = deleting ? 'delete' : 'list only, which deletes nothing';
  const lines = [
    '### Scratch environment sweep',
    '',
    `Mode: ${mode}. A leftover is an environment that permit-node's CI made in the CI project ` +
      `and that is older than ${maxAgeHours} hours.`,
    '',
  ];
  if (selection.leftovers.length === 0) {
    lines.push('No leftover.');
  } else {
    lines.push('| Environment | Created (UTC) | Age | Result |', '| --- | --- | --- | --- |');
    for (const [index, { key, created, ageHours }] of selection.leftovers.entries()) {
      const date = new Date(created).toISOString().slice(0, 16).replace('T', ' ');
      lines.push(`| \`${key}\` | ${date} | ${ageHours.toFixed(1)} h | ${results[index]} |`);
    }
  }
  lines.push('', `Kept ${selection.young.length} younger: a run may be using them.`);
  if (selection.undated.length > 0) {
    const keys = selection.undated.map((key) => `\`${key}\``).join(', ');
    lines.push(`Kept ${selection.undated.length} with no readable creation date: ${keys}.`);
  }
  return `${lines.join('\n')}\n`;
}

function readMaxAgeHours(value) {
  const hours = /^\d+(?:\.\d+)?$/u.test(value ?? '') ? Number(value) : Number.NaN;
  if (hours >= minimumAgeHours) return hours;
  throw new UnusableSweepError(`MAX_AGE_HOURS must be a number from ${minimumAgeHours} up.`);
}

async function sweep({ env, fetch, sleep, now, deleting }) {
  const maxAgeHours = readMaxAgeHours(env.MAX_AGE_HOURS);
  const { request, projectId } = await openCiProject({ env, fetch, sleep });
  const environments = await listEnvironments({ request, projectId, sleep });
  const selection = selectLeftovers(environments, now(), maxAgeHours);
  const results = [];
  let failed = 0;
  for (const { id, key } of selection.leftovers) {
    let result = 'not deleted: this run only lists';
    if (deleting) {
      const patience = { remainingMs: environmentPatienceMs };
      const refs = [id, key];
      const outcome = await deleteEnvironment({ request, projectId, refs, patience, sleep });
      result = outcome.state === 'failed' ? `may still exist: ${outcome.reason}` : 'deleted';
      if (outcome.state === 'failed') {
        failed += 1;
        console.error(`::error::Scratch environment ${key} ${result}.`);
      }
    }
    console.log(`${key}: ${result}`);
    results.push(result);
  }
  const found = selection.leftovers.length;
  if (env.GITHUB_STEP_SUMMARY) {
    const summary = summarize({ selection, results, maxAgeHours, deleting });
    appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  }
  return { found, deleted: deleting ? found - failed : 0, failed };
}

/**
 * Lists the CI environments that permit-node's runs left behind and, when `DELETE` is `true`,
 * deletes them. Records `mode`, the `found`, `deleted` and `failed` counts and `exit` as step
 * outputs; an unexpected error records no `exit`.
 * @param options - Workflow environment, with test boundaries for the network, waiting and time.
 * @returns Exit code 0 when every leftover was listed or deleted, 1 when one may still exist, and 2
 * when the sweep could not run.
 */
export async function runSweep({ env, fetch = globalThis.fetch, sleep, now = Date.now }) {
  const record = (name, value) =>
    appendGithubOutput({ file: env.GITHUB_OUTPUT, name, value: String(value) });
  const deleting = env.DELETE === 'true';
  record('mode', deleting ? 'delete' : 'dry-run');
  let exit;
  try {
    const counts = await sweep({ env, fetch, sleep, now, deleting });
    for (const [name, count] of Object.entries(counts)) record(name, count);
    console.log(
      `Leftovers: ${counts.found} found, ${counts.deleted} deleted, ${counts.failed} failed.`,
    );
    exit = counts.failed > 0 ? 1 : 0;
  } catch (error) {
    if (!(error instanceof UnusableSweepError)) throw error;
    console.error(`::error::The scratch environment sweep did not run: ${error.message}`);
    exit = 2;
  }
  record('exit', exit);
  return exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runSweep({ env: process.env });
}
