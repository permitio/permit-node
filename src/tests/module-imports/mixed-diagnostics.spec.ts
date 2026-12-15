import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PRIVATE_VALUES = [
  'FIRST_OPAQUE_TOKEN',
  'SECOND_OPAQUE_TOKEN',
  'first_private',
  'second_private',
  'FIRST_RESPONSE_ONLY_CREDENTIAL',
  'SECOND_RESPONSE_ONLY_CREDENTIAL',
];

const runtimeProbe = `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import * as esm from 'permitio';
const require = createRequire(import.meta.url);
const cjs = require('permitio');
const axios = require('axios');
const pino = require('pino');
const privateValues = ${JSON.stringify(PRIVATE_VALUES)};
function context(sdk) {
  const result = new sdk.ApiContext();
  result._saveApiKeyAccessibleScope('org', 'project', 'environment');
  result.setEnvironmentLevelContext('org', 'project', 'environment');
  return result;
}
function client(sdk, token, caller) {
  return new sdk.Permit({
    token, apiContext: context(sdk), axiosInstance: caller, retry: false,
    log: { level: 'debug', json: true },
  });
}
function safe(error) {
  const lines = [];
  const logger = pino({ level: 'error' }, { write: line => lines.push(line) });
  logger.error({ err: error }, 'Application error');
  const representations = [
    String(error), inspect(error, { depth: Infinity }), JSON.stringify(error), ...lines,
  ];
  for (const value of representations) {
    for (const secret of privateValues) {
      assert.ok(!value.includes(secret), 'Public failure leaked private data');
    }
  }
}
async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  assert.fail('Expected the caller adapter to reject');
}
for (const [firstModule, secondModule] of [[cjs, esm], [esm, cjs]]) {
  const raw = Object.assign(new Error('Caller failed for FIRST_OPAQUE_TOKEN first_private'), {
    code: 'FIRST_OPAQUE_TOKEN',
  });
  const originalKeys = Reflect.ownKeys(raw);
  const caller = axios.create({ adapter: async () => { throw raw; } });
  const first = client(firstModule, privateValues[0], caller);
  const firstError = await rejection(first.api.users.create({
    key: 'first', attributes: { note: privateValues[2] },
  }));
  assert.ok(firstError instanceof firstModule.PermitApiError);
  safe(firstError);
  raw.message = 'Caller failed for FIRST_OPAQUE_TOKEN first_private ' +
    'SECOND_OPAQUE_TOKEN second_private';
  const second = client(secondModule, privateValues[1], caller);
  const secondError = await rejection(second.api.users.create({
    key: 'second', attributes: { note: privateValues[3] },
  }));
  assert.ok(secondError instanceof secondModule.PermitApiError);
  assert.equal(secondError.code, undefined);
  safe(secondError);
  safe(new secondModule.PermitContextError(raw.message, { cause: raw }));
  assert.deepEqual(Reflect.ownKeys(raw), originalKeys);
  assert.equal(raw.code, privateValues[0]);
  assert.ok(raw.message.includes(privateValues[2]));
  const unrelated = client(secondModule, privateValues[1], axios.create({
    adapter: async () => {
      throw Object.assign(new Error('Service unavailable'), { code: 'ECONNRESET' });
    },
  }));
  const otherError = await rejection(unrelated.api.users.get('unrelated'));
  assert.equal(otherError.message, 'Service unavailable');
  assert.equal(otherError.code, 'ECONNRESET');
}
for (const [firstModule, secondModule] of [[cjs, esm], [esm, cjs]]) {
  const firstSecret = 'FIRST_RESPONSE_ONLY_CREDENTIAL';
  const secondSecret = 'SECOND_RESPONSE_ONLY_CREDENTIAL';
  const config = {
    headers: new axios.AxiosHeaders(), url: 'https://control.example/proxy_configs',
  };
  const raw = new axios.AxiosError('Proxy denied', firstSecret, config, undefined, {
    config, status: 422, statusText: 'Denied', headers: {},
    data: { detail: 'Proxy configuration denied', secret: firstSecret },
  });
  const caller = axios.create({ adapter: async () => { throw raw; } });
  const first = client(firstModule, 'ordinary-token', caller);
  const firstFailure = await rejection(first.api.proxyConfigs.get('payments'));
  assert.ok(firstFailure instanceof firstModule.PermitApiError);
  assert.equal(firstFailure.status, 422);
  assert.equal(firstFailure.code, undefined);
  safe(firstFailure);
  raw.response.data = { detail: 'Proxy configuration denied', secret: secondSecret };
  raw.message = 'Proxy denied ' + firstSecret + ' ' + secondSecret;
  const second = client(secondModule, 'ordinary-token', caller);
  const secondFailure = await rejection(second.api.proxyConfigs.get('payments'));
  assert.ok(secondFailure instanceof secondModule.PermitApiError);
  assert.equal(secondFailure.code, undefined);
  assert.equal(secondFailure.status, 422);
  safe(secondFailure);
  safe(new secondModule.PermitContextError(raw.message, { cause: raw }));
  assert.equal(raw.code, firstSecret);
  assert.equal(raw.response.data.secret, secondSecret);
  assert.ok(raw.message.includes(firstSecret));
}
console.log('MIXED_DIAGNOSTICS_OK');
`;

test('CJS and ESM preserve prior caller and response privacy in both directions', async () => {
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', runtimeProbe],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout).toContain('MIXED_DIAGNOSTICS_OK');
  expect(stderr).toBe('');
  for (const secret of PRIVATE_VALUES) expect(stdout).not.toContain(secret);
});

// The SDK clears a caller's default Basic auth before sending, so the failure's config loses it.
const SHORT_CALLER_CREDENTIAL = /\b(?:svc|hunter2|pxu|pw9)\b|k3y-77/u;
const callerCredentialProbe = `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import * as esm from 'permitio';
const require = createRequire(import.meta.url);
const cjs = require('permitio');
const axios = require('axios');
const pino = require('pino');
const short = ${SHORT_CALLER_CREDENTIAL.toString()};
const echo = 'auth svc/hunter2 via pxu:pw9 key k3y-77v2 rejected';
const redacted = 'auth [REDACTED]/[REDACTED] via [REDACTED]:[REDACTED] key [REDACTED]v2 rejected';
function context(sdk) {
  const result = new sdk.ApiContext();
  result._saveApiKeyAccessibleScope('org', 'project', 'environment');
  result.setEnvironmentLevelContext('org', 'project', 'environment');
  return result;
}
async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  assert.fail('Expected the caller adapter to reject');
}
// The second failure is not an Axios error, so it names no request config.
const failures = [
  (config) => new axios.AxiosError('Bad Request', 'ERR_BAD_REQUEST', config, undefined, {
    config, status: 400, statusText: 'Bad Request', headers: {}, data: { message: echo },
  }),
  () => new Error(echo),
];
for (const [sdk, failure] of [cjs, esm].flatMap((sdk) => failures.map((make) => [sdk, make]))) {
  const caller = axios.create({
    auth: { username: 'svc', password: 'hunter2' },
    proxy: { host: 'proxy.example', port: 3128, auth: { username: 'pxu', password: 'pw9' } },
    params: { api_key: 'k3y-77' },
    adapter: async (config) => { throw failure(config); },
  });
  const permit = new sdk.Permit({
    token: 'ordinary-token', apiContext: context(sdk), axiosInstance: caller, retry: false,
    log: { level: 'debug', json: true },
  });
  const error = await rejection(permit.api.users.get('someone'));
  assert.ok(error instanceof sdk.PermitApiError);
  assert.equal(error.message, redacted);
  assert.equal(error.cause.message, redacted);
  assert.equal(error.originalError.message, redacted);
  const lines = [];
  const logger = pino({ level: 'error' }, { write: line => lines.push(line) });
  logger.error({ err: error }, 'Application error');
  for (const value of [
    error.message, String(error), inspect(error, { depth: Infinity, showHidden: true }),
    JSON.stringify(error), ...lines,
  ]) {
    assert.ok(!short.test(value), 'Public failure leaked a caller default credential');
  }
}
console.log('CALLER_CREDENTIALS_OK');
`;

test('CJS and ESM redact a caller instance default auth and params', async () => {
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', callerCredentialProbe],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout).toContain('CALLER_CREDENTIALS_OK');
  expect(stdout).toContain('[REDACTED]/[REDACTED] via [REDACTED]:[REDACTED]');
  expect(stderr).toBe('');
  expect(stdout).not.toMatch(SHORT_CALLER_CREDENTIAL);
});

for (const [name, value, enumerable] of [
  ['wrong value', '{ private: "collision-private-canary" }', 'false'],
  ['enumerable map', 'new WeakMap()', 'true'],
] as const) {
  test(`incompatible shared diagnostics state fails clearly for a ${name}`, async () => {
    const probe = `
import assert from 'node:assert/strict';
Object.defineProperty(globalThis, Symbol.for('permitio.diagnostics.failurePrivacy.v1'), {
  value: ${value}, enumerable: ${enumerable}, writable: false, configurable: false,
});
const failure = await import('permitio').then(() => undefined, error => error);
assert.ok(failure instanceof TypeError);
assert.match(failure.message, /Permit diagnostic privacy state is incompatible/);
assert.ok(!failure.message.includes('collision-private-canary'));
console.log('INCOMPATIBLE_PRIVACY_STATE_OK');
`;
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', probe],
      { cwd: root, encoding: 'utf8', timeout: 30_000 },
    );
    expect(stdout.trim()).toBe('INCOMPATIBLE_PRIVACY_STATE_OK');
    expect(stderr).toBe('');
  });
}
