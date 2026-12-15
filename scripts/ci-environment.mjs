import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { cloudControlRequest } from '#scripts/cloud-http.mjs';
import { appendGithubOutput } from '#scripts/github-output.mjs';

const maxAttempts = 4;
const retryableStatuses = [408, 429, 500, 502, 503, 504];
const firstPauseMs = 1000;
const longestPauseMs = 30_000;
const longestRetryAfterMs = 60_000;
/*
 * The pauses between one cleanup's requests, shared by its environments. The requests take time of
 * their own: each one that gets no answer takes 30 seconds.
 */
const cleanupPatienceMs = 180_000;
// Three tries, which fit the two minutes of a step even when none gets an answer.
const projectPatienceMs = 5000;
// The secret that the workflows give these scripts as PROJECT_API_KEY, for messages about the key.
const keySecret = 'PERMITIO_SDK_CI_PROJECT_API_KEY';
const diagnosticLimit = 500;
const secretPattern = /^[\u0021-\u007E]+$/u;
// The API writes an ID in a reply as 32 hex digits without dashes.
const uuidPattern = /^[\da-f]{8}(?:-?[\da-f]{4}){3}-?[\da-f]{12}$/iu;
// Without dashes, only 32 hex digits on their own are an ID: hashes and image digests are longer.
const uuidsInText =
  /[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|(?<![\da-f])[\da-f]{32}(?![\da-f])/giu;

/** Puts `<uuid>` in place of every UUID in a text for the run log, which is public. */
export function withoutUuids(text) {
  return text.replaceAll(uuidsInText, '<uuid>');
}

/** Both ways to write a UUID: the API's replies have no dashes, its error texts can. */
function uuidForms(uuid) {
  const digits = uuid.replaceAll('-', '');
  return [digits, digits.replaceAll(/(?<=^(?:.{8}|.{12}|.{16}|.{20}))/gu, '-')];
}

function requireEnv(env, names) {
  for (const name of names) {
    if (!env[name]) throw new Error(`Missing CI environment variable: ${name}.`);
  }
}

function isSuccess(status) {
  return typeof status === 'number' && status >= 200 && status < 300;
}

async function requestWithRetries(send, retryDelayMs) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt === maxAttempts;
    try {
      const reply = await send();
      if (last || !retryableStatuses.includes(reply.status)) return reply;
    } catch (error) {
      if (last) throw error;
    }
    await sleep(retryDelayMs * attempt);
  }
}

/*
 * The reply body can hold anything, so it is printed only inside a stop-commands block. Its IDs are
 * replaced before the cut, which could leave part of one that GitHub's mask does not match.
 */
function reportHttpFailure(operation, status, body) {
  const token = randomBytes(16).toString('hex');
  console.error(`::error::${operation} failed with HTTP ${status}.`);
  console.error(`::stop-commands::${token}`);
  console.error(withoutUuids(JSON.stringify(body ?? null)).slice(0, diagnosticLimit));
  console.error(`::${token}::`);
}

// Gateways answer errors with HTML, which cloudControlRequest reports as a null body. Only the
// API's JSON error means the environment is absent.
function isApiNotFound(reply) {
  return (
    reply?.status === 404 &&
    typeof reply.body === 'object' &&
    reply.body !== null &&
    !Array.isArray(reply.body)
  );
}

// A Retry-After header is a number of seconds or an HTTP date.
function retryAfterMs(value) {
  if (value === undefined) return 0;
  const asked = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(asked) ? 0 : Math.min(Math.max(asked, 0), longestRetryAfterMs);
}

/**
 * Makes requests that are sent again, after a growing pause, while the API gives no answer or a
 * transient one.
 * @param options - The API's request function, the waiting left as `patience.remainingMs`, which
 * every pause reduces and callers may share, and the sleep function.
 * @returns `send`, which resolves to the last reply or undefined when there was none, and `pause`,
 * which resolves to false without waiting once the patience does not cover the next pause.
 */
export function patientRequests({ request, patience, sleep: wait = sleep }) {
  let nextPauseMs = firstPauseMs;
  const pause = async (reply) => {
    const pauseMs = Math.max(nextPauseMs, retryAfterMs(reply?.retryAfter));
    if (pauseMs > patience.remainingMs) return false;
    patience.remainingMs -= pauseMs;
    nextPauseMs = Math.min(nextPauseMs * 2, longestPauseMs);
    await wait(pauseMs);
    return true;
  };
  const send = async (options) => {
    for (;;) {
      let reply;
      try {
        reply = await request(options);
      } catch {
        reply = undefined;
      }
      const answered = reply !== undefined && !retryableStatuses.includes(reply.status);
      if (answered || !(await pause(reply))) return reply;
    }
  };
  return { send, pause };
}

function describeReply(reply) {
  return reply === undefined ? 'no HTTP response' : `HTTP ${reply.status}`;
}

/**
 * Reads the project from the scope the API gives a key, and refuses any key but a project's. An
 * organization's key could change all its projects. An environment's key has a project too, but
 * finds no other environment, so a cleanup with it would leave the rest and still pass.
 */
function projectOfScope(scope) {
  const {
    organization_id: organizationId,
    project_id: projectId,
    environment_id: environmentId,
  } = scope ?? {};
  const isOrganizationKey = uuidPattern.test(organizationId) && !projectId;
  if (environmentId || isOrganizationKey) {
    const owner = environmentId ? 'an environment' : 'an organization';
    throw new Error(`${keySecret} holds ${owner}'s key; set it to the CI project's key.`);
  }
  if (!uuidPattern.test(organizationId) || !uuidPattern.test(projectId)) {
    throw new Error(`The API gave no valid scope for ${keySecret}.`);
  }
  return { organizationId, projectId };
}

/**
 * Opens the API with the CI project's key and asks it which project that is. The run log is public,
 * so GitHub is told to mask the IDs of the project and its organization in the rest of the job.
 * @param options - Workflow environment with `PROJECT_API_KEY`, the network boundary, the waiting
 * left as `patience.remainingMs`, and the sleep function.
 * @returns The request function of `cloudControlRequest` as `request`, and the `projectId`.
 * @throws When the key is missing, the API does not accept it, or it is not a project's key.
 */
export async function openProject({
  env,
  fetch,
  patience = { remainingMs: projectPatienceMs },
  sleep: wait,
}) {
  requireEnv(env, ['PROJECT_API_KEY']);
  const request = cloudControlRequest({ credential: env.PROJECT_API_KEY, fetch });
  const { send } = patientRequests({ request, patience, sleep: wait });
  const reply = await send({ method: 'GET', path: '/v2/api-key/scope' });
  if (!isSuccess(reply?.status)) {
    throw new Error(`Asking for the project of ${keySecret} got ${describeReply(reply)}.`);
  }
  const { organizationId, projectId } = projectOfScope(reply.body);
  for (const id of [...uuidForms(organizationId), ...uuidForms(projectId)]) {
    console.log(`::add-mask::${id}`);
  }
  return { request, projectId };
}

/**
 * Deletes one environment and checks that the API no longer finds it.
 * @param options - The API's request function, the project ID, the environment's `refs` (its ID,
 * its key, or both), the waiting left as `patience.remainingMs`, and the sleep function.
 * @returns `deleted` or `absent` as `state` once a GET by every ref answers the API's 404, else
 * `failed` with the `reason`.
 */
export async function deleteEnvironment({ request, projectId, refs, patience, sleep: wait }) {
  const { send, pause } = patientRequests({ request, patience, sleep: wait });
  const pathOf = (ref) => `/v2/projects/${projectId}/envs/${ref}`;
  // Whether any ref finds the environment; a reply that says neither ends the deletion.
  const findsIt = async (method) => {
    for (const ref of refs) {
      const reply = await send({ method, path: pathOf(ref) });
      if (isSuccess(reply?.status)) return { found: true };
      if (!isApiNotFound(reply)) return { reason: describeReply(reply) };
    }
    return { found: false };
  };
  let deleted = false;
  for (;;) {
    const deletion = await findsIt('DELETE');
    if (deletion.reason) return { state: 'failed', reason: deletion.reason };
    deleted ||= deletion.found;
    const check = await findsIt('GET');
    if (check.reason) {
      return { state: 'failed', reason: `checking that it is gone got ${check.reason}` };
    }
    if (!check.found) return { state: deleted ? 'deleted' : 'absent' };
    if (!(await pause())) return { state: 'failed', reason: 'it still exists after its delete' };
  }
}

/**
 * Creates the temporary environment for one matrix lane and records its id as `env_id`.
 * @param options - Workflow environment, optional fetch boundary for tests.
 * @returns Exit code 0 on success, 1 when the API rejects the request or replies without an id.
 */
export async function provisionEnvironment({ env, fetch }) {
  requireEnv(env, ['ENV_KEY']);
  const { request, projectId } = await openProject({ env, fetch });
  const reply = await request({
    method: 'POST',
    path: `/v2/projects/${projectId}/envs`,
    body: { key: env.ENV_KEY, name: env.ENV_KEY },
  });
  if (!isSuccess(reply.status)) {
    reportHttpFailure(`Creating env ${env.ENV_KEY}`, reply.status, reply.body);
    return 1;
  }
  const envId = reply.body?.id;
  if (typeof envId !== 'string' || envId === '') {
    console.error(`::error::Creating env ${env.ENV_KEY} returned no id.`);
    return 1;
  }
  appendGithubOutput({ file: env.GITHUB_OUTPUT, name: 'env_id', value: envId });
  return 0;
}

/**
 * Reads the API key of the provisioned environment, masks it, and records it as `api_key`.
 * @param options - Workflow environment with `ENV_ID`, optional fetch boundary and retry delay.
 * @returns Exit code 0 on success, 1 when the API rejects the request or omits the secret.
 */
export async function fetchEnvironmentKey({ env, fetch, retryDelayMs = 1000 }) {
  requireEnv(env, ['ENV_KEY', 'ENV_ID']);
  const { request, projectId } = await openProject({ env, fetch });
  const reply = await requestWithRetries(
    () => request({ method: 'GET', path: `/v2/api-key/${projectId}/${env.ENV_ID}` }),
    retryDelayMs,
  );
  if (!isSuccess(reply.status)) {
    reportHttpFailure(`Fetching the API key of env ${env.ENV_KEY}`, reply.status, reply.body);
    return 1;
  }
  const secret = reply.body?.secret;
  if (typeof secret !== 'string' || !secretPattern.test(secret)) {
    console.error(`::error::The API key response for env ${env.ENV_KEY} has no usable secret.`);
    return 1;
  }
  console.log(`::add-mask::${secret.replaceAll('%', '%25')}`);
  appendGithubOutput({ file: env.GITHUB_OUTPUT, name: 'api_key', value: secret });
  return 0;
}

// Suffixes of the two environments that src/tests/endpoints/test-environments.spec.ts creates.
const suiteEnvironmentSuffixes = ['env-1', 'env-2'];

/**
 * Lists the environment keys every attempt of this run may have provisioned, one per matrix lane,
 * plus the two environments the integration suite creates under each lane key.
 * @param env - Workflow environment with the run's key prefix, lane labels and attempt count.
 * @returns Keys for attempts 1 through `GITHUB_RUN_ATTEMPT`, each lane and its suite environments.
 * @throws When `GITHUB_RUN_ATTEMPT` is not a positive integer.
 */
function ownedEnvironmentKeys(env) {
  if (!/^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT)) {
    throw new Error(
      `GITHUB_RUN_ATTEMPT must be a positive integer, got "${env.GITHUB_RUN_ATTEMPT}".`,
    );
  }
  const labels = env.NODE_LABELS.split(/\s+/u).filter(Boolean);
  const keys = [];
  for (let attempt = 1; attempt <= Number(env.GITHUB_RUN_ATTEMPT); attempt += 1) {
    for (const label of labels) {
      const lane = `${env.ENV_KEY_PREFIX}-${attempt}-n${label}`;
      keys.push(lane, ...suiteEnvironmentSuffixes.map((suffix) => `${lane}-${suffix}`));
    }
  }
  return keys;
}

/**
 * Deletes every temporary environment of this run, for each attempt and matrix lane.
 * @param options - Workflow environment with the key prefix, lane labels and run attempt,
 * optional fetch boundary and sleep function.
 * @returns Exit code 0 when the API no longer finds any of the environments, else 1.
 */
export async function cleanupEnvironments({ env, fetch, sleep: wait }) {
  if (!env.PROJECT_API_KEY) {
    console.log('::notice::The CI project key is not set; no temp env was provisioned.');
    return 0;
  }
  requireEnv(env, ['ENV_KEY_PREFIX', 'NODE_LABELS', 'GITHUB_RUN_ATTEMPT']);
  const keys = ownedEnvironmentKeys(env);
  const patience = { remainingMs: cleanupPatienceMs };
  const { request, projectId } = await openProject({ env, fetch, patience, sleep: wait });
  let failures = 0;
  for (const key of keys) {
    const { state, reason } = await deleteEnvironment({
      request,
      projectId,
      refs: [key],
      patience,
      sleep: wait,
    });
    if (state === 'deleted') {
      console.log(`Deleted temp env ${key}.`);
    } else if (state === 'absent') {
      console.log(`Temp env ${key} does not exist; nothing to delete.`);
    } else {
      const action = 'delete that environment key from the CI project by hand.';
      console.error(`::error::Temp env ${key} was not deleted (${reason}); ${action}`);
      failures += 1;
    }
  }
  return failures === 0 ? 0 : 1;
}

/**
 * Runs one CI environment operation and turns any failure into a static diagnostic.
 * @param name - Step name used in diagnostics, such as `provision`.
 * @param operation - The command function to run, one of the exported command functions.
 * @param env - Workflow environment variables the operation reads.
 * @param fetch - Network boundary; defaults to the global fetch.
 * @returns The operation's exit code.
 */
export async function runCiEnvironment(name, operation, env, fetch = globalThis.fetch) {
  try {
    return await operation({ env, fetch });
  } catch (error) {
    console.error(`::error::CI environment ${name} failed: ${error.message}`);
    return 1;
  }
}
