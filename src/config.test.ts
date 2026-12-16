import { inspect } from 'node:util';

import axios, { type AxiosError } from 'axios';
import pino from 'pino';
import { afterEach, expect, test, vi } from 'vitest';

import { ApiContext, ApiContextLevel, ApiKeyLevel } from '#src/api/context';
import { ConfigFactory, type IPermitOptions } from '#src/config';
import { type IPermitClient, type IRetryConditionError, Permit } from '#src/index';
import { LoggerFactory } from '#src/logger';
import { createMockPermit } from '#src/tests/helpers/mock-api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const marker = 'private-option-value';
const invalidOptions: [string, unknown][] = [
  ['null options', null],
  ['array options', []],
  ['string options', marker],
  ['numeric token', { token: 42 }],
  ['null token', { token: null }],
  ['empty token', { token: '' }],
  ['whitespace token', { token: `${marker} ` }],
  ['embedded token whitespace', { token: `${marker}\nkey` }],
  ['control token', { token: `${marker}\u007F` }],
  ['numeric API URL', { apiUrl: 42 }],
  ['relative API URL', { apiUrl: `/${marker}` }],
  ['credential URL with invalid scheme', { apiUrl: `ftp://user:${marker}@api.invalid` }],
  ['null PDP URL', { pdp: null }],
  ['malformed PDP URL', { pdp: marker }],
  ['whitespace PDP URL', { pdp: ` http://${marker}.invalid` }],
  // PER-16493: PDP values that are not absolute http(s) URLs never reach a log line.
  ['PDP URL without a scheme', { pdp: `user:${marker}@localhost:7766` }],
  ['PDP URL without the scheme colon', { pdp: `http//user:${marker}@pdp:7766` }],
  ['PDP URL with an unknown scheme', { pdp: `htp:/x/user:${marker}@pdp:7766/path` }],
  ['PDP URL with a slash in its password', { pdp: `http://user:pa/${marker}@host:7766` }],
  ['PDP URL with a tab in its scheme', { pdp: `ht\ttp://user:${marker}@pdp:7766` }],
  ['negative timeout', { timeout: -1 }],
  ['nonfinite timeout', { timeout: Infinity }],
  ['NaN timeout', { timeout: NaN }],
  ['oversized timeout', { timeout: 2_147_483_648 }],
  ['fractional timeout', { timeout: 0.5 }],
  ['fractional timeout above 1 ms', { timeout: 1.5 }],
  ['string timeout', { timeout: marker }],
  ['null timeout', { timeout: null }],
  ['negative API timeout', { apiTimeout: -1 }],
  ['nonfinite API timeout', { apiTimeout: Infinity }],
  ['NaN API timeout', { apiTimeout: NaN }],
  ['oversized API timeout', { apiTimeout: 2_147_483_648 }],
  ['fractional API timeout', { apiTimeout: 1.5 }],
  ['string API timeout', { apiTimeout: marker }],
  ['null API timeout', { apiTimeout: null }],
  ['string error policy', { throwOnError: marker }],
  ['null error policy', { throwOnError: null }],
  ['string PDP proxy flag', { proxyFactsViaPdp: marker }],
  ['null PDP proxy flag', { proxyFactsViaPdp: null }],
  ['negative facts timeout', { factsSyncTimeout: -1 }],
  ['nonfinite facts timeout', { factsSyncTimeout: Infinity }],
  ['string facts timeout', { factsSyncTimeout: marker }],
  ['invalid facts policy', { factsSyncTimeoutPolicy: marker }],
  ['null logger', { log: null }],
  ['array logger', { log: [] }],
  ['invalid logger level', { log: { level: marker } }],
  ['null logger level', { log: { level: null } }],
  ['invalid logger label', { log: { label: { secret: marker } } }],
  ['invalid logger JSON flag', { log: { json: marker } }],
  ['null tenancy', { multiTenancy: null }],
  ['array tenancy', { multiTenancy: [] }],
  ['empty tenant', { multiTenancy: { defaultTenant: '' } }],
  ['nonnumeric tenant flag', { multiTenancy: { useDefaultTenantIfEmpty: marker } }],
  ['incomplete REST client', { axiosInstance: {} }],
  ['null REST client', { axiosInstance: null }],
  ['incomplete PDP client', { pdpAxiosInstance: {} }],
  ['null PDP client', { pdpAxiosInstance: null }],
  ['incomplete OPA client', { opaAxiosInstance: {} }],
  ['invalid context', { apiContext: {} }],
  ['null context', { apiContext: null }],
  ['invalid retry callback', { retry: { retryCondition: {} } }],
  ['invalid PDP retry callback', { pdpRetry: { retryCondition: marker } }],
];

test.each([
  [{ retry: { maxRetries: -1 } }, 'Invalid retry.maxRetries'],
  [{ pdpRetry: { maxRetries: -1 } }, 'Invalid pdpRetry.maxRetries'],
  [{ pdpRetry: { enabled: 1 } }, 'Invalid pdpRetry.enabled'],
  [{ pdpRetry: { maxDelay: -1 } }, 'Invalid pdpRetry.maxDelay'],
  [{ pdpRetry: { backoffMultiplier: 0 } }, 'Invalid pdpRetry.backoffMultiplier'],
  [{ pdpRetry: { retryCondition: 1 } }, 'Invalid pdpRetry.retryCondition'],
  [{ pdpRetry: { retryMethods: 'GET' } }, 'Invalid pdpRetry.retryMethods'],
  [{ pdpRetry: null }, 'Invalid pdpRetry configuration'],
])('names the retry option that is invalid in %j', (options, message) => {
  expect(() => Reflect.construct(Permit, [{ token: 'test-token', ...options }])).toThrow(message);
});

test.each(invalidOptions)('rejects %s before creating a logger or transport', (_name, value) => {
  const logger = vi.spyOn(LoggerFactory, 'createLogger');
  const transport = vi.spyOn(axios, 'create');
  const options =
    value && typeof value === 'object' && !Array.isArray(value)
      ? { token: 'test-token', ...value }
      : value;
  let failure: unknown;
  try {
    Reflect.construct(Permit, [options]);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(TypeError);
  expect(inspect(failure)).not.toContain(marker);
  expect(JSON.stringify(failure)).not.toContain(marker);
  expect(logger).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

const baseUrlOptions = ['apiUrl', 'pdp'] as const;
const invalidBaseUrls = [
  `http://user:${marker}@api.invalid?${marker}=1`,
  `https://api.invalid/prefix#${marker}`,
  'http://api.invalid?',
  'http://api.invalid#',
  'http://api.invalid/prefix/?',
  'http://api.invalid/prefix/#',
  'http://api.invalid/prefix?%23=encoded',
  'http://api.invalid/prefix#%3Fencoded',
  // PER-16683: the URL parser accepts the rest. Axios refuses a scheme without `//` (`missing "//"
  // after protocol`), and the parser reads a backslash as `/`.
  `http:/user:${marker}@api.invalid:7766`,
  `HTTP:\\\\user:${marker}@api.invalid:7766`,
  `http:\\/user:${marker}@api.invalid:7766`,
  `https:user:${marker}@api.invalid:7766`,
  `https://api.invalid:7766\\${marker}`,
  `https://api.invalid:7766/prefix\\${marker}`,
  // The URL parser drops a tab, CR or LF and encodes a space, so the URL sent would differ.
  `http://user:${marker}@api.invalid:7766\n`,
  `http://api.inv\talid:7766/${marker}`,
  `http://api.invalid/pre fix/${marker}`,
];
const invalidUrlMessage = (name: string) =>
  `Invalid ${name}: expected a valid http:// or https:// URL without whitespace, ` +
  'control characters, backslashes, query or fragment.';

test.each(baseUrlOptions)('rejects malformed %s before logger and transport', (name) => {
  const logger = vi.spyOn(LoggerFactory, 'createLogger');
  const transport = vi.spyOn(axios, 'create');
  for (const value of invalidBaseUrls) {
    let outcome: unknown;
    try {
      outcome = new Permit({ token: 'test-token', [name]: value });
    } catch (error) {
      outcome = error;
    }
    expect(outcome).toBeInstanceOf(TypeError);
    expect(outcome).toHaveProperty('message', invalidUrlMessage(name));
    expect(inspect(outcome)).not.toContain(marker);
    expect(JSON.stringify(outcome)).not.toContain(marker);
    expect(outcome).not.toHaveProperty('cause');
  }
  expect(logger).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

test.each(baseUrlOptions)('checks effective %s defaults and explicit overrides', (name) => {
  const variable = name === 'pdp' ? 'PERMIT_PDP_URL' : 'PERMIT_API_URL';
  vi.stubEnv('PERMIT_API_KEY', 'environment-key');
  const logger = vi.spyOn(LoggerFactory, 'createLogger');
  const transport = vi.spyOn(axios, 'create');
  for (const value of invalidBaseUrls) {
    vi.stubEnv(variable, value);
    expect(() => new Permit({ [name]: undefined })).toThrow(invalidUrlMessage(name));
  }
  expect(logger).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  const valid = 'https://api.invalid/prefix/%3Fsegment/%23segment';
  const permit = new Permit({ [name]: valid, log: { level: 'silent' } });
  expect(permit.config[name]).toBe(valid);
});

test.each(baseUrlOptions)('preserves supported %s origins and encoded prefixes', (name) => {
  for (const value of [
    'http://localhost:7766',
    'HTTP://Host:7766',
    'HTTPS://api.invalid/prefix/',
    'https://api.invalid:8443/prefix/',
    'http://[::1]:7766/prefix/%3Fsegment/%23segment',
    'https://api.invalid/prefix/%3fsegment/%23segment',
    'https://api.invalid/prefix/%253F/%2523',
  ]) {
    const config = ConfigFactory.build({ token: 'test-token', [name]: value });
    expect(config[name]).toBe(value);
  }
});

/** The records the SDK logs at `warn` and above while it creates a client. */
function creationWarnings(options: IPermitOptions) {
  const records: unknown[] = [];
  const logger = pino(
    { level: 'warn', base: null, timestamp: false },
    { write: (line: string) => records.push(JSON.parse(line)) },
  );
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  const permit = new Permit({ token: 'test-token', ...options });
  return { permit, records };
}

test.each([
  `https://user:${marker}@api.invalid`,
  `https://${marker}@api.invalid/prefix`,
  `https://:${marker}@api.invalid`,
])('warns once that credentials in apiUrl replace the API key, without them: %#', (apiUrl) => {
  const warning = {
    level: 40,
    apiUrl: 'https://api.invalid',
    msg:
      'apiUrl has a user name or password, which replaces the API key: every REST API call ' +
      'will fail with HTTP 401. Remove the user name and password from apiUrl.',
  };
  const { permit, records } = creationWarnings({ apiUrl });
  expect(permit.config.apiUrl).toBe(apiUrl);
  expect(records).toStrictEqual([warning]);
  vi.stubEnv('PERMIT_API_URL', apiUrl);
  expect(creationWarnings({}).records).toStrictEqual([warning]);
});

test.each<IPermitOptions>([
  { apiUrl: 'https://api.invalid/a@b' },
  { apiUrl: 'https://@api.invalid' },
  { apiUrl: 'https://:@api.invalid' },
  // An OPA server behind Basic auth answers useOpa checks with these.
  { pdp: 'http://user:password@localhost:7766' },
])('does not warn when a client is created with %j', (options) => {
  expect(creationWarnings(options).records).toStrictEqual([]);
});

test('requires a nonempty effective token, keeps opaque tokens and undefined fallback', () => {
  vi.stubEnv('PERMIT_API_KEY', 'environment-key');
  expect(ConfigFactory.build({ token: undefined }).token).toBe('environment-key');
  expect(ConfigFactory.build({ token: 'opaque/key+=:value' }).token).toBe('opaque/key+=:value');
  vi.stubEnv('PERMIT_API_KEY', '');
  expect(() => ConfigFactory.build({})).toThrow('Invalid token');
  vi.stubEnv('PERMIT_API_KEY', `${marker}\t`);
  expect(() => ConfigFactory.build({})).toThrow('Invalid token');
});

test('a client can be created from the environment alone, without an options object', () => {
  vi.stubEnv('PERMIT_API_KEY', 'environment-key');
  expect(new Permit().config.token).toBe('environment-key');
});

test('a nested option left undefined keeps its default, as a top-level one does', () => {
  const config = ConfigFactory.build({
    token: 'test-token',
    log: { level: undefined, label: undefined, json: undefined },
    multiTenancy: { defaultTenant: undefined, useDefaultTenantIfEmpty: undefined },
  });
  const defaults = ConfigFactory.build({ token: 'test-token' });
  expect(config.log).toEqual(defaults.log);
  expect(config.multiTenancy).toEqual(defaults.multiTenancy);
});

test('checks invalid environment defaults before constructing transport', () => {
  vi.stubEnv('PERMIT_API_KEY', 'environment-key');
  vi.stubEnv('PERMIT_PDP_URL', marker);
  const transport = vi.spyOn(axios, 'create');
  expect(() => ConfigFactory.build({})).toThrow('Invalid pdp');
  expect(transport).not.toHaveBeenCalled();
});

test.each([0.5, 1.5])('rejects a %d ms timeout, which Axios would truncate', (timeout) => {
  let failure: unknown;
  try {
    ConfigFactory.build({ token: 'test-token', timeout });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(TypeError);
  expect(failure).toHaveProperty(
    'message',
    'Invalid timeout: expected whole milliseconds from 0 to 2147483647.',
  );
});

test('reads apiTimeout from the option, then from the environment, and has no default', () => {
  const base = { token: 'test-token' };
  expect(ConfigFactory.build(base)).not.toHaveProperty('apiTimeout');
  expect(ConfigFactory.build({ ...base, apiTimeout: 0 }).apiTimeout).toBe(0);
  for (const [value, expected] of [
    ['250', 250],
    [' 250\n', 250],
    ['0', 0],
    ['2147483647', 2_147_483_647],
  ] as const) {
    vi.stubEnv('PERMIT_API_TIMEOUT', value);
    expect(ConfigFactory.build(base).apiTimeout).toBe(expected);
    expect(ConfigFactory.build({ ...base, apiTimeout: undefined }).apiTimeout).toBe(expected);
    expect(ConfigFactory.build({ ...base, apiTimeout: 70 }).apiTimeout).toBe(70);
    expect(() => Reflect.construct(Permit, [{ ...base, apiTimeout: null }])).toThrow(
      'Invalid apiTimeout',
    );
  }
});

test.each(['', ' ', marker, '10s', '1.5', '-1', '1e3', '0x10', '2147483648'])(
  'rejects PERMIT_API_TIMEOUT=%j, unless the option replaces it',
  (value) => {
    vi.stubEnv('PERMIT_API_TIMEOUT', value);
    expect(() => ConfigFactory.build({ token: 'test-token' })).toThrow(
      new TypeError('Invalid apiTimeout: expected whole milliseconds from 0 to 2147483647.'),
    );
    expect(ConfigFactory.build({ token: 'test-token', apiTimeout: 70 }).apiTimeout).toBe(70);
  },
);

test('preserves zero/undefined timeout and nullable facts options', () => {
  const base = { token: 'test-token' };
  expect(ConfigFactory.build({ ...base, timeout: 0 }).timeout).toBe(0);
  expect(ConfigFactory.build({ ...base, timeout: 2_147_483_647 }).timeout).toBe(2_147_483_647);
  expect(ConfigFactory.build({ ...base, timeout: undefined }).timeout).toBeUndefined();
  expect(ConfigFactory.build({ ...base, factsSyncTimeout: 0 }).factsSyncTimeout).toBe(0);
  expect(ConfigFactory.build({ ...base, factsSyncTimeout: null }).factsSyncTimeout).toBeNull();
  expect(
    ConfigFactory.build({ ...base, factsSyncTimeoutPolicy: 'ignore' }).factsSyncTimeoutPolicy,
  ).toBe('ignore');
  expect(
    ConfigFactory.build({ ...base, factsSyncTimeoutPolicy: 'fail' }).factsSyncTimeoutPolicy,
  ).toBe('fail');
});

test('snapshots and freezes owned settings while keeping clients and callbacks live', () => {
  const caller = axios.create();
  const condition = Object.assign((_error: IRetryConditionError) => true, { enabled: true });
  const options: IPermitOptions = {
    token: 'original',
    axiosInstance: caller,
    pdpAxiosInstance: caller,
    opaAxiosInstance: caller,
    log: { level: 'silent' },
    multiTenancy: { defaultTenant: 'original-tenant' },
    retry: { maxRetries: 1, retryMethods: ['GET'], retryCondition: condition },
    pdpRetry: { maxRetries: 2, retryMethods: ['POST'] },
  };
  const config = ConfigFactory.build(options);
  options.token = 'changed';
  if (options.log) options.log.level = 'debug';
  if (options.multiTenancy) options.multiTenancy.defaultTenant = 'changed-tenant';
  if (options.retry && options.retry.retryMethods) {
    Reflect.set(options.retry.retryMethods, 0, 'POST');
  }
  expect(config.token).toBe('original');
  expect(config.log.level).toBe('silent');
  expect(config.multiTenancy.defaultTenant).toBe('original-tenant');
  expect(config.retry && config.retry.retryMethods).toEqual(['GET']);
  for (const settings of [config, config.log, config.multiTenancy, config.retry, config.pdpRetry]) {
    expect(Object.isFrozen(settings)).toBe(true);
  }
  expect(config.retry && Object.isFrozen(config.retry.retryMethods)).toBe(true);
  expect(config.pdpRetry && Object.isFrozen(config.pdpRetry.retryMethods)).toBe(true);
  expect(config.axiosInstance).toBe(caller);
  expect(config.pdpAxiosInstance).toBe(caller);
  expect(config.opaAxiosInstance).toBe(caller);
  expect(config.retry && config.retry.retryCondition).toBe(condition);
  expect(Object.isFrozen(caller)).toBe(false);
  expect(Object.isFrozen(caller.defaults)).toBe(false);
  expect(Object.isFrozen(condition)).toBe(false);
  caller.defaults.timeout = 17;
  condition.enabled = false;
  expect(config.axiosInstance.defaults.timeout).toBe(17);
  expect(condition.enabled).toBe(false);
});

test('rejects malformed callable Axios facades', () => {
  const incomplete = Object.assign(() => {}, { request: () => {}, defaults: {} });
  expect(() => Reflect.construct(Permit, [{ token: 'test', axiosInstance: incomplete }])).toThrow(
    'Invalid axiosInstance',
  );
  const missingManager = axios.create();
  Reflect.set(missingManager.interceptors, 'response', null);
  for (const option of ['pdpAxiosInstance', 'opaAxiosInstance']) {
    expect(() => Reflect.construct(Permit, [{ token: 'test', [option]: missingManager }])).toThrow(
      `Invalid ${option}`,
    );
  }
});

test('adds no pdpAxiosInstance to the settings when none is supplied', () => {
  expect(ConfigFactory.build({ token: 'test' })).not.toHaveProperty('pdpAxiosInstance');
  expect(ConfigFactory.build({ token: 'test', pdpAxiosInstance: undefined })).not.toHaveProperty(
    'pdpAxiosInstance',
  );
});

test('owns independent snapshots of a supplied context and preserves its permissions', () => {
  const supplied = new ApiContext();
  supplied._saveApiKeyAccessibleScope('org', 'project');
  supplied.setEnvironmentLevelContext('org', 'project', 'first-environment');
  const first = ConfigFactory.build({ token: 'first', apiContext: supplied });
  const second = ConfigFactory.build({ token: 'second', apiContext: supplied });
  expect(first.apiContext).not.toBe(supplied);
  expect(second.apiContext).not.toBe(first.apiContext);
  expect(first.apiContext.environmentContext).toEqual({
    projId: 'project',
    envId: 'first-environment',
  });
  supplied.setEnvironmentLevelContext('org', 'project', 'caller-environment');
  first.apiContext.setEnvironmentLevelContext('org', 'project', 'sdk-environment');
  expect(second.apiContext.environment).toBe('first-environment');
  expect(supplied.environment).toBe('caller-environment');
  expect(first.apiContext.environment).toBe('sdk-environment');
  expect(() => first.apiContext.setProjectLevelContext('org', 'other-project')).toThrow();
});

const suppliedSelections = [
  {
    name: 'organization',
    level: ApiContextLevel.ORGANIZATION,
    project: null,
    select: (context: ApiContext) => context.setOrganizationLevelContext('org'),
  },
  {
    name: 'project',
    level: ApiContextLevel.PROJECT,
    project: 'project',
    select: (context: ApiContext) => context.setProjectLevelContext('org', 'project'),
  },
];

test.each(suppliedSelections)(
  'copies a supplied $name-level selection with its permissions',
  ({ level, project, select }) => {
    const supplied = new ApiContext();
    supplied._saveApiKeyAccessibleScope('org', 'project');
    select(supplied);
    const copy = ConfigFactory.build({ token: 'test', apiContext: supplied }).apiContext;
    expect(copy).not.toBe(supplied);
    expect([copy.contextLevel, copy.organization, copy.project, copy.environment]).toEqual([
      level,
      'org',
      project,
      null,
    ]);
    expect(copy.permittedAccessLevel).toBe(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
  },
);

const contextBridgeKey = Symbol.for('permitio.ApiContext.snapshot');
const validSnapshot = {
  scope: {
    level: 'PROJECT_LEVEL_API_KEY',
    organization: 'org',
    project: 'project',
    environment: null,
  },
  selection: { level: 3, organization: 'org', project: 'project', environment: 'environment' },
};

test('the readonly context bridge exposes only detached permission and selection copies', () => {
  const context = new ApiContext();
  context._saveApiKeyAccessibleScope('org', 'project');
  context.setEnvironmentLevelContext('org', 'project', 'environment');
  const descriptor = Object.getOwnPropertyDescriptor(context, contextBridgeKey);
  expect(descriptor).toMatchObject({ writable: false, configurable: false, enumerable: false });
  const bridge: unknown = Reflect.get(context, contextBridgeKey);
  if (typeof bridge !== 'function') throw new TypeError('Context fixture has no snapshot bridge.');
  const snapshot: unknown = Reflect.apply(bridge, context, []);
  expect(snapshot).toStrictEqual(validSnapshot);
  if (snapshot === null || typeof snapshot !== 'object') {
    throw new Error('Invalid snapshot fixture.');
  }
  const scope: unknown = Reflect.get(snapshot, 'scope');
  const selection: unknown = Reflect.get(snapshot, 'selection');
  if (
    scope === null ||
    typeof scope !== 'object' ||
    selection === null ||
    typeof selection !== 'object'
  ) {
    throw new Error('Invalid snapshot fields in fixture.');
  }
  Reflect.set(scope, 'project', 'forbidden-project');
  Reflect.set(selection, 'environment', 'changed-environment');
  expect(context.environment).toBe('environment');
  expect(() => context.setProjectLevelContext('org', 'forbidden-project')).toThrow();
  expect(Reflect.set(context, contextBridgeKey, () => validSnapshot)).toBe(false);
});

test('borrowed snapshot bridges reject receivers absent from the originating class state', () => {
  const real = new ApiContext();
  const fake: object = Object.create(ApiContext.prototype);
  Object.defineProperty(fake, contextBridgeKey, { value: Reflect.get(real, contextBridgeKey) });
  expect(() => Reflect.construct(Permit, [{ token: 'test', apiContext: fake }])).toThrow(TypeError);
});

test('a fake partial context cannot pass as an option via a snapshot-shaped function', () => {
  const fake = { [contextBridgeKey]: () => validSnapshot };
  expect(() => Reflect.construct(Permit, [{ token: 'test', apiContext: fake }])).toThrow(TypeError);
});

const contextMethods = {
  _saveApiKeyAccessibleScope: () => {},
  setOrganizationLevelContext: () => {},
  setProjectLevelContext: () => {},
  setEnvironmentLevelContext: () => {},
};
const incompleteContexts: [string, () => object][] = [
  [
    'the context methods and a valid bridge without the context properties',
    () =>
      Object.defineProperty({ ...contextMethods }, contextBridgeKey, {
        value: () => validSnapshot,
      }),
  ],
  ['a context prototype without a snapshot bridge', () => Object.create(ApiContext.prototype)],
  [
    'a context prototype with a snapshot in place of the bridge function',
    () =>
      Object.defineProperty(Object.create(ApiContext.prototype), contextBridgeKey, {
        value: validSnapshot,
      }),
  ],
];

test.each(incompleteContexts)('rejects %s', (_name, build) => {
  expect(() => Reflect.construct(Permit, [{ token: 'test', apiContext: build() }])).toThrow(
    'Invalid apiContext: expected an ApiContext with valid permissions and selection.',
  );
});

const malformedSnapshots: [string, unknown][] = [
  ['null', null],
  ['array', []],
  ['missing fields', {}],
  [
    'missing scope project',
    {
      ...validSnapshot,
      scope: { level: 'ORGANIZATION_LEVEL_API_KEY', organization: 'org', environment: null },
    },
  ],
  [
    'missing scope organization',
    { ...validSnapshot, scope: { ...validSnapshot.scope, organization: undefined } },
  ],
  ['blank scope project', { ...validSnapshot, scope: { ...validSnapshot.scope, project: '' } }],
  [
    'environment without scope project',
    {
      ...validSnapshot,
      scope: { ...validSnapshot.scope, project: null, environment: 'environment' },
    },
  ],
  [
    'incorrect permission level',
    { ...validSnapshot, scope: { ...validSnapshot.scope, level: 'ORGANIZATION_LEVEL_API_KEY' } },
  ],
  ['missing selection', { scope: validSnapshot.scope }],
  [
    'invalid selection level',
    { ...validSnapshot, selection: { ...validSnapshot.selection, level: 99 } },
  ],
  [
    'uninitialized selection with an organization',
    {
      ...validSnapshot,
      selection: { level: 0, organization: 'org', project: null, environment: null },
    },
  ],
  [
    'organization selection with a project',
    { ...validSnapshot, selection: { ...validSnapshot.selection, level: 1, environment: null } },
  ],
  [
    'project selection with an environment',
    { ...validSnapshot, selection: { ...validSnapshot.selection, level: 2 } },
  ],
  [
    'environment without selected project',
    { ...validSnapshot, selection: { ...validSnapshot.selection, project: null } },
  ],
  [
    'selected project outside permission scope',
    { ...validSnapshot, selection: { ...validSnapshot.selection, project: 'forbidden-project' } },
  ],
  ['selection without permissions', { ...validSnapshot, scope: null }],
];

test.each(malformedSnapshots)(
  'rejects %s snapshot before logger or transport creation',
  (_name, snapshot) => {
    const fake: object = Object.create(ApiContext.prototype);
    Object.defineProperty(fake, contextBridgeKey, { value: () => snapshot });
    const logger = vi.spyOn(LoggerFactory, 'createLogger');
    const transport = vi.spyOn(axios, 'create');
    expect(() => Reflect.construct(Permit, [{ token: 'test', apiContext: fake }])).toThrow(
      TypeError,
    );
    expect(logger).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  },
);

test('snapshot bridge errors never expose caller error text or retain a cause', () => {
  const fake: object = Object.create(ApiContext.prototype);
  Object.defineProperty(fake, contextBridgeKey, {
    get() {
      throw new Error(marker);
    },
  });
  let failure: unknown;
  try {
    Reflect.construct(Permit, [{ token: 'test', apiContext: fake }]);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(TypeError);
  expect(inspect(failure)).not.toContain(marker);
  expect(failure).not.toHaveProperty('cause');
});

test('prevents mutation from changing REST, PDP or OPA credentials', async () => {
  const { permit, rest, pdp, opa } = createMockPermit({ token: 'original' });
  expect(Reflect.set(permit.config, 'token', 'changed')).toBe(false);
  expect(Reflect.set(permit, 'config', {})).toBe(false);
  rest.resolveWith({ key: 'alice' });
  pdp.resolveWith({ allow: true });
  opa.resolveWith({ result: { allow: true } });
  await permit.api.users.get('alice');
  expect(await permit.check('alice', 'read', 'doc')).toBe(true);
  expect(await permit.check('alice', 'read', 'doc', {}, { useOpa: true })).toBe(true);
  for (const request of [rest.last, pdp.last, opa.last]) {
    expect(request?.headers['Authorization']).toBe('Bearer original');
  }
});

const tokenCanary = 'permit_key_config_token_canary';

test('keeps the token readable but redacts it from inspect and JSON', () => {
  const permit = new Permit({ token: tokenCanary, log: { level: 'silent' } });
  expect(permit.config.token).toBe(tokenCanary);
  const serialized = JSON.stringify(permit.config);
  expect(serialized).not.toContain(tokenCanary);
  expect(JSON.parse(serialized)).toMatchObject({
    token: '[REDACTED]',
    pdp: 'http://localhost:7766',
  });
  for (const target of [permit, permit.api]) {
    const json = JSON.stringify(target);
    expect(json).not.toContain(tokenCanary);
    expect(json).toContain('"token":"[REDACTED]"');
    expect(json).toContain('"accessToken":"[REDACTED]"');
  }
  expect(inspect(permit.config)).toContain("token: '[REDACTED]'");
  for (const options of [{}, { depth: Infinity }, { depth: Infinity, showHidden: true }]) {
    expect(inspect(permit, options)).not.toContain(tokenCanary);
    expect(inspect(permit.api.users, options)).not.toContain(tokenCanary);
  }
});

test('keeps the token in a spread copy used to construct a new client', () => {
  const permit = new Permit({ token: tokenCanary, log: { level: 'silent' } });
  const copy = { ...permit.config };
  expect(copy.token).toBe(tokenCanary);
  expect(Object.keys(copy)).not.toContain('toJSON');
  const next = new Permit({ ...permit.config, pdp: 'http://127.0.0.1:7000' });
  expect(next.config.token).toBe(tokenCanary);
  expect(inspect(next)).not.toContain(tokenCanary);
  expect(JSON.stringify(next)).not.toContain(tokenCanary);
});

test('rejects the redacted placeholder that a JSON round-trip of the configuration carries', () => {
  const permit = new Permit({ token: tokenCanary, log: { level: 'silent' } });
  const serialized = JSON.stringify(permit.config);
  const parsed: unknown = JSON.parse(serialized);
  const { apiContext: _apiContext, ...settings } = parsed as Record<string, unknown>;
  for (const options of [parsed, settings]) {
    let failure: unknown;
    try {
      Reflect.construct(Permit, [options]);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).toHaveProperty(
      'message',
      'Invalid token: a redacted placeholder was passed; pass the API key.',
    );
  }
});

// Only util.inspect() and JSON.stringify() redact. Pino reads a merge object's and child
// bindings' own properties, so it prints the key; changing that must be a deliberate decision.
test('prints the token when the configuration is a pino merge object or child bindings', () => {
  const permit = new Permit({ token: tokenCanary, log: { level: 'silent' } });
  const lines: string[] = [];
  const logger = pino(
    { level: 'info' },
    {
      write(line: string) {
        lines.push(line);
      },
    },
  );
  logger.info(permit.config, 'merge object');
  logger.child(permit.config).info('child bindings');
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    expect(JSON.parse(line)).toMatchObject({ token: tokenCanary });
  }
});

const takesAxiosError = (error: AxiosError): boolean => error.response?.status === 503;

// Strict compilation checks these unreachable calls without running invalid constructors.
function constructorTypeChecks(): void {
  const caller = axios.create();
  void new Permit({ token: 'test', axiosInstance: caller, retry: { retryCondition: () => true } });
  // @ts-expect-error An incomplete object is not an AxiosInstance.
  void new Permit({ token: 'test', axiosInstance: { defaults: {} } });
  // @ts-expect-error The PDP also requires an intact AxiosInstance.
  void new Permit({ token: 'test', pdpAxiosInstance: { request: () => {} } });
  // @ts-expect-error OPA also requires an intact AxiosInstance.
  void new Permit({ token: 'test', opaAxiosInstance: { request: () => {} } });
  // @ts-expect-error A retry callback must be callable.
  void new Permit({ token: 'test', retry: { retryCondition: {} } });
  // @ts-expect-error Retry callbacks return boolean decisions.
  void new Permit({ token: 'test', retry: { retryCondition: () => 'yes' } });
  // Functions written for the Axios error of 2.7.6 and 2.7.7 still compile when they read these.
  void new Permit({
    token: 'test',
    retry: {
      retryCondition: (error) =>
        error.code === 'ECONNRESET' ||
        error.response?.status === 503 ||
        Number(error.response?.headers['retry-after']) < 5 ||
        error.config?.method === 'get',
    },
    pdpRetry: { retryCondition: ({ code, response }) => !response && code === 'ENOTFOUND' },
  });
  // @ts-expect-error Request headers, which hold the API key, are not passed.
  void new Permit({ token: 'test', retry: { retryCondition: (error) => !error.config.headers } });
  // @ts-expect-error The request body is not passed.
  void new Permit({ token: 'test', retry: { retryCondition: (error) => !error.config.data } });
  // @ts-expect-error The response body is not passed.
  void new Permit({ token: 'test', retry: { retryCondition: (error) => !error.response?.data } });
  void new Permit({
    token: 'test',
    // @ts-expect-error Other response headers are not passed.
    retry: { retryCondition: ({ response }) => !response?.headers['date'] },
  });
  // @ts-expect-error The message, which can name the host, is not passed.
  void new Permit({ token: 'test', retry: { retryCondition: (error) => !error.message } });
  // @ts-expect-error A function that asks for the whole Axios error does not get one.
  void new Permit({ token: 'test', retry: { retryCondition: takesAxiosError } });
  // @ts-expect-error API context must preserve its complete class type.
  void new Permit({ token: 'test', apiContext: {} });
  const permit = new Permit({ token: 'test' });
  const facade: IPermitClient = permit;
  // @ts-expect-error The exported client interface also preserves the config binding.
  facade.config = permit.config;
  // @ts-expect-error Owned top-level settings are immutable.
  permit.config.token = 'changed';
  // @ts-expect-error Owned nested settings are immutable.
  permit.config.log.level = 'debug';
  // @ts-expect-error Owned retry options are immutable.
  if (permit.config.retry) permit.config.retry.maxRetries = 4;
  // @ts-expect-error Owned retry method arrays are immutable.
  if (permit.config.retry) permit.config.retry.retryMethods?.push('POST');
}

void constructorTypeChecks;
