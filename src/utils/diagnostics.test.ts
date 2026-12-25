import { inspect } from 'node:util';

import axios, { AxiosError, AxiosHeaders } from 'axios';
import { expect, test } from 'vitest';

import {
  diagnosticApiError,
  diagnosticAxiosError,
  diagnosticCause,
  diagnosticCredentialSecrets,
  diagnosticErrorDetails,
  diagnosticRequestSecrets,
  diagnosticSecrets,
  diagnosticText,
  diagnosticUrl,
  recordDiagnosticSecrets,
  sharedFailurePrivacy,
} from '#src/utils/diagnostics';

// A URL in a log line or an error keeps its scheme, host, port and path, and loses
// its user info, query and fragment, in every spelling Node's URL parser (which Axios uses)
// accepts. What the parser rejects is replaced whole.
const urls: [string, string][] = [
  ['http://localhost:7766', 'http://localhost:7766/'],
  ['https://api.example.com/v2/facts?page=2#top', 'https://api.example.com/v2/facts'],
  ['http://user:password@pdp.example.com:7766/path?sig=secret', 'http://pdp.example.com:7766/path'],
  // The parser lowercases the scheme and host.
  ['HTTP://User:Password@Host:7766', 'http://host:7766/'],
  ['http://user:password@[::1]:7766/x', 'http://[::1]:7766/x'],
  ['http://user:p@ss@host:7766', 'http://host:7766/'],
  // An '@' after the host belongs to the path or query, not to user info.
  ['http://host:7766/users/a@example.com', 'http://host:7766/users/a@example.com'],
  ['http://host:7766/path?email=a@example.com', 'http://host:7766/path'],
  ['http://host:7766?a=b@c', 'http://host:7766/'],
  ['http://pdp?sig=a@b/c', 'http://pdp/'],
  ['http://host#x@y', 'http://host/'],
  // Spellings the parser cleans up before it reads them: surrounding whitespace, one slash
  // after the scheme, a tab or newline inside the text, '\' read as '/'.
  [' http://user:pass@pdp:7766\n', 'http://pdp:7766/'],
  ['http:/user:pass@pdp:7766', 'http://pdp:7766/'],
  ['ht\ttp://user:pass@pdp:7766', 'http://pdp:7766/'],
  ['http://pdp:7766/a\nb', 'http://pdp:7766/ab'],
  [String.raw`http:\\user:pass@pdp:7766\path`, 'http://pdp:7766/path'],
  // A '#', '?' or '/' in the password leaves a host the parser rejects.
  ['http://user:pa#ss@host:7766', '[REDACTED]'],
  ['http://user:pa?ss@host:7766/path', '[REDACTED]'],
  ['http://user:pa/ss@host:7766', '[REDACTED]'],
  // Not an http(s) URL.
  ['localhost:7766', '[REDACTED]'],
  ['user:password@localhost:7766', '[REDACTED]'],
  ['user:p@ss@localhost:7766/path?x=y', '[REDACTED]'],
  ['htp:/x/user:pass@pdp:7766/path', '[REDACTED]'],
  ['localhost:7766/a/user:pass@pdp', '[REDACTED]'],
  // A request path stays relative, an '@' in it kept.
  ['/users/a@example.com/x?sig=secret', '/users/a@example.com/x'],
  ['allowed/all-tenants', 'allowed/all-tenants'],
  ['', ''],
];

test.each(urls)('diagnosticUrl(%j) is %j', (url, expected) => {
  expect(diagnosticUrl(url)).toBe(expected);
});

// A credential (Basic auth, URL user information, or a request or caller default header
// other than the allowlisted protocol and SDK headers) is removed wherever it occurs, at any
// length. Any other request value of 8 or more characters is removed the same way; a shorter one
// only where it stands as a whole token, so `admin` leaves `administrator` readable.
test('a short request value is removed only where it stands as a whole token', () => {
  const privacy = diagnosticSecrets({ page: 1, grade: 'A', name: 'node', key: 'a-long-user-key' });
  expect(privacy).toEqual({
    values: ['a-long-user-key'],
    tokens: ['1', 'A', 'node'],
    complete: true,
  });
  expect(diagnosticText('Page 1 out of range for node, grade A', privacy)).toBe(
    'Page [REDACTED] out of range for [REDACTED], grade [REDACTED]',
  );
  expect(diagnosticText('Page 10 of nodes, grade AB', privacy)).toBe('Page 10 of nodes, grade AB');
  expect(diagnosticText('unknown user a-long-user-key', privacy)).toBe('unknown user [REDACTED]');
});

test('a request value spelled like part of the marker never changes the marker', () => {
  const privacy = diagnosticSecrets({ word: 'RED', tail: 'ACTED]', whole: 'REDACTED' });
  expect(diagnosticText('[REDACTED] RED ACTED] REDACTED', privacy)).toBe(
    '[REDACTED] [REDACTED] [REDACTED] [REDACTED]',
  );
});

// The body also holds the header's value: a value known both as a credential and as a short
// request value is still removed inside longer words. A credential is removed as it was sent,
// even when it reads as a JSON number (20 digits lose precision as one); a JSON header value is
// also removed by the values it holds.
test('credentials are removed wherever they occur, at any length', () => {
  const privacy = diagnosticRequestSecrets({
    config: {
      auth: { username: 'svc', password: 'hunter2' },
      headers: new AxiosHeaders({
        'Content-Type': 'application/json',
        'X-Api-Key': 'k3y-77',
        'X-Account-Key': '98765432109876543210',
        'X-Context': '{"tenant":"t9"}',
        Authorization: 'Basic c3Zj',
      }),
      url: 'https://usr:pw12@example.test/users',
      baseURL: 'https://:1.50@example.test/',
      data: JSON.stringify({ key: 'alice', note: 'k3y-77' }),
    },
  });
  expect(
    diagnosticText(
      'svc/hunter2 usr:pw12 usrs pw12x k3y-77 k3y-77v2 c3Zj svcs alice alices application/json ' +
        'unknown api key 98765432109876543210 for t9, pin 1.50',
      privacy,
    ),
  ).toBe(
    '[REDACTED]/[REDACTED] [REDACTED]:[REDACTED] [REDACTED]s [REDACTED]x [REDACTED] ' +
      '[REDACTED]v2 [REDACTED] [REDACTED]s [REDACTED] alices application/json ' +
      'unknown api key [REDACTED] for [REDACTED], pin [REDACTED]',
  );
});

test.each([
  ['an object', { team: 'east', account: 'account-0001' }],
  ['URLSearchParams', new URLSearchParams({ team: 'east', account: 'account-0001' })],
])('request params given as %s are removed as request values', (_form, params) => {
  const privacy = diagnosticRequestSecrets({ config: { headers: new AxiosHeaders(), params } });
  expect(diagnosticText('team east, eastern, account-0001x', privacy)).toBe(
    'team [REDACTED], eastern, [REDACTED]x',
  );
});

// Axios sends proxy auth as a Basic Proxy-Authorization header: a credential like Basic auth.
test('proxy credentials are removed wherever they occur, at any length', () => {
  const privacy = diagnosticRequestSecrets({
    config: {
      headers: new AxiosHeaders(),
      proxy: { host: 'proxy.example', port: 3128, auth: { username: 'pxu', password: 'pw9' } },
    },
  });
  expect(diagnosticText('proxy pxu:pw9 refused pxus pw9x', privacy)).toBe(
    'proxy [REDACTED]:[REDACTED] refused [REDACTED]s [REDACTED]x',
  );
  const unproxied = diagnosticRequestSecrets({
    config: { headers: new AxiosHeaders(), proxy: false },
  });
  expect(diagnosticText('proxy pxu:pw9', unproxied)).toBe('proxy pxu:pw9');
});

// A response's own fields, such as a FastAPI `loc` or `ctx`, and its headers are the server's
// data: only a value of 8 or more characters there is taken as one the description may echo.
test('a value a response holds outside its description is removed only at 8+ characters', () => {
  const error = new AxiosError('rejected', 'ERR_BAD_RESPONSE', { headers: new AxiosHeaders() });
  error.response = {
    status: 503,
    statusText: '',
    config: error.config!,
    headers: new AxiosHeaders({ server: 'uvicorn', vary: 'Origin', 'x-trace-id': 'trace-0001' }),
    data: { detail: 'uvicorn refused the Origin for trace-0001 at level 1', ctx: { level: 1 } },
  };
  expect(diagnosticAxiosError(error).message).toBe(
    'uvicorn refused the Origin for [REDACTED] at level 1',
  );
});

function systemError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ECONNREFUSED', syscall: 'connect' });
}

// Axios keeps Node's failed system call as the cause, and its message, naming addresses, ports
// and system calls, as the description; a dual-stack host, such as `localhost`, fails with an
// AggregateError of them. The base URL is configuration. Short request values stay in both. A
// caller's own AxiosError (an adapter, an interceptor or a mock) may echo request data instead.
test.each([
  [
    'a failed system call',
    systemError('connect ECONNREFUSED 127.0.0.1:7766 (private-host-name)'),
    'connect ECONNREFUSED 127.0.0.1:7766 ([REDACTED])',
  ],
  [
    'failed dual-stack system calls',
    // oxlint-disable-next-line unicorn/error-message -- Node's has none; Axios joins its errors'.
    new AggregateError([
      systemError('connect ECONNREFUSED ::1:7766'),
      systemError('connect ECONNREFUSED 127.0.0.1:7766 (private-host-name)'),
    ]),
    'connect ECONNREFUSED ::1:7766; connect ECONNREFUSED 127.0.0.1:7766 ([REDACTED])',
  ],
  [
    "a caller's error",
    new Error('connect ECONNREFUSED 127.0.0.1:7766 (private-host-name)'),
    'connect ECONNREFUSED 127.[REDACTED].[REDACTED].[REDACTED]:7766 ([REDACTED])',
  ],
])('an Axios error without a response wrapping %s', (_, cause, message) => {
  const error = AxiosError.from(cause, 'ECONNREFUSED', {
    headers: new AxiosHeaders(),
    baseURL: 'http://127.0.0.1:7766/',
    url: 'allowed',
    data: JSON.stringify({ level: 1, beta: 0, action: 'read', host: 'private-host-name' }),
  });
  const snapshot = diagnosticAxiosError(error);
  expect(snapshot.message).toBe(message);
  expect(snapshot.config?.baseURL).toBe('http://127.0.0.1:7766/');
});

test('a value re-formed next to the marker by its own removal redacts the whole text', () => {
  expect(diagnosticText('abcdefgabcdefg[', ['abcdefg['])).toBe('[REDACTED]');
  expect(diagnosticText('abcdefgabcdefg[ 100%', ['abcdefg['])).toBe('[REDACTED]');
});

test('a marker an earlier pass left is kept when the text holds a percent sign', () => {
  expect(diagnosticText('busy 100% with [REDACTED]', ['[REDACTED]', 'E'])).toBe(
    'busy 100% with [REDACTED]',
  );
  expect(diagnosticText('busy 100% with %45 [REDACTED]', ['E'])).toBe('[REDACTED]');
});

const distinct = (count: number) =>
  Array.from({ length: count }, (_, index) => `private-value-${index}`);

test('privacy counts distinct values, so a large request with repeats stays complete', () => {
  // 751 nodes: more than a 512-node walk could inspect.
  const body = Array.from({ length: 150 }, (_, index) => ({
    key: `private-value-${index}`,
    tenant: 'shared-tenant-key',
    role: 'admin',
    page: index % 3,
  }));
  const privacy = diagnosticSecrets(body);
  expect(privacy.complete).toBe(true);
  expect(privacy.values).toHaveLength(151);
  expect(privacy.values.slice(0, 3)).toEqual([
    'private-value-0',
    'shared-tenant-key',
    'private-value-1',
  ]);
  expect(privacy.tokens).toEqual(['admin', '0', '1', '2']);
  expect(diagnosticSecrets(distinct(512)).complete).toBe(true);
  expect(diagnosticSecrets(distinct(513)).complete).toBe(false);
  // A serialized body longer than the character budget counts only the values it holds.
  const data = JSON.stringify(
    Array.from({ length: 2000 }, (_, index) => ({ tenant: 'shared-tenant-key', page: index % 3 })),
  );
  expect(data.length).toBeGreaterThan(65_536);
  expect(diagnosticRequestSecrets({ config: { headers: new AxiosHeaders(), data } }).complete).toBe(
    true,
  );
});

for (const headers of [undefined, null]) {
  test(`an Axios error whose response has ${headers} headers keeps a sanitized response`, () => {
    const error = new AxiosError('rejected', 'ERR_BAD_RESPONSE', { headers: new AxiosHeaders() });
    error.response = {
      status: 503,
      statusText: '',
      headers,
      data: { detail: 'no route for known-secret-value', attributes: { note: 'private' } },
    } as unknown as NonNullable<AxiosError['response']>;
    const snapshot = diagnosticAxiosError(error, ['known-secret-value']);
    expect(snapshot.response?.status).toBe(503);
    expect(snapshot.response?.headers).toBeInstanceOf(AxiosHeaders);
    expect(Object.keys(snapshot.response?.headers ?? { missing: true })).toEqual([]);
    expect(snapshot.response?.data).toEqual({ detail: 'no route for [REDACTED]' });
  });
}

const CANARY = 'RESPONSE_ONLY_PRIVATE_CANARY';

/** A failed request whose HTTP 422 response holds `data`; the transport code defaults to CANARY. */
function rejected(data: unknown, code = CANARY): AxiosError<unknown> {
  const config = { headers: new AxiosHeaders(), url: 'https://control.example/v2/resource' };
  return new AxiosError(`Denied ${CANARY}`, code, config, undefined, {
    data,
    status: 422,
    statusText: '',
    headers: new AxiosHeaders(),
    config,
  });
}

/** Every way a caller or logger can render a snapshot. */
function projections(snapshot: AxiosError<unknown>): string[] {
  return [
    String(snapshot),
    JSON.stringify(snapshot),
    inspect(snapshot, { showHidden: true, depth: Infinity }),
  ];
}

// A response the bounded walk cannot read completely may echo anything, so its description and
// transport code are withheld; the HTTP status remains.
test.each(['accessor', 'field limit', 'array limit', 'array key limit', 'depth limit'] as const)(
  'a response past the %s withholds its description and code without running getters',
  (boundary) => {
    let getterCalls = 0;
    const data: Record<string, unknown> = { detail: 'Request denied' };
    if (boundary === 'accessor') {
      Object.defineProperty(data, 'secret', {
        enumerable: true,
        get() {
          getterCalls++;
          return CANARY;
        },
      });
    }
    if (boundary === 'field limit') {
      for (let index = 0; index < 65; index++) data[`private${index}`] = CANARY;
    }
    if (boundary === 'array limit') {
      data['errors'] = Array.from({ length: 9 }, () => ({ secret: CANARY }));
    }
    if (boundary === 'array key limit') {
      // One item, but nine keys: a caller transform added eight more to the array.
      const keys = Array.from({ length: 8 }, (_, index) => [`private${index}`, CANARY]);
      data['errors'] = Object.assign([{ msg: 'Invalid input' }], Object.fromEntries(keys));
    }
    if (boundary === 'depth limit') data['errors'] = [{ errors: [{ secret: CANARY }] }];
    const snapshot = diagnosticAxiosError(rejected(data));
    expect(snapshot.status).toBe(422);
    expect(snapshot.code).toBeUndefined();
    expect(snapshot.message).toBe('Permit API request failed with HTTP 422.');
    expect(getterCalls).toBe(0);
    for (const value of projections(snapshot)) expect(value).not.toContain(CANARY);
  },
);

test.each(['numeric accessor', 'sparse index', 'custom slice'] as const)(
  'a response array with a %s is read without running its accessors',
  (boundary) => {
    let getterCalls = 0;
    const errors: unknown[] = [{ msg: 'Invalid input', input: { secret: CANARY } }];
    if (boundary === 'numeric accessor') {
      Object.defineProperty(errors, '0', {
        enumerable: true,
        get() {
          getterCalls++;
          return { msg: `Rejected ${CANARY}`, secret: CANARY };
        },
      });
    }
    if (boundary === 'sparse index') delete errors[0];
    if (boundary === 'custom slice') {
      Object.defineProperty(errors, 'slice', {
        get() {
          getterCalls++;
          throw new Error('Diagnostic traversal invoked an accessor');
        },
      });
    }
    const data = { detail: 'Request denied', errors };
    const raw = rejected(data);
    const snapshot = diagnosticAxiosError(raw);
    expect(getterCalls).toBe(0);
    expect(snapshot.status).toBe(422);
    expect(snapshot.code).toBeUndefined();
    expect(raw.code).toBe(CANARY);
    expect(raw.response?.data).toBe(data);
    for (const value of projections(snapshot)) expect(value).not.toContain(CANARY);
  },
);

// Only index keys belong to a JSON array; any other enumerable key fails the walk closed.
test.each(['secret', '00', '4294967295', 'accessor'] as const)(
  'a response array with the non-index property %s withholds metadata, leaving it unchanged',
  (property) => {
    const name = property === 'accessor' ? 'secret' : property;
    const errors = [{ msg: 'Invalid input' }];
    let getterCalls = 0;
    if (property === 'accessor') {
      Object.defineProperty(errors, name, {
        enumerable: true,
        get() {
          getterCalls++;
          return CANARY;
        },
      });
    } else Object.defineProperty(errors, name, { value: CANARY, enumerable: true });
    const descriptor = Object.getOwnPropertyDescriptor(errors, name);
    const data = { detail: 'Request denied', errors };
    const raw = rejected(data);
    const snapshot = diagnosticAxiosError(raw);
    expect(snapshot.code).toBeUndefined();
    expect(snapshot.status).toBe(422);
    expect(snapshot.message).toBe('Permit API request failed with HTTP 422.');
    expect(getterCalls).toBe(0);
    expect(raw.code).toBe(CANARY);
    expect(raw.response?.data).toBe(data);
    expect(data.errors).toBe(errors);
    expect(Object.getOwnPropertyDescriptor(errors, name)).toEqual(descriptor);
    for (const value of projections(snapshot)) expect(value).not.toContain(CANARY);
  },
);

// A request's privacy is remembered: once its response could not be read completely, a later
// snapshot of the same request stays strict even after the body becomes readable.
test('repeated snapshots stay bounded and keep an earlier incomplete privacy result', () => {
  let getterCalls = 0;
  const raw = rejected({ detail: 'Request denied', secret: CANARY }, 'CUSTOM_FAILURE');
  for (let index = 0; index < 128; index++) {
    const snapshot = diagnosticAxiosError(raw);
    expect(snapshot.code).toBe('CUSTOM_FAILURE');
    expect(snapshot.config?.url).toBe(raw.config?.url);
    expect(snapshot.status).toBe(422);
  }
  const response = raw.response!;
  response.data = Object.defineProperty({ detail: 'Request denied' }, 'secret', {
    enumerable: true,
    get() {
      getterCalls++;
      return CANARY;
    },
  });
  expect(diagnosticAxiosError(raw).code).toBeUndefined();
  response.data = { detail: 'Small safe response' };
  const later = diagnosticAxiosError(raw);
  expect(later.code).toBeUndefined();
  expect(later.status).toBe(422);
  expect(later.config?.url).toBe('[REDACTED]');
  expect(raw.code).toBe('CUSTOM_FAILURE');
  expect(response.data).toEqual({ detail: 'Small safe response' });
  expect(getterCalls).toBe(0);
});

const PRIVACY_REGISTRY = Symbol.for('permitio.diagnostics.failurePrivacy.v1');

// Every loaded SDK copy, such as its CommonJS and ES module entry points, keeps request privacy
// in one registry on the global object, so a failure one copy recorded is redacted by the others.
test('a loaded SDK copy reuses the request privacy registry on the global object', () => {
  const failure = new Error('lookup failed');
  recordDiagnosticSecrets(failure, ['registry-shared-secret']);
  expect(sharedFailurePrivacy(globalThis).get(failure)?.values).toEqual(['registry-shared-secret']);
  const host = {};
  const registry = sharedFailurePrivacy(host);
  expect(sharedFailurePrivacy(host)).toBe(registry);
  expect(Object.getOwnPropertyDescriptor(host, PRIVACY_REGISTRY)).toEqual({
    value: registry,
    enumerable: false,
    writable: false,
    configurable: false,
  });
});

const lockedRegistry = { enumerable: false, writable: false, configurable: false };

test.each([
  [
    'an accessor',
    {
      enumerable: false,
      configurable: false,
      get() {
        throw new Error('The registry getter ran.');
      },
    },
  ],
  ['a value other than a WeakMap', { ...lockedRegistry, value: new Map() }],
  ['an enumerable WeakMap', { ...lockedRegistry, value: new WeakMap(), enumerable: true }],
  ['a writable WeakMap', { ...lockedRegistry, value: new WeakMap(), writable: true }],
  ['a configurable WeakMap', { ...lockedRegistry, value: new WeakMap(), configurable: true }],
])('a privacy registry held as %s stops the SDK from loading', (_, descriptor) => {
  const host = Object.defineProperty({}, PRIVACY_REGISTRY, descriptor);
  expect(() => sharedFailurePrivacy(host)).toThrow(
    new TypeError(
      'Permit diagnostic privacy state is incompatible; load compatible SDK entry points.',
    ),
  );
});

// An empty entry in a list of credentials removes nothing; the other entries are still removed.
test.each([
  [
    'a description',
    () => diagnosticText('login hunter2 refused for alice', ['', 'hunter2']),
    'login [REDACTED] refused for alice',
  ],
  [
    'a URL',
    () => diagnosticUrl('http://pdp.example:7766/v2/', ['']),
    'http://pdp.example:7766/v2/',
  ],
])('an empty credential leaves %s readable', (_, sanitize, expected) => {
  expect(sanitize()).toBe(expected);
});

test.each([
  [1024, 'a'.repeat(1024)],
  [1025, `${'a'.repeat(1024)} [truncated]`],
])('a description of %i characters keeps at most 1024 of them', (length, expected) => {
  expect(diagnosticText('a'.repeat(length))).toBe(expected);
});

// A value is collected as it is spelled before it is read as JSON. One past the 65,536-character
// budget leaves privacy incomplete, and none of the values its JSON holds is collected.
test('a JSON request value past the character budget withholds the description', () => {
  const value = JSON.stringify({ note: 'n'.repeat(65_536), key: 'json-held-secret' });
  const privacy = diagnosticSecrets(value);
  expect(privacy).toEqual({ values: [], tokens: [], complete: false });
  expect(diagnosticText('denied for json-held-secret', privacy)).toBe('[REDACTED]');
});

// A value behind a getter could be anything when the getter runs, so privacy collection fails
// closed instead of running it, and the whole description is withheld.
test.each([
  ['request data', (value: object) => diagnosticSecrets({ user: value })],
  ['a request header', (value: object) => diagnosticCredentialSecrets({ headers: value })],
  [
    'a header group',
    (value: object) => diagnosticCredentialSecrets({ headers: { common: value } }),
  ],
])('a getter in %s withholds the description without running it', (_, collect) => {
  let getterCalls = 0;
  const value = Object.defineProperty({ 'X-Tenant': 'visible-tenant' }, 'X-Api-Key', {
    enumerable: true,
    get() {
      getterCalls++;
      return 'getter-secret-value';
    },
  });
  const privacy = collect(value);
  expect(privacy.complete).toBe(false);
  expect(getterCalls).toBe(0);
  expect(diagnosticText('tenant visible-tenant denied', privacy)).toBe('[REDACTED]');
});

// A serialized body is read by the values it holds only up to 1 MiB. A longer one is collected as
// its text, which is past the character budget, so its privacy fails closed.
test.each([
  [1_048_576, 'unknown tenant [REDACTED]'],
  [1_048_577, '[REDACTED]'],
])('a serialized request body of %i characters gives the description %j', (length, expected) => {
  const data = JSON.stringify({ tenant: 'shared-tenant-key' }).padEnd(length, ' ');
  const privacy = diagnosticRequestSecrets({ config: { headers: new AxiosHeaders(), data } });
  expect(diagnosticText('unknown tenant shared-tenant-key', privacy)).toBe(expected);
});

// A response keeps at most 2,048 characters of description; a field past that is withheld.
test('a response description past the character budget is withheld field by field', () => {
  const data = { message: 'm'.repeat(1100), detail: 'd'.repeat(1100), msg: 'Invalid input' };
  expect(diagnosticAxiosError(rejected(data)).response?.data).toEqual({
    message: `${'m'.repeat(1024)} [truncated]`,
    detail: 'd'.repeat(1012),
    msg: '[REDACTED]',
  });
});

// A PDP error has no error details, so its snapshot is made without them.
test('only the snapshot of a REST failure has error details', () => {
  const data = { id: 'error-id-0001', error_code: 'NOT_FOUND', message: 'No such user' };
  const issue = { loc: ['body', 'key'], msg: 'Field required', type: 'missing' };
  for (const [body, details] of [
    [data, { errorCode: 'NOT_FOUND', errorId: 'error-id-0001' }],
    [{ detail: [issue] }, { validationErrors: [issue] }],
  ]) {
    const pdpSnapshot = diagnosticAxiosError(rejected(body));
    const apiSnapshot = diagnosticApiError(rejected(body));
    expect(diagnosticErrorDetails(pdpSnapshot)).toEqual({});
    expect(diagnosticErrorDetails(apiSnapshot)).toEqual(details);
  }
});

/** Runs `action` while V8 captures no stack trace, as it does when the limit is not a number. */
function withoutStackTraces<T>(action: () => T): T {
  const limit = Error.stackTraceLimit;
  Reflect.set(Error, 'stackTraceLimit', undefined);
  try {
    return action();
  } finally {
    Error.stackTraceLimit = limit;
  }
}

test.each([
  [
    'a detached cause',
    (error: AxiosError<unknown>) => diagnosticCause(error, ['stackless-secret']),
  ],
  [
    'an Axios snapshot',
    (error: AxiosError<unknown>) => diagnosticAxiosError(error, ['stackless-secret']),
  ],
])('%s made where no stack is captured keeps a sanitized description', (_, detach) => {
  const raw = rejected({ detail: 'Denied stackless-secret' }, 'ECONNRESET');
  const copy = withoutStackTraces(() => detach(raw));
  expect(copy.stack).toBeUndefined();
  expect(copy.message).toBe('Denied [REDACTED]');
  expect(copy).toMatchObject({ status: 422, code: 'ECONNRESET' });
});

// A request URL the parser rejects, or whose user information is not valid percent-encoding, is
// removed whole, as a credential, wherever a description holds it.
test.each(['//svc:pa#ss@pdp.example:7766/x', 'http://svc%ZZ:pw@pdp.example:7766/x'])(
  'the unreadable request URL %s is removed whole from a description',
  (url) => {
    const privacy = diagnosticRequestSecrets({ config: { headers: new AxiosHeaders(), url } });
    expect(diagnosticText(`fetch ${url} failed`, privacy)).toBe('fetch [REDACTED] failed');
  },
);

test.each([
  ['user', 'http://svc%ZZ:hunter2hunter2@pdp.example:7766/x?q=query-secret#fragment-secret'],
  ['password', 'http://hunter2hunter2:pw%ZZ@pdp.example:7766/x?q=query-secret#fragment-secret'],
])('a malformed %s escape still removes every other private part of the URL', (_, url) => {
  const privacy = diagnosticRequestSecrets({ config: { headers: new AxiosHeaders(), url } });
  expect(diagnosticText('denied hunter2hunter2 query-secret fragment-secret', privacy)).toBe(
    'denied [REDACTED] [REDACTED] [REDACTED]',
  );
});

// A query spells a space as `+`. URLSearchParams escapes apostrophes and brackets; Axios, which
// writes a caller's own parameters, does not. A server that repeats the query must not show the
// value in either spelling, or with its escapes in lower case.
const owner = 'Jon Smith "Zoë" (Owner)!';
const formQuery = (params: Record<string, string>) => `/v2/x?${new URLSearchParams(params)}`;
const axiosQuery = (params: Record<string, string>) => axios.getUri({ url: '/v2/x', params });
const lowerCaseQuery = (params: Record<string, string>) =>
  formQuery(params).replaceAll(/%[\dA-F]{2}/gu, (escape) => escape.toLowerCase());
test.each([
  ['search', 'request', owner, formQuery, 'GET /v2/x?search=[REDACTED]'],
  ['attr_owner', 'request', owner, formQuery, 'GET /v2/x?attr_owner=[REDACTED]'],
  ['sig', 'credential', "Jon O'Brien (Owner)", axiosQuery, 'GET /v2/x?sig=[REDACTED]'],
  ['search', 'request', owner, lowerCaseQuery, '[REDACTED]'],
] as const)(
  'a query value named %s (%s: %s) is removed as the query writes it',
  (key, kind, value, write, shown) => {
    const params = { [key]: value };
    expect(diagnosticText(`GET ${write(params)}`, diagnosticSecrets(params, kind))).toBe(shown);
  },
);
