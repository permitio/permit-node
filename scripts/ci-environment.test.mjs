import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';

import {
  cleanupEnvironments,
  fetchEnvironmentKey,
  provisionEnvironment,
  runCiEnvironment,
} from '#scripts/ci-environment.mjs';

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

function fakeFetch(reply) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url: url.href, ...options, attempt: calls.length + 1 });
    return reply(url, options, calls.length);
  };
  return { fetch, calls };
}

function json(body, status) {
  return new Response(JSON.stringify(body), { status });
}

function environment(extra = {}) {
  return {
    PROJECT_ID: 'local-project',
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

test('provision sends the project key as a bearer header and records env_id', async () => {
  const env = environment();
  const { fetch, calls } = fakeFetch(() => json({ id: 'env-uuid' }, 201));
  expect(await provisionEnvironment({ env, fetch })).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    url: 'https://api.permit.io/v2/projects/local-project/envs',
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
    url: 'https://api.permit.io/v2/api-key/local-project/env-uuid',
    method: 'GET',
    headers: { authorization: 'Bearer local-token' },
  });
  expect(output.logs()).toEqual([`::add-mask::${canary}`]);
  expect(output.errors()).toEqual([]);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain(`api_key<<`);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toContain(`\n${canary}\n`);
});

test('fetch-key escapes percent signs in the mask so the runner matches the raw key', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch } = fakeFetch(() => json({ secret: 'key%25value' }, 200));
  expect(await fetchEnvironmentKey({ env, fetch })).toBe(0);
  expect(output.logs()).toEqual(['::add-mask::key%2525value']);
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
  expect(output.logs()).toEqual([`::add-mask::${canary}`]);
});

test('fetch-key refuses a 2xx reply without a secret and prints no body', async () => {
  const output = captureConsole();
  const env = environment({ ENV_ID: 'env-uuid' });
  const { fetch } = fakeFetch(() => json({ other: canary }, 200));
  expect(await fetchEnvironmentKey({ env, fetch })).toBe(1);
  expect(output.errors().join('\n')).not.toContain(canary);
  expect(output.logs()).toEqual([]);
});

test.each([
  [['200', '404'], 0],
  [['500', '204'], 1],
  [['404', '503'], 1],
  [['network', '404'], 1],
])('cleanup attempts both environments and reports %j', async (statuses, expected) => {
  const output = captureConsole();
  const [first, second] = statuses;
  const { fetch, calls } = fakeFetch((url) => {
    if (url.pathname.endsWith('/owned-1-n22')) {
      if (first === 'network') throw new TypeError('fetch failed');
      return json({}, Number(first));
    }
    return json({}, Number(second));
  });
  const env = environment({
    ENV_KEY_PREFIX: 'owned',
    NODE_LABELS: '22 24',
    GITHUB_RUN_ATTEMPT: '1',
  });
  expect(await cleanupEnvironments({ env, fetch, retryDelayMs: 0 })).toBe(expected);
  expect(new Set(calls.map((call) => call.url.split('/').pop()))).toStrictEqual(
    new Set([
      'owned-1-n22',
      'owned-1-n22-env-1',
      'owned-1-n22-env-2',
      'owned-1-n24',
      'owned-1-n24-env-1',
      'owned-1-n24-env-2',
    ]),
  );
  if (expected === 1) {
    expect(output.errors().join('\n')).toContain('::error::Temp env owned-1-n');
  }
});

test('cleanup deletes the keys of every earlier attempt and tolerates absent ones', async () => {
  const output = captureConsole();
  const { fetch, calls } = fakeFetch((url) => {
    return json({}, url.pathname.includes('-2-') ? 404 : 200);
  });
  const env = environment({
    ENV_KEY_PREFIX: 'owned',
    NODE_LABELS: '22',
    GITHUB_RUN_ATTEMPT: '2',
  });
  expect(await cleanupEnvironments({ env, fetch, retryDelayMs: 0 })).toBe(0);
  expect(calls.map((call) => call.url.split('/').pop())).toStrictEqual([
    'owned-1-n22',
    'owned-1-n22-env-1',
    'owned-1-n22-env-2',
    'owned-2-n22',
    'owned-2-n22-env-1',
    'owned-2-n22-env-2',
  ]);
  expect(calls.map((call) => call.method)).toStrictEqual(Array.from({ length: 6 }, () => 'DELETE'));
  expect(output.errors()).toEqual([]);
});

test('cleanup fails on a non-JSON 404 instead of treating the environment as absent', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => new Response('<html>not found</html>', { status: 404 }));
  const env = environment({ ENV_KEY_PREFIX: 'owned', NODE_LABELS: '22', GITHUB_RUN_ATTEMPT: '1' });
  expect(await cleanupEnvironments({ env, fetch, retryDelayMs: 0 })).toBe(1);
  expect(output.errors()).toContain(
    '::error::Temp env owned-1-n22 was not deleted (HTTP 404); ' +
      'delete that environment key from the CI project by hand.',
  );
  expect(output.logs().join('\n')).not.toContain('does not exist');
});

test('a failed cleanup names the environment key and not the CI project ID', async () => {
  const output = captureConsole();
  const { fetch } = fakeFetch(() => json({ detail: 'server error' }, 500));
  const env = environment({
    PROJECT_ID: 'secret-project-id',
    ENV_KEY_PREFIX: 'owned',
    NODE_LABELS: '22',
    GITHUB_RUN_ATTEMPT: '1',
  });
  expect(await cleanupEnvironments({ env, fetch, retryDelayMs: 0 })).toBe(1);
  expect(output.errors().join('\n')).toContain('Temp env owned-1-n22 was not deleted');
  expect(output.errors().join('\n')).not.toContain('secret-project-id');
});

test.each(['PROJECT_API_KEY', 'PROJECT_ID'])(
  'cleanup does nothing and succeeds when %s is unset',
  async (secret) => {
    const output = captureConsole();
    const { fetch, calls } = fakeFetch(() => json({}, 200));
    const env = environment({ [secret]: '', NODE_LABELS: '22', ENV_KEY_PREFIX: 'owned' });
    expect(await cleanupEnvironments({ env, fetch })).toBe(0);
    expect(calls).toHaveLength(0);
    expect(output.logs()).toEqual([
      '::notice::Backend secrets are not set; no temp env was provisioned.',
    ]);
  },
);

test.each(['0', '01', 'two', ''])(
  'cleanup refuses GITHUB_RUN_ATTEMPT %j without a request',
  async (attempt) => {
    const output = captureConsole();
    const { fetch, calls } = fakeFetch(() => json({}, 200));
    const env = environment({
      ENV_KEY_PREFIX: 'owned',
      NODE_LABELS: '22',
      GITHUB_RUN_ATTEMPT: attempt,
    });
    expect(await runCiEnvironment('cleanup', cleanupEnvironments, env, fetch)).toBe(1);
    expect(calls).toHaveLength(0);
    expect(output.errors()).toHaveLength(1);
    expect(output.errors()[0]).toMatch(/^::error::CI environment cleanup failed: /u);
  },
);

test('a missing variable fails with its name and the exit code, without a request', async () => {
  const output = captureConsole();
  const { fetch, calls } = fakeFetch(() => json({}, 200));
  const env = environment({ ENV_KEY: '' });
  expect(await runCiEnvironment('provision', provisionEnvironment, env, fetch)).toBe(1);
  expect(calls).toHaveLength(0);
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

  const { fetch, calls } = fakeFetch(() => json({}, 200));
  const env = environment({
    ENV_KEY_PREFIX: expandRun(prefixTemplate, ''),
    NODE_LABELS: cleanupLabels,
    GITHUB_RUN_ATTEMPT: '2',
  });
  expect(await cleanupEnvironments({ env, fetch, retryDelayMs: 0 })).toBe(0);
  const deleted = calls.map((call) => call.url.split('/').pop());

  // Attempt 1 is an earlier attempt of this run, so its lane and suite keys are deleted too.
  const earlierAttempt = created.map((key) => key.replace('-2-', '-1-'));
  expect(new Set(created).size).toBe(created.length);
  expect(deleted.sort()).toStrictEqual(
    [...created, ...suiteKeys(created), ...earlierAttempt, ...suiteKeys(earlierAttempt)].sort(),
  );
  expect(output.errors()).toEqual([]);
});
