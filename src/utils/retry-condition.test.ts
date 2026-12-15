import { createServer } from 'node:http';
import { inspect } from 'node:util';

import {
  AxiosError,
  create as createAxios,
  type InternalAxiosRequestConfig,
  isAxiosError,
} from 'axios';
import pino from 'pino';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';

import {
  ApiContext,
  type IPermitOptions,
  type IRetryConditionError,
  Permit,
  PermitApiError,
  PermitConnectionError,
  PermitContextError,
  PermitPDPStatusError,
  type RetryConditionFn,
} from '#src/index';
import { LoggerFactory } from '#src/logger';
import { rejectionOf } from '#src/tests/helpers/rejection';
import { createOwnedTransport } from '#src/utils/http-transport';
import { resolveRetryConfig } from '#src/utils/retry';

const TOKEN = 'permit_key_retry_condition_canary';
const REQUEST_BODY = 'request_body_retry_canary';
const RESPONSE_BODY = 'response_body_retry_canary';
const COOKIE = 'cookie_retry_canary';
const USER_KEY = 'user-key-retry-canary';
const CANARIES = [TOKEN, REQUEST_BODY, RESPONSE_BODY, COOKIE, USER_KEY];
const REJECTION = 'rejection_retry_canary';
const policy = { maxRetries: 1, retryDelay: 0, maxDelay: 0 };

afterEach(() => vi.restoreAllMocks());

/** Serves 503 with a body, a cookie and Retry-After, or drops the connection without a response. */
async function failingServer(failure: 'status' | 'network'): Promise<string> {
  const server = createServer((request, response) => {
    if (failure === 'network') {
      request.socket.destroy();
      return;
    }
    request.resume();
    response.writeHead(503, {
      'Content-Type': 'application/json',
      'Retry-After': '0',
      'Set-Cookie': COOKIE,
    });
    response.end(JSON.stringify({ detail: 'unavailable', record: RESPONSE_BODY }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

/** A Permit client whose debug log lines are collected and whose API key scope is already known. */
function client(options: IPermitOptions): { permit: Permit; lines: string[] } {
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (line: string) => lines.push(line) });
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  return { permit: new Permit({ token: TOKEN, apiContext, ...options }), lines };
}

const user = { key: USER_KEY, attributes: { note: REQUEST_BODY } };
const routes = {
  REST: {
    method: 'put',
    options: (url: string, retryCondition: RetryConditionFn): IPermitOptions => ({
      apiUrl: url,
      retry: { ...policy, retryCondition },
    }),
    call: (permit: Permit): Promise<unknown> => permit.api.users.sync(user),
  },
  PDP: {
    method: 'post',
    options: (url: string, retryCondition: RetryConditionFn): IPermitOptions => ({
      pdp: url,
      pdpRetry: { ...policy, retryCondition },
    }),
    call: (permit: Permit): Promise<unknown> => permit.check(user, 'read', 'document'),
  },
} as const;

/** Every form in which application code could print or walk into a value. */
function printed(value: unknown): string {
  return [
    JSON.stringify(value),
    String(value),
    inspect(value, { depth: Infinity, showHidden: true }),
  ].join('\n');
}

function expectNoCanaries(text: string): void {
  for (const canary of CANARIES) expect(text).not.toContain(canary);
}

/** Lists each own property path, symbols and non-enumerable ones included, of a plain object. */
function ownPaths(value: object, prefix = ''): string[] {
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
  return Reflect.ownKeys(value).flatMap((key) => {
    const path = `${prefix}${String(key)}`;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    assert(descriptor && 'value' in descriptor, `${path} must be a data property`);
    const child: unknown = descriptor.value;
    expect(typeof child).not.toBe('function');
    return typeof child === 'object' && child !== null ? ownPaths(child, `${path}.`) : [path];
  });
}

describe.each(['REST', 'PDP'] as const)('a %s retryCondition', (name) => {
  const route = routes[name];

  test('receives only the code, status, Retry-After and method of a status error', async () => {
    const received: IRetryConditionError[] = [];
    const url = await failingServer('status');
    const { permit } = client(
      route.options(url, (error) => {
        received.push(error);
        return true;
      }),
    );
    const failure = await rejectionOf(route.call(permit));
    expect(failure).toMatchObject(name === 'REST' ? { status: 503 } : { statusCode: 503 });
    expect(received).toHaveLength(1);
    const [error] = received;
    assert(error);
    expect(error).toStrictEqual({
      code: 'ERR_BAD_RESPONSE',
      response: { status: 503, headers: { 'retry-after': '0' } },
      config: { method: route.method },
    });
    expect(ownPaths(error)).toEqual([
      'code',
      'response.status',
      'response.headers.retry-after',
      'config.method',
    ]);
    expectNoCanaries(printed(error));
    expect(isAxiosError(error)).toBe(false);
  });

  test('receives only the code and method of a network error', async () => {
    const received: IRetryConditionError[] = [];
    const { permit } = client(
      route.options(await failingServer('network'), (error) => {
        received.push(error);
        return true;
      }),
    );
    expect(await rejectionOf(route.call(permit))).toMatchObject({ code: 'ECONNRESET' });
    expect(received).toHaveLength(1);
    const [error] = received;
    assert(error);
    expect(error).toStrictEqual({ code: 'ECONNRESET', config: { method: route.method } });
    expect(error.response).toBeUndefined();
    expect(ownPaths(error)).toEqual(['code', 'config.method']);
    expectNoCanaries(printed(error));
  });

  // What the application gets back when its own function fails, in the thrown error and the logs.
  test.each<[string, (error: IRetryConditionError) => unknown, string]>([
    ['returns a non-boolean', () => 'yes', 'expected a boolean'],
    ['returns undefined', vi.fn(), 'expected a boolean'],
    ['returns a Promise of a boolean', () => Promise.resolve(true), 'expected a boolean'],
    [
      'throws its own error',
      (error) => {
        throw new Error('custom policy failed', { cause: error });
      },
      'custom policy failed',
    ],
  ])('that %s fails without exposing the Axios error', async (_, condition, message) => {
    const retryCondition = condition as RetryConditionFn;
    const { permit, lines } = client(route.options(await failingServer('status'), retryCondition));
    const failure = await rejectionOf(route.call(permit));
    expect(failure).toBeInstanceOf(name === 'REST' ? PermitApiError : PermitConnectionError);
    expect(failure.message).toContain(message);
    expect(lines.length).toBeGreaterThan(0);
    expectNoCanaries([printed(failure), ...lines].join('\n'));
  });

  test.each<[string, (rejected: Promise<never>) => unknown]>([
    ['a Promise', (rejected) => rejected],
    // oxlint-disable-next-line unicorn/no-thenable -- Stands in for another Promise library.
    ['a thenable that is not a Promise', (rejected) => ({ then: rejected.then.bind(rejected) })],
  ])('that returns %s that rejects leaves no unhandled rejection', async (_, returned) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });
    const printedErrors = vi.spyOn(console, 'error');
    const retryCondition = (() =>
      returned(Promise.reject(new Error(REJECTION)))) as unknown as RetryConditionFn;
    const { permit, lines } = client(route.options(await failingServer('status'), retryCondition));
    const failure = await rejectionOf(route.call(permit));
    // Node reports an unhandled rejection once its microtasks are done, before any timer fires.
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(failure.message).toContain('expected a boolean');
    expect(unhandled).not.toHaveBeenCalled();
    expect(printedErrors).not.toHaveBeenCalled();
    expect([printed(failure), ...lines].join('\n')).not.toContain(REJECTION);
  });

  test('that rethrows what it received declines the retry', async () => {
    const { permit } = client(
      route.options(await failingServer('status'), (error) => {
        throw error;
      }),
    );
    const failure = await rejectionOf(route.call(permit));
    expect(failure).toBeInstanceOf(name === 'REST' ? PermitApiError : PermitPDPStatusError);
    expect(failure).toMatchObject(name === 'REST' ? { status: 503 } : { statusCode: 503 });
    expectNoCanaries(printed(failure));
  });
});

test('a non-boolean result during the API key scope lookup exposes no Axios error', async () => {
  const retryCondition = (() => 'yes') as unknown as RetryConditionFn;
  const { permit, lines } = client({
    ...routes.REST.options(await failingServer('status'), retryCondition),
    apiContext: new ApiContext(),
  });
  const failure = await rejectionOf(routes.REST.call(permit));
  expect(failure).toBeInstanceOf(PermitContextError);
  expect(failure.message).toContain('expected a boolean');
  expectNoCanaries([printed(failure), ...lines].join('\n'));
});

/** Runs one attempt whose adapter throws `fail(config)` and returns what the condition received. */
async function receivedFrom(
  fail: (config: InternalAxiosRequestConfig) => AxiosError,
): Promise<IRetryConditionError> {
  const received: IRetryConditionError[] = [];
  const transport = createOwnedTransport({
    caller: createAxios({
      adapter: (config) => Promise.reject(fail(config)),
    }),
    logger: pino({ level: 'silent' }),
    name: 'test',
    retry: resolveRetryConfig({
      ...policy,
      retryCondition: (error) => {
        received.push(error);
        return false;
      },
    }),
  });
  await rejectionOf(transport.get('/query'));
  const [error] = received;
  assert(error);
  return error;
}

test.each([
  ['Retry-After', '7', { 'retry-after': '7' }],
  ['RETRY-AFTER', 7, { 'retry-after': '7' }],
  [
    'retry-after',
    'Wed, 21 Oct 2015 07:28:00 GMT',
    { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' },
  ],
  ['retry-after', null, {}],
  ['X-Secret', COOKIE, {}],
])('an adapter response header %s: %j is passed as %j', async (header, value, headers) => {
  const error = await receivedFrom(
    (config) =>
      new AxiosError('limited', 'ERR_BAD_REQUEST', config, undefined, {
        status: 429,
        statusText: RESPONSE_BODY,
        headers: { [header]: value },
        config,
        data: RESPONSE_BODY,
      }),
  );
  expect(error.response).toStrictEqual({ status: 429, headers });
});

test('an adapter error without a code or config still gives the request method', async () => {
  expect(await receivedFrom(() => new AxiosError('failed'))).toStrictEqual({
    config: { method: 'get' },
  });
});

test('an upper-case method, as an interceptor can set, is passed in lower case', async () => {
  const error = await receivedFrom(
    (config) => new AxiosError('failed', 'ECONNRESET', { ...config, method: 'GET' }),
  );
  expect(error).toStrictEqual({ code: 'ECONNRESET', config: { method: 'get' } });
});

test('an OPA retryCondition receives the same fields', async () => {
  const received: IRetryConditionError[] = [];
  const { permit } = client({
    opaAxiosInstance: createAxios({
      adapter: (config) =>
        Promise.reject(new AxiosError('failed', 'ETIMEDOUT', config, { token: TOKEN })),
    }),
    pdpRetry: {
      ...policy,
      retryCondition: (error) => {
        received.push(error);
        return true;
      },
    },
  });
  await rejectionOf(permit.check(user, 'read', 'document', {}, { useOpa: true }));
  expect(received).toStrictEqual([{ code: 'ETIMEDOUT', config: { method: 'post' } }]);
  expectNoCanaries(printed(received));
});
