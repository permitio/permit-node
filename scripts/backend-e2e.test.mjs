import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

const root = resolve(import.meta.dirname, '..');
const workflowText = (file) => readFileSync(join(root, '.github/workflows', file), 'utf8');
const backend = parse(workflowText('backend-e2e.yaml'));
const ci = parse(workflowText('ci.yaml'));
const publishText = workflowText('node_sdk_publish.yaml');

// What GitHub gives a run in its `github` and `inputs` contexts.
const run = (github, inputs = {}) => ({
  github: {
    repository: 'permitio/permit-node',
    event_name: 'workflow_dispatch',
    ref: 'refs/heads/main',
    ref_type: 'branch',
    run_id: '77',
    run_attempt: '2',
    ...github,
  },
  inputs,
});
const tag = { ref: 'refs/tags/3.1.0', ref_type: 'tag' };
const release = run({ event_name: 'release', ...tag });
const scheduled = run({ event_name: 'schedule' });

// The GitHub expressions in these workflows mean the same in JavaScript, given their contexts.
const fill = (template, context) =>
  String(template).replaceAll(/\$\{\{(?<code>.+?)\}\}/gsu, (_expression, code) =>
    String(runInNewContext(code, { ...context }) ?? ''),
  );

/** Whether GitHub starts a job: without a status function, only when every needed job passed. */
function starts(job, context) {
  const results = Object.values(context.needs ?? {}).map(({ result }) => result);
  const status = {
    always: () => true,
    cancelled: () => results.includes('cancelled'),
    failure: () => results.includes('failure'),
    success: () => results.every((result) => result === 'success'),
  };
  const code = job.if.replace(/^\$\{\{(?<code>.+)\}\}$/su, '$<code>');
  const hasStatus = /\b(?:always|cancelled|failure|success)\(\)/u.test(code);
  return runInNewContext(hasStatus ? code : `success() && (${code})`, { ...context, ...status });
}

const stepNamed = (job, name) => job.steps.find((step) => step.name === name);

const nodeVersions = (job) =>
  job.steps.flatMap((step) =>
    step.uses?.startsWith('actions/setup-node@') ? [step.with['node-version']] : [],
  );

// Answers for the Permit API inside a step's own Node.js process, and records each request.
const fakeApi = `
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, { method, body }) => {
  if (url.pathname === '/v2/api-key/scope') {
    const id = '00000000-0000-4000-8000-000000000001';
    return Response.json({ organization_id: id, project_id: id });
  }
  const ref = url.pathname.split('/').pop();
  const key = method === 'POST' ? JSON.parse(body).key : ref;
  appendFileSync(process.env.CALLS, method + ' ' + key + '\\n');
  if (method === 'POST') return Response.json({ id: 'env-id' }, { status: 201 });
  if (url.pathname.startsWith('/v2/api-key/')) return Response.json({ secret: 'env-key' });
  return Response.json({ error_code: 'NOT_FOUND' }, { status: 404 });
};
`;
const fakeDocker = '#!/bin/bash\nprintf \'%s\\n\' "$*" >>"$CALLS"\n';

/*
 * Runs a step's bash from the repository root, as the runner does after the checkout, with the
 * environment the workflow gives it. The API and Docker are stand-ins that record their calls.
 */
function runStep(job, name, context) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-backend-e2e-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), fakeDocker, { mode: 0o755 });
  const api = join(directory, 'api.mjs');
  writeFileSync(api, fakeApi);
  const step = stepNamed(job, name);
  const filled = {
    ...context,
    env: backend.env,
    secrets: { PERMITIO_SDK_CI_PROJECT_API_KEY: 'project-key' },
    steps: {
      provision: { outputs: { env_id: 'env-id' } },
      env_api_key: { outputs: { api_key: 'env-key' } },
    },
  };
  const env = Object.fromEntries(
    Object.entries({ ...job.env, ...step.env }).map(([key, value]) => [key, fill(value, filled)]),
  );
  const calls = join(directory, 'calls');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step.run], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: bin + delimiter + process.env.PATH,
      NODE_OPTIONS: `--import=${pathToFileURL(api).href}`,
      CALLS: calls,
      GITHUB_OUTPUT: join(directory, 'output'),
      GITHUB_RUN_ATTEMPT: context.github.run_attempt,
      ...env,
    },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [];
}

test('it runs for a published release, every day and by hand, and on nothing else', () => {
  expect(backend.on).toStrictEqual({
    release: { types: ['published'] },
    schedule: [{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/u) }],
    workflow_dispatch: {
      inputs: {
        pdp: expect.objectContaining({ options: ['pinned', 'latest'], default: 'pinned' }),
      },
    },
  });
});

test('the release workflow does not know the backend tests', () => {
  expect(publishText).not.toMatch(/backend[-_]e2e/u);
});

test.each([
  ['a release', true, release],
  ['the schedule', true, scheduled],
  ['a manual run on main', true, run({})],
  ['a manual run on a tag', true, run(tag)],
  ['a manual run on a branch', false, run({ ref: 'refs/heads/feature' })],
  ['a release of a fork', false, run({ ...release.github, repository: 'someone/permit-node' })],
  ['the schedule of a fork', false, run({ event_name: 'schedule', repository: 'a/permit-node' })],
])('%s starts the tests: %s', (_name, expected, context) => {
  expect(starts(backend.jobs.test, context)).toBe(expected);
  expect(starts(backend.jobs.cloud, context)).toBe(expected);
});

test.each([
  ['success', 'success', 'success', { cleanup: true, alert: false }],
  ['failure', 'success', 'success', { cleanup: true, alert: true }],
  ['success', 'failure', 'success', { cleanup: true, alert: true }],
  ['cancelled', 'success', 'success', { cleanup: true, alert: true }],
  ['success', 'cancelled', 'success', { cleanup: true, alert: true }],
  ['success', 'skipped', 'success', { cleanup: true, alert: true }],
  ['skipped', 'success', 'success', { cleanup: true, alert: true }],
  ['success', 'success', 'failure', { cleanup: true, alert: true }],
  ['success', 'success', 'cancelled', { cleanup: true, alert: true }],
  ['skipped', 'skipped', 'skipped', { cleanup: false, alert: false }],
])(
  'after tests in %s, cloud PDP tests in %s and a cleanup in %s: %j',
  (tests, cloud, cleanup, expected) => {
    const { jobs } = backend;
    expect(jobs.cleanup.needs).toStrictEqual(['test', 'cloud']);
    expect(jobs.alert.needs).toStrictEqual(['test', 'cloud', 'cleanup']);
    const tested = { test: { result: tests }, cloud: { result: cloud } };
    expect({
      cleanup: starts(jobs.cleanup, { ...release, needs: tested }),
      alert: starts(jobs.alert, { ...release, needs: { ...tested, cleanup: { result: cleanup } } }),
    }).toStrictEqual(expected);
  },
);

test('the cloud PDP tests get the same setup as the others, and no PDP of their own', () => {
  const { test: tests, cloud } = backend.jobs;
  const startPdp = tests.steps.findIndex(({ name }) => name === 'Start local PDP');
  expect(startPdp).toBeGreaterThan(0);
  expect(cloud.steps.slice(0, -1)).toStrictEqual(tests.steps.slice(0, startPdp));
  expect(cloud.steps.at(-1).env).toStrictEqual({
    PDP_API_KEY: '${{ steps.env_api_key.outputs.api_key }}',
    API_TIER: 'prod',
    CLOUD_PDP: 'true',
  });
});

const onBackendRuns = "env.BACKEND_REQUIRED == 'true'";
test.each([
  [
    'ci.yaml',
    ci,
    [
      ['pnpm test', undefined],
      ['pnpm test:integration', onBackendRuns],
      ['pnpm test:e2e', onBackendRuns],
    ],
  ],
  [
    'backend-e2e.yaml',
    backend,
    [
      ['pnpm test:integration', undefined],
      ['pnpm test:e2e', undefined],
      ['pnpm test:e2e-cloud', undefined],
    ],
  ],
])('a failing test fails %s', (_file, { jobs }, commands) => {
  const testSteps = [jobs.test, jobs.cloud]
    .flatMap((job) => job?.steps ?? [])
    .filter((step) => step.run?.startsWith('pnpm test'));
  expect(testSteps.map((step) => [step.run, step.if])).toStrictEqual(commands);

  const jobsAndSteps = Object.values(jobs).flatMap((job) => [job, ...(job.steps ?? [])]);
  const muted = jobsAndSteps.filter((item) => 'continue-on-error' in item);
  expect(muted.map(({ name }) => name)).toStrictEqual([]);
});

test('the CI job fails when its gate script does', () => {
  expect(ci.jobs.CI.steps.at(-1)).toStrictEqual({
    name: expect.any(String),
    env: {
      GATE_STAGE: 'ci',
      GATE_PULL_REQUEST: `\${{ github.event_name == 'pull_request' }}`,
      GATE_RESULTS: `\${{ toJSON(needs) }}`,
    },
    run: 'node scripts/check-release-gates.mjs',
  });
});

const pullRequest = (actor, headRepository) =>
  run({
    event_name: 'pull_request',
    actor,
    event: { pull_request: { head: { repo: { full_name: headRepository } } } },
  });
test.each([
  ['a push', 'true', run({ event_name: 'push' })],
  ['a pull request', 'true', pullRequest('someone', 'permitio/permit-node')],
  ['a Dependabot pull request', 'false', pullRequest('dependabot[bot]', 'permitio/permit-node')],
  ['a pull request from a fork', 'false', pullRequest('someone', 'someone/permit-node')],
])('CI requires the backend tests on %s: %s', (_name, expected, context) => {
  expect(fill(ci.env.BACKEND_REQUIRED, context)).toBe(expected);
});

test('nothing cancels a release’s tests or takes their place while they wait', () => {
  expect(backend.concurrency['cancel-in-progress']).toBe(false);
  const group = (context) => fill(backend.concurrency.group, context);
  const groups = [
    group(release),
    group(run({ ...release.github, run_id: '78' })),
    group(scheduled),
    group(run(tag)),
  ];
  expect(new Set(groups).size).toBe(groups.length);
});

test.each([
  ['a release', ci.env.PDP_IMAGE, 'pinned', release],
  ['the schedule', 'permitio/pdp-v2:latest', 'newest', scheduled],
  ['a manual run with pinned', ci.env.PDP_IMAGE, 'pinned', run({}, { pdp: 'pinned' })],
  ['a manual run with latest', 'permitio/pdp-v2:latest', 'newest', run({}, { pdp: 'latest' })],
])('%s pulls, then runs, the image %s', (_name, image, words, context) => {
  expect(ci.env.PDP_IMAGE).toMatch(/^permitio\/pdp-v2:[\d.]+@sha256:[\da-f]{64}$/u);
  // Without --quiet, docker pull prints the digest that the tag resolved to.
  expect(runStep(backend.jobs.test, 'Start local PDP', context)).toStrictEqual([
    `pull ${image}`,
    'run -d --name pdp -p 127.0.0.1:7766:7000 -p 127.0.0.1:8181:8181 ' +
      `-e PDP_API_KEY -e PERMIT_API_KEY ${image}`,
  ]);
  const { env } = stepNamed(backend.jobs.alert, 'Post the failed run to Slack');
  expect(fill(env.PDP, context)).toBe(words);
});

test.each([
  ['a release tag', release],
  ['main', scheduled],
])('the alert says the tests ran on %s', (words, context) => {
  const { env } = stepNamed(backend.jobs.alert, 'Post the failed run to Slack');
  expect(fill(env.SOURCE, context)).toBe(words);
});

test('the run deletes every environment it may have made, and none that CI makes', () => {
  const { test: tests, cloud, cleanup } = backend.jobs;
  const keys = ['node-sdk-ci-77-e2e-2-n24', 'node-sdk-ci-77-e2e-2-ncloud'];
  for (const [index, job] of [tests, cloud].entries()) {
    expect(runStep(job, 'Provision temp Permit env', release)).toStrictEqual([
      `POST ${keys[index]}`,
    ]);
    expect(runStep(job, 'Fetch env API key', release)).toStrictEqual(['GET env-id']);
  }

  // The integration suite makes two more from ENV_KEY. Attempt 1 is an earlier one of this run.
  const earlier = keys.map((key) => key.replace('-e2e-2-', '-e2e-1-'));
  const made = [...earlier, ...keys].flatMap((lane) => [lane, `${lane}-env-1`, `${lane}-env-2`]);
  const requests = runStep(cleanup, 'Delete temp Permit env', release);
  const deleted = requests
    .filter((request) => request.startsWith('DELETE '))
    .map((request) => request.slice('DELETE '.length));
  expect(deleted).toStrictEqual(made);

  const ciLanes = ci.jobs.test.strategy.matrix.include.flatMap((matrix) =>
    ['1', '2'].map((attempt) =>
      fill(ci.jobs.test.env.ENV_KEY, {
        github: { run_id: '77', run_attempt: attempt },
        matrix,
      }),
    ),
  );
  expect(ciLanes).toContain('node-sdk-ci-77-1-n24');
  expect(deleted.filter((name) => ciLanes.some((lane) => name.startsWith(lane)))).toEqual([]);
});

test('every job runs the Node.js version of the publish job', () => {
  const [published] = nodeVersions(parse(publishText).jobs.publish_node_sdk);
  expect(Object.values(backend.jobs).flatMap((job) => nodeVersions(job))).toStrictEqual([
    published,
    published,
    published,
  ]);
});
