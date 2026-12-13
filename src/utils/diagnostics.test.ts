import { inspect } from 'node:util';

import { AxiosError, AxiosHeaders } from 'axios';
import { expect, test } from 'vitest';

import {
  diagnosticAxiosError,
  diagnosticRequestSecrets,
  diagnosticSecrets,
  diagnosticText,
  diagnosticUrl,
} from '#src/utils/diagnostics';

// PER-16493: a URL in a log line or an error keeps its scheme, host, port and path, and loses
// its user info, query and fragment, in every spelling Node's URL parser (which Axios uses)
// accepts. What the parser rejects is replaced whole.
const urls: Array<[string, string]> = [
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
  ['http:\\\\user:pass@pdp:7766\\path', 'http://pdp:7766/path'],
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

// PER-16565: a credential (Basic auth, URL user information, or a request or caller default header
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
  const distinct = (count: number) =>
    Array.from({ length: count }, (_, index) => `private-value-${index}`);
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
test.each(['accessor', 'field limit', 'array limit', 'depth limit'] as const)(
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
