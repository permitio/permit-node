import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { parse } from 'yaml';

import {
  cleanupEnvironments,
  deleteEnvironment,
  fetchEnvironmentKey,
  openProject,
  provisionEnvironment,
  runCiEnvironment,
} from '#scripts/ci-environment.mjs';
import { cloudControlRequest } from '#scripts/cloud-http.mjs';

const root = resolve(import.meta.dirname, '..');
const workflow = readFileSync(join(root, '.github/workflows/ci.yaml'), 'utf8');
const schema = JSON.parse(
  readFileSync(join(root, 'src/tests/codegen/fixtures/openapi-3.1.0.json'), 'utf8'),
);
const keyPattern = new RegExp(schema.components.schemas.EnvironmentCreate.properties.key.pattern);
const canary = 'response-only-secret-canary';

afterEach(() => {
  vi.restoreAllMocks();
});

function outputFile() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-ci-environment-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'output');
}

function json(body, status) {
  return new Response(JSON.stringify(body), { status });
}

// The API writes IDs in its replies without dashes.
const organizationId = '0f0e0d0c0b0a49088706050403020100';
const projectId = '000102030405460788090a0b0c0d0e0f';
const environmentId = '101112131415461798191a1b1c1d1e1f';
// The API gives these three IDs for every key, with null for what the key is not limited to.
const projectScope = {
  organization_id: organizationId,
  project_id: projectId,
  environment_id: null,
};
const projectMasks = [
  `::add-mask::${organizationId}`,
  '::add-mask::0f0e0d0c-0b0a-4908-8706-050403020100',
  `::add-mask::${projectId}`,
  '::add-mask::00010203-0405-4607-8809-0a0b0c0d0e0f',
];

// Answers for the project of the key by itself, and keeps those requests apart in `scopeCalls`.
function fakeFetch(reply, scopeReply = () => json(projectScope, 200)) {
  const calls = [];
  const scopeCalls = [];
  const fetch = async (url, options) => {
    const asksForProject = url.pathname === '/v2/api-key/scope';
    const made = asksForProject ? scopeCalls : calls;
    made.push({ url: url.href, ...options });
    return asksForProject
      ? scopeReply(url, options, made.length)
      : reply(url, options, made.length);
  };
  return { fetch, calls, scopeCalls };
}

const notFound = () => json({ error_code: 'NOT_FOUND' }, 404);

const timeOut = () => {
  throw new DOMException('The operation timed out.', 'TimeoutError');
};

// Records each wait instead of waiting.
function fakeSleep() {
  const waits = [];
  return { waits, sleep: async (ms) => void waits.push(ms) };
}

const { sleep: noSleep } = fakeSleep();

/*
 * The CI project's environments as the API answers for them: a DELETE removes the one it names. A
 * test can answer a request itself with `reply`, which returns nothing for the rest.
 */
function fakeProject({ keys, reply = () => {} }) {
  const held = new Set(keys);
  const api = fakeFetch((url, options, count) => {
    const key = url.pathname.split('/').pop();
    const chosen = reply({ key, method: options.method, count });
    if (chosen) return chosen;
    if (!held.has(key)) return notFound();
    if (options.method === 'GET') return json({ key }, 200);
    held.delete(key);
    return new Response(null, { status: 204 });
  });
  const requests = () => api.calls.map(({ url, method }) => `${method} ${url.split('/').pop()}`);
  return { ...api, held, requests };
}

function environment(extra = {}) {
  return {
    PROJECT_API_KEY: 'local-token',
    ENV_KEY: 'node-sdk-ci-1-1-n22',
    GITHUB_OUTPUT: outputFile(),
    ...extra,
  };
}

function captureConsole() {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  return {
    errors: () => error.mock.calls.map((args) => args.join(' ')),
    logs: () => log.mock.calls.map((args) => args.join(' ')),
  };
}

test('provision creates the environment in the project of the key and records env_id', async () => {
  const output = captureConsole();
  const env = environment();
  const { fetch, calls, scopeCalls } = fakeFetch(() => json({ id: 'env-uuid' }, 201));
  expect(await provisionEnvironment({ env, fetch })).toBe(0);
  expect(scopeCalls).toHaveLength(1);
  expect(scopeCalls[0]).toMatchObject({
    method: 'GET',
    redirect: 'error',
    headers: { authorization: 'Bearer local-token' },
  });
  expect(output.logs()).toStrictEqual(projectMasks);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: `https://api.permit.io/v2/projects/${projectId}/envs`,
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer local-token' },
  });
  expect(JSON.parse(calls[0].body)).toStrictEqual({
    key: 'node-sdk-ci-1-1-n22',
    name: 'node-sdk-ci-1-1-n22',
  });
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toMatch(/^env_id<<\S+\nenv-uuid\n\S+\n$/u);
});

// Asks for the project of the key and records what that printed and how long it waited.
async function askForProject(scopeReply) {
  const output = captureConsole();
  const { fetch, scopeCalls } = fakeFetch(() => json({}, 500), scopeReply);
  const { waits, sleep } = fakeSleep();
  const opening = openProject({ env: environment(), fetch, sleep });
  const result = await opening.catch((error) => ({ problem: error.message }));
  return { ...result, output, waits, tries: scopeCalls.length };
}

test.each([
  [
    'is refused',
    () => json({ detail: canary }, 401),
    'Asking for the project of PERMITIO_SDK_CI_PROJECT_API_KEY got HTTP 401.',
  ],
  [
    'belongs to an organization',
    () => json({ ...projectScope, project_id: null }, 200),
    "PERMITIO_SDK_CI_PROJECT_API_KEY holds an organization's key; set it to the CI project's key.",
  ],
  [
    'belongs to an environment',
    () => json({ ...projectScope, environment_id: environmentId }, 200),
    "PERMITIO_SDK_CI_PROJECT_API_KEY holds an environment's key; set it to the CI project's key.",
  ],
  [
    'has a project ID that is no UUID',
    () => json({ ...projectScope, project_id: `${projectId}\n::warning::${canary}` }, 200),
    'The API gave no valid scope for PERMITIO_SDK_CI_PROJECT_API_KEY.',
  ],
  [
    'has no scope',
    () => json(null, 200),
    'The API gave no valid scope for PERMITIO_SDK_CI_PROJECT_API_KEY.',
  ],
])(
  'a key that %s stops the step and prints nothing of the reply',
  async (_name, reply, problem) => {
    const asked = await askForProject(reply);
    expect(asked.problem).toBe(problem);
    expect(asked.tries).toBe(1);
    expect([...asked.output.logs(), ...asked.output.errors()]).toStrictEqual([]);
  },
);

test('the project of the key is asked for again after a transient error', async () => {
  const asked = await askForProject((_url, _options, attempt) =>
    attempt < 3 ? json({}, 503) : json(projectScope, 200),
  );
  expect(asked.projectId).toBe(projectId);
  expect(asked.waits).toStrictEqual([1000, 2000]);
  expect(asked.output.logs()).toStrictEqual(projectMasks);
});

test.each(['Provision temp Permit env', 'Fetch env API key'])(
  'the step %s has time to report an API that never says which project the key has',
  async (name) => {
    const step = parse(workflow).jobs.test.steps.find((candidate) => candidate.name === name);
    const requestLimits = vi.spyOn(AbortSignal, 'timeout');
    const asked = await askForProject(timeOut);
    expect(asked.problem).toContain('got no HTTP response.');
    const spent = [...asked.waits, ...requestLimits.mock.calls.map(([ms]) => ms)];
    const minutes = spent.reduce((sum, ms) => sum + ms, 0) / 60_000;
    expect(minutes).toBeLessThan(step['timeout-minutes']);
  },
);

test.each([
  ['provision', provisionEnvironment],
  ['fetch-key', fetchEnvironmentKey],
  ['cleanup', cleanupEnvironments],
])('%s changes nothing when the API refuses the key', async (name, operation) => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid', ...oneLane });
  const { fetch, calls } = fakeFetch(
    () => json({}, 200),
    () => json({}, 403),
  );
  expect(await runCiEnvironment(name, operation, env, fetch)).toBe(1);
  expect(calls).toHaveLength(0);
  expect(output.errors()).toStrictEqual([
    `::error::CI environment ${name} failed: ` +
      'Asking for the project of PERMITIO_SDK_CI_PROJECT_API_KEY got HTTP 403.',
  ]);
});

test('the script reaches the API only through the shared cloud boundary', () => {
  const source = readFileSync(join(root, 'scripts/ci-environment.mjs'), 'utf8');
  expect(source).toContain("import { cloudControlRequest } from '#scripts/cloud-http.mjs'");
  expect(source).not.toContain('api.permit.io');
});

test('a gateway HTML error reports its HTTP status and no reply body', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));
  expect(await provisionEnvironment({ env: environment(), fetch })).toBe(1);
  expect(output.errors()[0]).toBe(
    '::error::Creating env node-sdk-ci-1-1-n22 failed with HTTP 502.',
  );
});

test('provision fails with status only and keeps the error body inside stop-commands', async () => {
  const output = captureConsole();
  const env = environment();
  const { fetch } = fakeFetch(() =>
    json({ message: `::set-output name=x::${canary}\n::add-mask::${canary}` }, 500),
  );
  expect(await provisionEnvironment({ env, fetch })).toBe(1);
  const lines = output.errors();
  const open = lines.findIndex((line) => line.startsWith('::stop-commands::'));
  const token = lines[open]?.slice('::stop-commands::'.length);
  expect(token).toMatch(/^[a-f0-9]{32}$/u);
  const close = lines.indexOf(`::${token}::`);
  const inside = lines.slice(open + 1, close).join('\n');
  const outside = [...lines.slice(0, open), ...lines.slice(close + 1)].join('\n');
  expect(outside).toContain('failed with HTTP 500');
  expect(outside).not.toContain(canary);
  expect(outside).not.toContain('::set-output');
  expect(inside).toContain('::set-output');
  expect(existsSync(env.GITHUB_OUTPUT)).toBe(false);
});

test('an error body is printed without its IDs, even one that crosses the limit', async () => {
  const output = captureConsole();
  const detail = `00010203-0405-4607-8809-0a0b0c0d0e0f ${'x'.repeat(440)}`;
  const { fetch } = fakeFetch(() => json({ detail: `${detail}${organizationId}` }, 404));
  expect(await provisionEnvironment({ env: environment(), fetch })).toBe(1);
  expect(output.errors()[2]).toBe(`{"detail":"<uuid> ${'x'.repeat(440)}<uuid>"}`);
});

test('provision refuses a 2xx reply without an id', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => json({ name: 'no id' }, 201));
  expect(await provisionEnvironment({ env: environment(), fetch })).toBe(1);
  expect(output.errors()).toEqual(['::error::Creating env node-sdk-ci-1-1-n22 returned no id.']);
});

test('fetch-key masks the secret before recording it as api_key', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch, calls } = fakeFetch(() => json({ secret: canary }, 200));
  expect(await fetchEnvironmentKey({ env, fetch })).toBe(0);
  expect(calls[0]).toMatchObject({
    url: `https://api.permit.io/v2/api-key/${projectId}/env-uuid`,
    method: 'GET',
    headers: { authorization: 'Bearer local-token' },
  });
  expect(output.logs()).toEqual([...projectMasks, `::add-mask::${canary}`]);
  expect(output.errors()).toEqual([]);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain(`api_key<<`);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain(`\n${canary}\n`);
});

test('fetch-key escapes percent signs in the mask so the runner matches the raw key', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch } = fakeFetch(() => json({ secret: 'key%25value' }, 200));
  expect(await fetchEnvironmentKey({ env, fetch })).toBe(0);
  expect(output.logs()).toEqual([...projectMasks, '::add-mask::key%2525value']);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain('\nkey%25value\n');
});

test('fetch-key retries a transient 503 and then succeeds', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch, calls } = fakeFetch((_url, _options, attempt) =>
    attempt === 1 ? json({}, 503) : json({ secret: canary }, 200),
  );
  expect(await fetchEnvironmentKey({ env, fetch, retryDelayMs: 0 })).toBe(0);
  expect(calls).toHaveLength(2);
  expect(output.logs()).toEqual([...projectMasks, `::add-mask::${canary}`]);
});

test('fetch-key refuses a 2xx reply without a secret and prints no body', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch } = fakeFetch(() => json({ other: canary }, 200));
  expect(await fetchEnvironmentKey({ env, fetch })).toBe(1);
  expect(output.errors().join('\n')).not.toContain(canary);
  expect(output.logs()).toEqual(projectMasks);
});

const laneKeys = ['owned-1-n22', 'owned-1-n22-env-1', 'owned-1-n22-env-2'];
const oneLane = { ENV_KEY_PREFIX: 'owned', NODE_LABELS: '22', GITHUB_RUN_ATTEMPT: '1' };

test.each([
  ['an HTTP 500', () => json({}, 500), 'HTTP 500'],
  [
    'no answer',
    () => {
      throw new TypeError('fetch failed');
    },
    'no HTTP response',
  ],
])('cleanup goes on to the other environments after %s', async (_name, refuse, reason) => {
  const output = captureConsole();
  const project = fakeProject({
    keys: laneKeys,
    reply: ({ key }) => (key === 'owned-1-n22' ? refuse() : undefined),
  });
  const env = environment(oneLane);
  expect(await cleanupEnvironments({ env, fetch: project.fetch, sleep: noSleep })).toBe(1);
  expect([...project.held]).toStrictEqual(['owned-1-n22']);
  expect(output.errors()).toStrictEqual([
    `::error::Temp env owned-1-n22 was not deleted (${reason}); ` +
      'delete that environment key from the CI project by hand.',
  ]);
});

test('cleanup deletes the keys of every earlier attempt and tolerates absent ones', async () => {
  const output = captureConsole();
  const project = fakeProject({ keys: laneKeys });
  const env = environment({ ...oneLane, GITHUB_RUN_ATTEMPT: '2' });
  expect(await cleanupEnvironments({ env, fetch: project.fetch, sleep: noSleep })).toBe(0);
  const keys = [...laneKeys, 'owned-2-n22', 'owned-2-n22-env-1', 'owned-2-n22-env-2'];
  expect(project.requests()).toStrictEqual(keys.flatMap((key) => [`DELETE ${key}`, `GET ${key}`]));
  expect(output.logs()).toStrictEqual([
    ...projectMasks,
    ...laneKeys.map((key) => `Deleted temp env ${key}.`),
    ...keys.slice(3).map((key) => `Temp env ${key} does not exist; nothing to delete.`),
  ]);
  expect(output.errors()).toEqual([]);
});

test('cleanup fails on a non-JSON 404 instead of treating the environment as absent', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => new Response('<html>not found</html>', { status: 404 }));
  const env = environment(oneLane);
  expect(await cleanupEnvironments({ env, fetch, sleep: noSleep })).toBe(1);
  expect(output.errors()).toContain(
    '::error::Temp env owned-1-n22 was not deleted (HTTP 404); ' +
      'delete that environment key from the CI project by hand.',
  );
  expect(output.logs().join('\n')).not.toContain('does not exist');
});

test('the environments of one cleanup share its waiting time', async () => {
  captureConsole();
  const { fetch } = fakeFetch(() => json({}, 503));
  const { waits, sleep } = fakeSleep();
  expect(await cleanupEnvironments({ env: environment(oneLane), fetch, sleep })).toBe(1);
  const total = waits.reduce((sum, ms) => sum + ms, 0);
  expect(total).toBeGreaterThan(150_000);
  expect(total).toBeLessThanOrEqual(180_000);
});

test.each(['ci.yaml', 'backend-e2e.yaml'])(
  'the cleanup job of %s has time to try every environment when the API all but never answers',
  async (file) => {
    const output = captureConsole();
    const { cleanup } = parse(readFileSync(join(root, '.github/workflows', file), 'utf8')).jobs;
    const { NODE_LABELS } = Object.assign({}, cleanup.env, ...cleanup.steps.map(({ env }) => env));
    const requestLimits = vi.spyOn(AbortSignal, 'timeout');
    // Only the fifth request for the project of the key gets an answer.
    const { fetch } = fakeFetch(timeOut, (_url, _options, attempt) =>
      attempt < 5 ? timeOut() : json(projectScope, 200),
    );
    const { waits, sleep } = fakeSleep();
    const env = environment({ ...oneLane, NODE_LABELS });
    expect(await cleanupEnvironments({ env, fetch, sleep })).toBe(1);
    expect(output.errors()).toHaveLength(NODE_LABELS.split(' ').length * laneKeys.length);

    const spent = [...waits, ...requestLimits.mock.calls.map(([ms]) => ms)];
    const minutes = spent.reduce((sum, ms) => sum + ms, 0) / 60_000;
    expect(minutes).toBeLessThan(cleanup['timeout-minutes']);
  },
);

// Deletes one environment that has an ID and a key, with three minutes of waiting.
function deleteOwned({ fetch, sleep = noSleep, refs = ['owned-id', 'owned-key'] }) {
  const request = cloudControlRequest({ credential: 'local-token', fetch });
  const patience = { remainingMs: 180_000 };
  return deleteEnvironment({ request, projectId: 'local-project', refs, patience, sleep });
}

test('a deletion goes by the ID, then checks that the ID and the key are gone', async () => {
  const project = fakeProject({ keys: ['owned-id'] });
  expect(await deleteOwned(project)).toStrictEqual({ state: 'deleted' });
  expect(project.requests()).toStrictEqual(['DELETE owned-id', 'GET owned-id', 'GET owned-key']);
});

test('a deletion goes by the key when the ID finds nothing', async () => {
  const project = fakeProject({ keys: ['owned-key'] });
  expect(await deleteOwned(project)).toStrictEqual({ state: 'deleted' });
  expect(project.requests().slice(0, 2)).toStrictEqual(['DELETE owned-id', 'DELETE owned-key']);
  expect(project.held.size).toBe(0);
});

test('an environment that neither the ID nor the key finds is absent', async () => {
  const project = fakeProject({ keys: [] });
  expect(await deleteOwned(project)).toStrictEqual({ state: 'absent' });
});

test('an environment still there after an accepted delete is deleted again', async () => {
  const project = fakeProject({
    keys: ['owned-key'],
    reply: ({ count }) => (count === 1 ? json({}, 200) : undefined),
  });
  const { waits, sleep } = fakeSleep();
  const deletion = deleteOwned({ ...project, sleep, refs: ['owned-key'] });
  expect(await deletion).toStrictEqual({ state: 'deleted' });
  expect(project.requests()).toStrictEqual([
    'DELETE owned-key',
    'GET owned-key',
    'DELETE owned-key',
    'GET owned-key',
  ]);
  expect(waits).toStrictEqual([1000]);
});

test('a delete that takes effect after the first check counts as deleted', async () => {
  const project = fakeProject({
    keys: ['owned-key'],
    reply: ({ count }) => (count === 2 ? json({}, 200) : undefined),
  });
  const deletion = deleteOwned({ ...project, refs: ['owned-key'] });
  expect(await deletion).toStrictEqual({ state: 'deleted' });
  expect(project.requests()).toHaveLength(4);
});

test('an environment that never goes fails its deletion', async () => {
  const { fetch } = fakeFetch(() => json({}, 200));
  expect(await deleteOwned({ fetch })).toStrictEqual({
    state: 'failed',
    reason: 'it still exists after its delete',
  });
});

test('a check that cannot tell whether the environment is gone fails its deletion', async () => {
  const project = fakeProject({
    keys: ['owned-id'],
    reply: ({ method }) => (method === 'GET' ? json({}, 403) : undefined),
  });
  expect(await deleteOwned(project)).toStrictEqual({
    state: 'failed',
    reason: 'checking that it is gone got HTTP 403',
  });
});

test.each([400, 401, 403, 409, 422])('a delete refused with HTTP %i is final', async (status) => {
  const { fetch, calls } = fakeFetch(() => json({}, status));
  expect(await deleteOwned({ fetch })).toStrictEqual({
    state: 'failed',
    reason: `HTTP ${status}`,
  });
  expect(calls).toHaveLength(1);
});

test.each([408, 429, 500, 502, 503, 504])(
  'HTTP %i is sent again with a doubling pause of at most 30 seconds',
  async (status) => {
    const { fetch, calls } = fakeFetch(() => json({}, status));
    const { waits, sleep } = fakeSleep();
    expect(await deleteOwned({ fetch, sleep })).toStrictEqual({
      state: 'failed',
      reason: `HTTP ${status}`,
    });
    const seconds = [1, 2, 4, 8, 16, 30, 30, 30, 30];
    expect(waits).toStrictEqual(seconds.map((value) => value * 1000));
    expect(new Set(calls.map(({ url }) => url)).size).toBe(1);
  },
);

test.each([
  ['7', 7000],
  ['0', 1000],
  ['3600', 60_000],
  ['soon', 1000],
  ['Tue, 15 Dec 2026 12:00:20 GMT', 20_000],
  ['Tue, 15 Dec 2026 11:00:00 GMT', 1000],
])('a Retry-After of %j waits %i ms', async (header, expected) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T12:00:00Z'));
  const project = fakeProject({
    keys: ['owned-id'],
    reply: ({ count }) =>
      count === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after': header } })
        : undefined,
  });
  const { waits, sleep } = fakeSleep();
  expect(await deleteOwned({ ...project, sleep })).toStrictEqual({ state: 'deleted' });
  expect(waits).toStrictEqual([expected]);
});

test('a failed cleanup names the environment key and not the CI project ID', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => json({ detail: 'server error' }, 500));
  const env = environment(oneLane);
  expect(await cleanupEnvironments({ env, fetch, sleep: noSleep })).toBe(1);
  expect(output.errors().join('\n')).toContain('Temp env owned-1-n22 was not deleted');
  expect(output.errors().join('\n')).not.toContain(projectId);
});

test('cleanup does nothing and succeeds when the project key is unset', async () => {
  const output = captureConsole();
  const { fetch, calls, scopeCalls } = fakeFetch(() => json({}, 200));
  const env = environment({ ...oneLane, PROJECT_API_KEY: '' });
  expect(await cleanupEnvironments({ env, fetch })).toBe(0);
  expect([...scopeCalls, ...calls]).toHaveLength(0);
  expect(output.logs()).toEqual([
    '::notice::The CI project key is not set; no temp env was provisioned.',
  ]);
});

test.each(['0', '01', 'two', ''])(
  'cleanup refuses GITHUB_RUN_ATTEMPT %j without a request',
  async (attempt) => {
    const output = captureConsole();
    const { fetch, calls, scopeCalls } = fakeFetch(() => json({}, 200));
    const env = environment({
      ENV_KEY_PREFIX: 'owned',
      NODE_LABELS: '22',
      GITHUB_RUN_ATTEMPT: attempt,
    });
    expect(await runCiEnvironment('cleanup', cleanupEnvironments, env, fetch)).toBe(1);
    expect([...scopeCalls, ...calls]).toHaveLength(0);
    expect(output.errors()).toHaveLength(1);
    expect(output.errors()[0]).toMatch(/^::error::CI environment cleanup failed: /u);
  },
);

test('a missing variable fails with its name and the exit code, without a request', async () => {
  const output = captureConsole();
  const { fetch, calls, scopeCalls } = fakeFetch(() => json({}, 200));
  const env = environment({ ENV_KEY: '' });
  expect(await runCiEnvironment('provision', provisionEnvironment, env, fetch)).toBe(1);
  expect([...scopeCalls, ...calls]).toHaveLength(0);
  expect(output.errors()).toEqual([
    '::error::CI environment provision failed: Missing CI environment variable: ENV_KEY.',
  ]);
});

function workflowValue(pattern) {
  return workflow.match(pattern)?.[1];
}

// Expands the workflow's `${{ ... }}` run values the way the runner would for a fixed run.
function expandRun(text, label) {
  return text
    .replace('${{ github.run_id }}', '12345')
    .replace('${{ github.run_attempt }}', '2')
    .replace('${{ matrix.node }}', label);
}

function matrixLabels() {
  return [...workflow.matchAll(/- node: '([^']+)'/gu)].map(([, label]) => label);
}

test('each matrix lane key is schema-valid and is what provision sends', async () => {
  captureConsole();
  const keyTemplate = workflowValue(/^ +ENV_KEY: (node-sdk-ci-.+)$/mu);
  expect(keyTemplate).toBeDefined();
  const lanes = matrixLabels();
  expect(lanes.length).toBeGreaterThan(0);
  for (const label of lanes) {
    const key = expandRun(keyTemplate, label);
    expect(key).toMatch(keyPattern);
    const { fetch, calls } = fakeFetch(() => json({ id: 'env-uuid' }, 201));
    expect(await provisionEnvironment({ env: environment({ ENV_KEY: key }), fetch })).toBe(0);
    expect(JSON.parse(calls[0].body).key).toBe(key);
  }
});

// The integration suite creates two environments under each lane key.
function suiteKeys(keys) {
  return keys.flatMap((key) => [`${key}-env-1`, `${key}-env-2`]);
}

test('cleanup deletes exactly the keys that each matrix lane provisions', async () => {
  const output = captureConsole();
  const keyTemplate = workflowValue(/^ +ENV_KEY: (node-sdk-ci-.+)$/mu);
  const prefixTemplate = workflowValue(/^ +ENV_KEY_PREFIX: (node-sdk-ci-.+)$/mu);
  const cleanupLabels = workflowValue(/^ +NODE_LABELS: (.+)$/mu);
  expect(prefixTemplate).toBeDefined();
  expect(cleanupLabels).toBeDefined();

  const created = [];
  for (const label of matrixLabels()) {
    const { fetch, calls } = fakeFetch(() => json({ id: 'env-uuid' }, 201));
    const env = environment({ ENV_KEY: expandRun(keyTemplate, label) });
    expect(await provisionEnvironment({ env, fetch })).toBe(0);
    created.push(JSON.parse(calls[0].body).key);
  }

  // Attempt 1 is an earlier attempt of this run, so its lane and suite keys are deleted too.
  const earlierAttempt = created.map((key) => key.replace('-2-', '-1-'));
  const lanes = [...created, ...earlierAttempt];
  const project = fakeProject({ keys: [...lanes, ...suiteKeys(lanes), 'another-repository'] });
  const env = environment({
    ENV_KEY_PREFIX: expandRun(prefixTemplate, ''),
    NODE_LABELS: cleanupLabels,
    GITHUB_RUN_ATTEMPT: '2',
  });
  expect(await cleanupEnvironments({ env, fetch: project.fetch, sleep: noSleep })).toBe(0);
  expect(new Set(created).size).toBe(created.length);
  expect([...project.held]).toStrictEqual(['another-repository']);
  const deletions = project.calls.filter(({ method }) => method === 'DELETE');
  expect(deletions).toHaveLength(lanes.length * 3);
  expect(output.errors()).toEqual([]);
});
