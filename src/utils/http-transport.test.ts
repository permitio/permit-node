import axios, {
  AxiosError,
  AxiosHeaders,
  CanceledError,
  type InternalAxiosRequestConfig,
} from 'axios';
import pino from 'pino';
import { afterEach, expect, test, vi } from 'vitest';

import { Permit, PermitApiError } from '#src/index';
import { rejectionOf } from '#src/tests/helpers/rejection';
import { diagnosticCause, diagnosticErrorSecrets } from '#src/utils/diagnostics';
import { createOwnedTransport } from '#src/utils/http-transport';
import { type IRetryConfig, resolveRetryConfig } from '#src/utils/retry';

const logger = pino({ level: 'silent' });
const policy = { maxRetries: 1, retryDelay: 0, maxDelay: 0 };
const okBody = { ok: true };
const success = (config: InternalAxiosRequestConfig, data: unknown = okBody) => ({
  data,
  status: 200,
  statusText: 'OK',
  headers: {},
  config,
});
function failed(config: InternalAxiosRequestConfig, code = 'ERR_BAD_RESPONSE', status?: number) {
  return new AxiosError(
    'transport failed',
    code,
    config,
    { marker: 'request' },
    status === undefined ? undefined : { ...success(config), status },
  );
}
function owned(caller: ReturnType<typeof axios.create>, retry: IRetryConfig = policy) {
  return createOwnedTransport({ caller, logger, retry: resolveRetryConfig(retry), name: 'test' });
}
afterEach(() => vi.restoreAllMocks());

test('explicit suppressed headers override caller defaults, leaving the caller as is', async () => {
  const seen: InternalAxiosRequestConfig[] = [];
  const caller = axios.create({
    headers: { common: { 'X-Disabled': 'default', 'X-Empty': 'default' } },
    adapter: async (config) => {
      seen.push(config);
      return success(config);
    },
  });
  await owned(caller).get('/sdk', { headers: { 'X-Disabled': false, 'X-Empty': null } });
  await caller.get('/direct');
  expect(seen[0]?.headers.get('X-Disabled')).toBe(false);
  expect(seen[0]?.headers.get('X-Empty')).toBeNull();
  expect(seen[1]?.headers.get('X-Disabled')).toBe('default');
  expect(seen[1]?.headers.get('X-Empty')).toBe('default');
});

test('keeps live defaults, transforms and intentional interceptors once per attempt', async () => {
  const events: string[] = [];
  const caller = axios.create({
    timeout: 700,
    headers: { common: { 'X-Caller': 'original' } },
    transformRequest: [
      (data, headers) => {
        events.push('request-transform');
        expect(data).toEqual({ query: true });
        headers.set('X-Transform', 'yes');
        return JSON.stringify(data);
      },
    ],
    transformResponse: [
      (data) => {
        events.push('response-transform');
        return JSON.parse(data);
      },
    ],
  });
  caller.interceptors.request.use(
    (config) => {
      events.push('request-hook');
      return config;
    },
    undefined,
    { synchronous: true, runWhen: (config) => config.method === 'post' },
  );
  caller.interceptors.response.use((response) => {
    events.push('response-hook');
    return response;
  });
  const attempts: InternalAxiosRequestConfig[] = [];
  caller.defaults.adapter = async (config) => {
    events.push('adapter');
    attempts.push(config);
    expect(config.data).toBe('{"query":true}');
    if (attempts.length === 1) {
      const error = failed(config, 'ERR_BAD_RESPONSE', 503);
      if (error.response) error.response.data = '{"error":true}';
      throw error;
    }
    return success(config, '{"ok":true}');
  };
  const client = owned(caller, { ...policy, retryMethods: ['POST'] });
  caller.defaults.timeout = 900;
  caller.defaults.headers.common['X-Caller'] = 'live';
  const response = await client.post(
    '/query',
    { query: true },
    {
      baseURL: 'https://sdk.invalid',
      headers: { Authorization: 'Bearer sdk', 'Content-Type': 'application/json' },
    },
  );
  expect(response.data).toEqual({ ok: true });
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.timeout).toBe(900);
  expect(attempts[1]?.timeout).toBeGreaterThan(0);
  expect(attempts[1]?.timeout).toBeLessThanOrEqual(900);
  for (const attempt of attempts) {
    expect(attempt.headers.get('X-Caller')).toBe('live');
    expect(attempt.headers.get('X-Transform')).toBe('yes');
    expect(attempt.headers.get('Authorization')).toBe('Bearer sdk');
    expect(attempt.baseURL).toBe('https://sdk.invalid');
  }
  expect(events).toEqual([
    'request-hook',
    'request-transform',
    'adapter',
    'response-transform',
    'request-hook',
    'request-transform',
    'adapter',
    'response-transform',
    'response-hook',
  ]);
  expect(caller.interceptors.request.handlers).toHaveLength(1);
  expect(caller.interceptors.response.handlers).toHaveLength(1);
  expect(caller.defaults.timeout).toBe(900);
});

test('keeps the original Axios error, status, response, request and config', async () => {
  const caller = axios.create();
  let error: AxiosError | undefined;
  caller.defaults.adapter = async (config) => {
    error = failed(config, 'ERR_BAD_RESPONSE', 400);
    throw error;
  };
  const promise = owned(caller).get('/failure');
  await expect(promise).rejects.toMatchObject({
    code: 'ERR_BAD_RESPONSE',
    response: { status: 400 },
    request: { marker: 'request' },
  });
  await expect(promise).rejects.toBe(error);
});

for (const code of [
  'ERR_CANCELED',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_INVALID_URL',
  'ERR_NOT_SUPPORT',
  'ERR_DEPRECATED',
  'ERR_FR_TOO_MANY_REDIRECTS',
]) {
  test(`does not call a permissive retry predicate for ${code}`, async () => {
    const predicate = vi.fn(() => true);
    const caller = axios.create();
    const request = vi.spyOn(caller, 'request');
    caller.defaults.adapter = async (config) => {
      throw failed(config, code);
    };
    const client = createOwnedTransport({
      caller,
      logger,
      name: 'test',
      retry: resolveRetryConfig({ ...policy, retryCondition: predicate }),
    });
    await expect(client.get('/error')).rejects.toMatchObject({ code });
    expect(request).toHaveBeenCalledTimes(1);
    expect(predicate).not.toHaveBeenCalled();
  });
}

for (const code of [undefined, 'UNKNOWN', 'ENOTFOUND']) {
  test(`does not retry an unclassified response-less error ${code}`, async () => {
    const caller = axios.create();
    const request = vi.spyOn(caller, 'request');
    caller.defaults.adapter = async (config) => {
      throw new AxiosError('unknown', code, config);
    };
    await expect(owned(caller).get('/error')).rejects.toThrow('unknown');
    expect(request).toHaveBeenCalledTimes(1);
  });
}

test('does not retry a transport CanceledError without a signal', async () => {
  const caller = axios.create();
  const predicate = vi.fn(() => true);
  const request = vi.spyOn(caller, 'request');
  caller.defaults.adapter = async (config) => {
    throw new CanceledError('stop', config);
  };
  const client = createOwnedTransport({
    caller,
    logger,
    name: 'test',
    retry: resolveRetryConfig({ ...policy, retryCondition: predicate }),
  });
  await expect(client.get('/error')).rejects.toThrow('stop');
  expect(request).toHaveBeenCalledTimes(1);
  expect(predicate).not.toHaveBeenCalled();
});

test('a pre-aborted caller signal prevents even the first caller pipeline', async () => {
  const caller = axios.create({ signal: AbortSignal.abort() });
  const request = vi.spyOn(caller, 'request');
  await expect(owned(caller).get('/error')).rejects.toMatchObject({ code: 'ERR_CANCELED' });
  expect(request).not.toHaveBeenCalled();
});

for (const cancellation of ['signal', 'token']) {
  test(`cancelling ${cancellation} in backoff frees subscriptions and stops retry`, async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const token = axios.CancelToken.source();
      const caller = axios.create(
        cancellation === 'signal' ? { signal: controller.signal } : { cancelToken: token.token },
      );
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const unsubscribe = vi.spyOn(token.token, 'unsubscribe');
      const request = vi.spyOn(caller, 'request');
      caller.defaults.adapter = async (config) => {
        throw failed(config, 'ERR_NETWORK');
      };
      const client = owned(caller, { ...policy, retryDelay: 5000, maxDelay: 5000 });
      const promise = client.get('/error');
      const rejected = expect(promise).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      if (cancellation === 'signal') controller.abort();
      else token.cancel('stop');
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
      expect(request).toHaveBeenCalledTimes(1);
      if (cancellation === 'signal') expect(remove).toHaveBeenCalled();
      else expect(unsubscribe).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
}

for (const timeout of [undefined, 0, 100, 2_147_483_647]) {
  test(`forwards ${timeout} timeout without a facade default override`, async () => {
    const caller = axios.create({ timeout: 900 });
    const seen: (number | undefined)[] = [];
    caller.defaults.adapter = async (config) => {
      seen.push(config.timeout);
      return success(config);
    };
    await owned(caller).get('/success', timeout === undefined ? {} : { timeout });
    expect(seen).toEqual([timeout ?? 900]);
  });
}

test('does not schedule a retry whose delay exhausts the total timeout budget', async () => {
  const caller = axios.create({ timeout: 30 });
  const request = vi.spyOn(caller, 'request');
  const timer = vi.spyOn(globalThis, 'setTimeout');
  caller.defaults.adapter = async (config) => {
    throw failed(config, 'ERR_NETWORK');
  };
  await expect(
    owned(caller, { ...policy, retryDelay: 50, maxDelay: 50 }).get('/error'),
  ).rejects.toMatchObject({ code: 'ERR_NETWORK' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(timer).not.toHaveBeenCalled();
});

test('does not retry a request that used up its timeout, whatever the condition', async () => {
  const caller = axios.create({ timeout: 10 });
  const request = vi.spyOn(caller, 'request');
  const retryCondition = vi.fn(() => true);
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  caller.defaults.adapter = async (config) => {
    now += 10;
    throw failed(config, 'ECONNABORTED');
  };
  await expect(owned(caller, { ...policy, retryCondition }).get('/slow')).rejects.toMatchObject({
    code: 'ECONNABORTED',
  });
  expect(retryCondition).toHaveReturnedWith(true);
  expect(request).toHaveBeenCalledTimes(1);
});

test('a retry budget under 1 ms ends the request instead of disabling the timeout', async () => {
  const caller = axios.create({ timeout: 10 });
  const request = vi.spyOn(caller, 'request');
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  caller.defaults.adapter = async (config) => {
    now = 9.6;
    throw failed(config, 'ERR_NETWORK');
  };
  await expect(owned(caller, { ...policy, maxRetries: 2 }).get('/slow')).rejects.toMatchObject({
    code: 'ERR_NETWORK',
  });
  expect(request).toHaveBeenCalledTimes(1);
});

test('rejects a nonboolean custom retry result instead of allowing a truthy value', async () => {
  const caller = axios.create();
  caller.defaults.adapter = async (config) => {
    throw failed(config, 'ERR_NETWORK');
  };
  const invalid = Reflect.apply(resolveRetryConfig, undefined, [
    { ...policy, retryCondition: () => 'true' },
  ]);
  const client = createOwnedTransport({ caller, logger, name: 'test', retry: invalid });
  const error = await rejectionOf(client.get('/error'));
  expect(error).toBeInstanceOf(TypeError);
  expect(error.message).toBe('Invalid retry.retryCondition result: expected a boolean.');
  expect(error).not.toHaveProperty('cause');
});

test('ignores malformed Retry-After values and keeps the original exhausted error', async () => {
  const caller = axios.create();
  let calls = 0;
  let last: AxiosError | undefined;
  caller.defaults.adapter = async (config) => {
    calls += 1;
    last = failed(config, 'ERR_BAD_RESPONSE', 429);
    if (last.response) {
      last.response.headers = new AxiosHeaders({ 'Retry-After': ['bad', 'header'] });
    }
    throw last;
  };
  const promise = owned(caller).get('/error');
  await expect(promise).rejects.toThrow('transport failed');
  await expect(promise).rejects.toBe(last);
  expect(calls).toBe(2);
});

for (const method of ['get', 'put', 'delete']) {
  test(`${method} exhausts exactly the configured retry count`, async () => {
    const caller = axios.create();
    const request = vi.spyOn(caller, 'request');
    caller.defaults.adapter = async (config) => {
      throw failed(config, 'ERR_BAD_RESPONSE', 503);
    };
    await expect(
      owned(caller, { ...policy, maxRetries: 2 }).request({ method, url: '/error' }),
    ).rejects.toThrow('transport failed');
    expect(request).toHaveBeenCalledTimes(3);
  });
}

test('uses the first backoff delay and honors Retry-After at the transport boundary', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  try {
    for (const retryAfter of [undefined, '2']) {
      const caller = axios.create();
      const request = vi.spyOn(caller, 'request');
      caller.defaults.adapter = async (config) => {
        const error = failed(config, 'ERR_BAD_RESPONSE', 429);
        if (error.response && retryAfter !== undefined) {
          error.response.headers['retry-after'] = retryAfter;
        }
        throw error;
      };
      const promise = owned(caller, {
        maxRetries: 1,
        retryDelay: 30,
        maxDelay: 5000,
        backoffMultiplier: 3,
      }).get('/error');
      const rejected = expect(promise).rejects.toThrow('transport failed');
      const delay = retryAfter === undefined ? 30 : 2000;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(request).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});

for (const status of [429, 503]) {
  test(`a ${status} Retry-After past maxDelay throws after one attempt`, async () => {
    vi.useFakeTimers();
    try {
      const caller = axios.create();
      const request = vi.spyOn(caller, 'request');
      let last: AxiosError | undefined;
      caller.defaults.adapter = async (config) => {
        last = failed(config, 'ERR_BAD_RESPONSE', status);
        if (last.response) last.response.headers = new AxiosHeaders({ 'Retry-After': '120' });
        throw last;
      };
      const promise = owned(caller, { maxRetries: 3, retryDelay: 0, maxDelay: 30_000 }).get('/rl');
      const rejected = expect(promise).rejects.toMatchObject({ status });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await rejected;
      await expect(promise).rejects.toBe(last);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
}

test('isolates SDK logging without intercepting the caller direct request', async () => {
  const caller = axios.create({ adapter: async (config) => success(config) });
  // Debug level: the transport skips building debug lines a logger would drop.
  const discard = { write: () => {} };
  const firstLogger = pino({ level: 'debug' }, discard);
  const secondLogger = pino({ level: 'debug' }, discard);
  const firstLog = vi.spyOn(firstLogger, 'debug');
  const secondLog = vi.spyOn(secondLogger, 'debug');
  const first = createOwnedTransport({
    caller,
    logger: firstLogger,
    retry: resolveRetryConfig(false),
    name: 'first',
  });
  createOwnedTransport({
    caller,
    logger: secondLogger,
    retry: resolveRetryConfig(false),
    name: 'second',
  });
  await first.get('/sdk');
  expect(firstLog.mock.calls.map((call) => call[1])).toEqual([
    'Sending HTTP request: GET /sdk',
    'Received HTTP response: GET /sdk, status: 200',
  ]);
  expect(secondLog).not.toHaveBeenCalled();
  await caller.get('/direct');
  expect(firstLog).toHaveBeenCalledTimes(2);
  expect(secondLog).not.toHaveBeenCalled();
});

/** An owned transport over a caller that answers 200, with its debug lines captured. */
function debugTransport(
  callerDefaults: Parameters<typeof axios.create>[0] = {},
  defaults: { baseURL?: string } = {},
) {
  const lines: string[] = [];
  const caller = axios.create({ ...callerDefaults, adapter: async (config) => success(config) });
  const client = createOwnedTransport({
    caller,
    logger: pino({ level: 'debug' }, { write: (line: string) => lines.push(line) }),
    retry: resolveRetryConfig(false),
    name: 'test',
    defaults,
  });
  const messages = () => lines.map((line) => (JSON.parse(line) as { msg: string }).msg);
  return { client, lines, messages };
}

test('PER-16493: debug lines show an absolute URL without user info or query', async () => {
  const { client, lines, messages } = debugTransport();
  await client.get('http://user:password@pdp.example.com:7766/allowed?sig=query-secret');
  expect(messages()).toEqual([
    'Sending HTTP request: GET http://pdp.example.com:7766/allowed',
    'Received HTTP response: GET http://pdp.example.com:7766/allowed, status: 200',
  ]);
  for (const secret of ['user:', 'password', 'query-secret']) {
    expect(lines.join('')).not.toContain(secret);
  }
});

test('PER-16493: debug lines show where a relative path goes, an @ in its path kept', async () => {
  const { client, lines, messages } = debugTransport({
    baseURL: 'http://user:password@pdp.example.com:7766/',
  });
  await client.get('/users/a@example.com/x', { params: { sig: 'query-secret' } });
  expect(messages()).toEqual([
    'Sending HTTP request: GET http://pdp.example.com:7766/users/a@example.com/x',
    'Received HTTP response: GET http://pdp.example.com:7766/users/a@example.com/x, status: 200',
  ]);
  for (const secret of ['user:', 'password', 'query-secret']) {
    expect(lines.join('')).not.toContain(secret);
  }
});

test('PER-16493: debug lines do not join an absolute URL to the caller base URL', async () => {
  const { client, messages } = debugTransport({ baseURL: 'http://caller.example.com/' });
  await client.get('https://api.example.com/v2/users');
  expect(messages()[0]).toBe('Sending HTTP request: GET https://api.example.com/v2/users');
});

test('PER-16493: PDP debug lines show the SDK base URL the request goes to', async () => {
  const { client, messages } = debugTransport(
    { baseURL: 'http://caller.example.com/' },
    { baseURL: 'http://pdp.example.com:7766/pdp/' },
  );
  // A short request value is removed only from the path: the base URL is configuration.
  await client.post('allowed', JSON.stringify({ user: { key: 'pdp' } }));
  expect(messages()).toEqual([
    'Sending HTTP request: POST http://pdp.example.com:7766/pdp/allowed',
    'Received HTTP response: POST http://pdp.example.com:7766/pdp/allowed, status: 200',
  ]);
});

test('PER-16493: debug lines remove a longer request value from the base URL', async () => {
  const { client, lines, messages } = debugTransport(
    {},
    { baseURL: 'http://pdp.example.com:7766/tenant-secret/' },
  );
  await client.post('allowed', JSON.stringify({ tenant: 'tenant-secret' }));
  expect(messages()[0]).toBe(
    'Sending HTTP request: POST http://pdp.example.com:7766/[REDACTED]/allowed',
  );
  expect(lines.join('')).not.toContain('tenant-secret');
});

test('PER-16493: debug lines do not run the params serializer', async () => {
  const { client, messages } = debugTransport();
  let serialized = 0;
  await client.get('http://pdp.example.com:7766/allowed', {
    params: { sig: 'query-secret' },
    paramsSerializer: {
      serialize: () => {
        serialized += 1;
        return 'sig=query-secret';
      },
    },
  });
  // The caller's adapter answers without building the URL, so any call is the debug lines'.
  expect(serialized).toBe(0);
  expect(messages()).toHaveLength(2);
});

test('PER-16493: a request with neither url nor baseURL logs an empty URL', async () => {
  const { client, messages } = debugTransport();
  await client.request({ method: 'get' });
  expect(messages()).toEqual([
    'Sending HTTP request: GET ',
    'Received HTTP response: GET , status: 200',
  ]);
});

// Axios sends a request without a path to its base URL as it is.
test.each([
  ['no url', {}],
  ['an empty url', { url: '' }],
])('PER-16493: a request with %s logs the base URL it goes to', async (_, request) => {
  const { client, lines, messages } = debugTransport(
    {},
    { baseURL: 'http://user:password@pdp.example.com:7766/pdp' },
  );
  await client.request({ method: 'get', ...request });
  expect(messages()).toEqual([
    'Sending HTTP request: GET http://pdp.example.com:7766/pdp',
    'Received HTTP response: GET http://pdp.example.com:7766/pdp, status: 200',
  ]);
  expect(lines.join('')).not.toContain('password');
});

const invalidTimeoutMessage =
  'Invalid HTTP timeout: expected whole milliseconds from 0 to 2147483647.';
for (const timeout of [-1, NaN, Infinity, 2_147_483_648, 0.5, 1.5]) {
  test(`rejects invalid timeout ${timeout} before caller execution`, async () => {
    const caller = axios.create();
    const request = vi.spyOn(caller, 'request');
    const error = await rejectionOf(owned(caller).get('/error', { timeout }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(invalidTimeoutMessage);
    expect(request).not.toHaveBeenCalled();
  });
}

test('rejects a fractional caller default timeout, which Axios would truncate', async () => {
  const caller = axios.create({ timeout: 0.5 });
  const request = vi.spyOn(caller, 'request');
  const error = await rejectionOf(owned(caller).get('/error'));
  expect(error.message).toBe(invalidTimeoutMessage);
  expect(request).not.toHaveBeenCalled();
});

test('preserves a custom retry predicate failure rather than masking it', async () => {
  const caller = axios.create();
  caller.defaults.adapter = async (config) => {
    throw failed(config, 'ERR_NETWORK');
  };
  const failure = new Error('custom policy failed');
  const client = owned(caller, {
    ...policy,
    retryCondition: () => {
      throw failure;
    },
  });
  await expect(client.get('/error')).rejects.toBe(failure);
});

test('reads the caller transform defaults anew for each retry attempt', async () => {
  const caller = axios.create({ transformRequest: [(data) => JSON.stringify({ first: data })] });
  const bodies: unknown[] = [];
  caller.defaults.adapter = async (config) => {
    bodies.push(config.data);
    if (bodies.length === 1) {
      caller.defaults.transformRequest = [(data) => JSON.stringify({ second: data })];
      throw failed(config, 'ERR_NETWORK');
    }
    return success(config);
  };
  await owned(caller).put(
    '/query',
    { raw: true },
    { headers: { 'Content-Type': 'application/json' } },
  );
  expect(bodies).toEqual(['{"first":{"raw":true}}', '{"second":{"raw":true}}']);
});

// The SDK clears the caller's default Basic auth in a request transform of its own, which runs
// after the caller's default transform, whether that is one function or none.
test.each([
  ['one function', (data: unknown) => JSON.stringify({ single: data }), '{"single":{"raw":true}}'],
  ['no function', undefined, { raw: true }],
])('a caller default request transform given as %s', async (_, transform, body) => {
  const caller = axios.create({ auth: { username: 'caller-user', password: 'caller-pass' } });
  if (transform) caller.defaults.transformRequest = transform;
  else delete caller.defaults.transformRequest;
  const seen: InternalAxiosRequestConfig[] = [];
  caller.defaults.adapter = async (config) => {
    seen.push(config);
    return success(config);
  };
  await owned(caller).put('/query', { raw: true });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.data).toEqual(body);
  expect(seen[0]?.auth).toBeUndefined();
});

test('preserves intentional caller recovery and transform replacement', async () => {
  const caller = axios.create();
  const transform = vi.fn((data) => data);
  caller.interceptors.request.use((config) => {
    config.transformRequest = [transform];
    return config;
  });
  caller.interceptors.response.use(undefined, (error) => {
    assert(axios.isAxiosError(error) && error.config);
    return success(error.config, { callerRecovered: true });
  });
  const request = vi.spyOn(caller, 'request');
  caller.defaults.adapter = async (config) => {
    throw failed(config, 'ERR_BAD_RESPONSE', 503);
  };
  const response = await owned(caller).get('/query');
  expect(response.data).toEqual({ callerRecovered: true });
  expect(transform).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
});

test('preserves an unexpected caller exception without retrying', async () => {
  const caller = axios.create();
  const failure = new Error('caller hook failed');
  caller.interceptors.request.use(() => {
    throw failure;
  });
  const request = vi.spyOn(caller, 'request');
  await expect(owned(caller).get('/query')).rejects.toBe(failure);
  expect(request).toHaveBeenCalledTimes(1);
});

for (const retry of [
  false,
  { ...policy, retryMethods: [] },
  { ...policy, retryCondition: () => false },
] satisfies (IRetryConfig | false)[]) {
  test(`disabled or excluded retry policy makes one attempt ${JSON.stringify(retry)}`, async () => {
    const caller = axios.create();
    const request = vi.spyOn(caller, 'request');
    caller.defaults.adapter = async (config) => {
      throw failed(config, 'ERR_NETWORK');
    };
    const client = createOwnedTransport({
      caller,
      logger,
      name: 'test',
      retry: resolveRetryConfig(retry),
    });
    await expect(client.get('/query')).rejects.toThrow('transport failed');
    expect(request).toHaveBeenCalledTimes(1);
  });
}

for (const header of ['Retry-After', 'retry-after']) {
  test(`honors case-insensitive ${header} before scheduling past the timeout budget`, async () => {
    const caller = axios.create({ timeout: 100 });
    const request = vi.spyOn(caller, 'request');
    const timer = vi.spyOn(globalThis, 'setTimeout');
    caller.defaults.adapter = async (config) => {
      const error = failed(config, 'ERR_BAD_RESPONSE', 429);
      if (error.response) error.response.headers = new AxiosHeaders({ [header]: '2' });
      throw error;
    };
    await expect(owned(caller, { ...policy, maxDelay: 5000 }).get('/query')).rejects.toThrow(
      'transport failed',
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(timer).not.toHaveBeenCalled();
  });
}

test('a canceled caller token prevents any caller pipeline or retry callback', async () => {
  const token = axios.CancelToken.source();
  token.cancel('already canceled');
  const caller = axios.create({ cancelToken: token.token });
  const request = vi.spyOn(caller, 'request');
  const predicate = vi.fn(() => true);
  await expect(
    owned(caller, { ...policy, retryCondition: predicate }).get('/query'),
  ).rejects.toMatchObject({ code: 'ERR_CANCELED' });
  expect(request).not.toHaveBeenCalled();
  expect(predicate).not.toHaveBeenCalled();
});

test('event-loop delay cannot start another attempt after the retry budget expires', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  try {
    const caller = axios.create({ timeout: 30 });
    const request = vi.spyOn(caller, 'request');
    caller.defaults.adapter = async (config) => {
      throw failed(config, 'ERR_NETWORK');
    };
    const promise = owned(caller, { ...policy, retryDelay: 10, maxDelay: 10 }).get('/query');
    const rejected = expect(promise).rejects.toMatchObject({ code: 'ERR_NETWORK' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    clock = 40;
    await vi.advanceTimersByTimeAsync(10);
    await rejected;
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

for (const cancellation of ['signal', 'token']) {
  test(`caller-hook ${cancellation} cancels backoff before re-entering its pipeline`, async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const token = axios.CancelToken.source();
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const unsubscribe = vi.spyOn(token.token, 'unsubscribe');
      const caller = axios.create();
      const hook = vi.fn((config: InternalAxiosRequestConfig) => {
        if (cancellation === 'signal') config.signal = controller.signal;
        else config.cancelToken = token.token;
        return config;
      });
      caller.interceptors.request.use(hook);
      const request = vi.spyOn(caller, 'request');
      caller.defaults.adapter = async (config) => {
        throw failed(config, 'ERR_NETWORK');
      };
      const client = owned(caller, { ...policy, retryDelay: 350, maxDelay: 350 });
      const promise = client.get('/query');
      const rejected = expect(promise).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      if (cancellation === 'signal') controller.abort();
      else token.cancel('stop');
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await rejected;
      await vi.advanceTimersByTimeAsync(1000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledTimes(1);
      if (cancellation === 'signal') expect(remove).toHaveBeenCalled();
      else expect(unsubscribe).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
}

for (const method of ['post', 'patch']) {
  test(`does not retry a safe request rewritten to ${method} by a caller hook`, async () => {
    const caller = axios.create();
    const predicate = vi.fn(() => true);
    caller.interceptors.request.use((config) => {
      config.method = method;
      return config;
    });
    const seen: (string | undefined)[] = [];
    caller.defaults.adapter = async (config) => {
      seen.push(config.method);
      throw failed(config, 'ERR_BAD_RESPONSE', 503);
    };
    await expect(
      owned(caller, { ...policy, retryCondition: predicate }).get('/query'),
    ).rejects.toThrow('transport failed');
    expect(seen).toEqual([method]);
    expect(predicate).not.toHaveBeenCalled();
  });
}

test('rewriting an originally unsafe request to GET does not enable SDK retry', async () => {
  const caller = axios.create();
  caller.interceptors.request.use((config) => {
    config.method = 'get';
    return config;
  });
  const request = vi.spyOn(caller, 'request');
  caller.defaults.adapter = async (config) => {
    throw failed(config, 'ERR_NETWORK');
  };
  await expect(owned(caller).post('/query', {})).rejects.toThrow('transport failed');
  expect(request).toHaveBeenCalledTimes(1);
});

test('a request that succeeds under a silent logger collects no request privacy', async () => {
  const diagnostics = await import('#src/utils/diagnostics');
  const collect = vi.spyOn(diagnostics, 'diagnosticRequestSecrets');
  const caller = axios.create({ adapter: async (config) => success(config) });
  await owned(caller).post('/sdk', { key: 'private-user-key' });
  expect(collect).not.toHaveBeenCalled();
});

// Axios keeps default headers at the top level, under `common` and under each method. Each group is
// read by header name, so the protocol and SDK headers are not credentials there either.
test('a caller default header the protocol and SDK allowlist names is no credential', async () => {
  const caller = axios.create({
    headers: {
      'X-Permit-Sdk-Language': 'node',
      'Accept-Encoding': 'gzip',
      common: { 'User-Agent': 'svc', 'X-Api-Key': 'k3y-77' },
      post: { 'X-Tenant-Key': 'ab12' },
    },
  });
  caller.defaults.adapter = async () => {
    throw new Error('node svc sent gzip to nodes; k3y-77v2 ab12x');
  };
  const failure = await rejectionOf(owned(caller).post('/sdk', {}));
  expect(diagnosticCause(failure).message).toBe(
    'node svc sent gzip to nodes; [REDACTED]v2 [REDACTED]x',
  );
});

// The sent value is read when the request starts; the rotated one, which a retry would send, when
// it fails. A short header value is a credential, removed inside longer words too.
test('a caller default header rotated mid-request is still redacted from its failure', async () => {
  const caller = axios.create({ headers: { common: { 'X-Api-Key': 'k3y-77' } } });
  caller.defaults.adapter = async () => {
    caller.defaults.headers.common['X-Api-Key'] = 'n3w-88';
    throw new Error('upstream rejected k3y-77 (k3y-77v2); next n3w-88');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk'));
  expect(diagnosticCause(failure).message).toBe(
    'upstream rejected [REDACTED] ([REDACTED]v2); next [REDACTED]',
  );
});

// The SDK clears the merged Basic auth before sending, so the failure's config no longer holds it;
// the caller's default Basic and proxy credentials are still credentials, at any length.
test('caller default Basic and proxy credentials are redacted from a failure', async () => {
  const caller = axios.create({
    auth: { username: 'svc', password: 'hunter2' },
    proxy: { host: 'proxy.example', port: 3128, auth: { username: 'pxu', password: 'pw9' } },
  });
  caller.defaults.adapter = async () => {
    throw new Error('auth svc/hunter2 (svcs hunter2x) via pxu:pw9');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk'));
  expect(diagnosticCause(failure).message).toBe(
    'auth [REDACTED]/[REDACTED] ([REDACTED]s [REDACTED]x) via [REDACTED]:[REDACTED]',
  );
});

test('caller default Basic auth rotated mid-request is redacted from its failure', async () => {
  const caller = axios.create({ auth: { username: 'svc', password: 'hunter2' } });
  caller.defaults.adapter = async () => {
    caller.defaults.auth = { username: 'svc2', password: 'n3w-88' };
    throw new Error('upstream rejected svc/hunter2; next svc2/n3w-88');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk'));
  expect(diagnosticCause(failure).message).toBe(
    'upstream rejected [REDACTED]/[REDACTED]; next [REDACTED]/[REDACTED]',
  );
});

// The adapter's own error holds no request config, so only the caller's defaults name these values.
test.each([
  ['an object', () => ({ api_key: 'k3y-77', region: ['eu1'], pin: 4321 })],
  ['URLSearchParams', () => new URLSearchParams({ api_key: 'k3y-77', region: 'eu1', pin: '4321' })],
])('caller default params given as %s are redacted from a failure', async (_form, params) => {
  const caller = axios.create({ params: params() });
  caller.defaults.adapter = async () => {
    throw new Error('rejected k3y-77 (k3y-77v2) eu1x 4321y');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk'));
  expect(diagnosticCause(failure).message).toBe(
    'rejected [REDACTED] ([REDACTED]v2) [REDACTED]x [REDACTED]y',
  );
});

test('a caller default param rotated mid-request is redacted from its failure', async () => {
  const caller = axios.create({ params: { api_key: 'k3y-77' } });
  caller.defaults.adapter = async () => {
    caller.defaults.params = { api_key: 'n3w-88' };
    throw new Error('upstream rejected k3y-77v2; next n3w-88v2');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk'));
  expect(diagnosticCause(failure).message).toBe(
    'upstream rejected [REDACTED]v2; next [REDACTED]v2',
  );
});

test('a caller default param rotated mid-request is recorded for its response', async () => {
  const caller = axios.create({ params: { api_key: 'k3y-77' } });
  caller.defaults.adapter = async (config) => {
    caller.defaults.params = { api_key: 'n3w-88' };
    return { config, status: 200, statusText: 'OK', headers: {}, data: {} };
  };
  const response = await owned(caller).get('/sdk');
  expect(diagnosticErrorSecrets(response).values).toEqual(
    expect.arrayContaining(['k3y-77', 'n3w-88']),
  );
});

test("a request's own short param is removed only as a whole word", async () => {
  const caller = axios.create({ params: { api_key: 'k3y-77' } });
  caller.defaults.adapter = async () => {
    throw new Error('page 1 of 12 for k3y-77v2');
  };
  const failure = await rejectionOf(owned(caller).get('/sdk', { params: { page: 1 } }));
  expect(diagnosticCause(failure).message).toBe('page [REDACTED] of 12 for [REDACTED]v2');
});

// Debug and retry lines name the request URL; a caller credential in its path is removed there too.
test('a debug line removes a caller default Basic credential from the URL', async () => {
  const { client, messages } = debugTransport({ auth: { username: 'svc', password: 'hunter2' } });
  await client.get('http://pdp.example.com/users/svc/hunter2');
  expect(messages()).toEqual([
    'Sending HTTP request: GET http://pdp.example.com/users/[REDACTED]/[REDACTED]',
    'Received HTTP response: GET http://pdp.example.com/users/[REDACTED]/[REDACTED], status: 200',
  ]);
});

test('a debug line removes a caller default param from the URL', async () => {
  const { client, messages } = debugTransport({ params: { api_key: 'k3y-77' } });
  await client.get('http://pdp.example.com/keys/k3y-77v2');
  expect(messages()).toEqual([
    'Sending HTTP request: GET http://pdp.example.com/keys/[REDACTED]v2',
    'Received HTTP response: GET http://pdp.example.com/keys/[REDACTED]v2, status: 200',
  ]);
});

test("the SDK's URLSearchParams join the URL, beside the caller's default params", async () => {
  const urls: string[] = [];
  const serialize = vi.fn((params: object) => `signed=${Object.keys(params).join('+')}`);
  const caller = axios.create({ params: { api_key: 'k3y-77' }, paramsSerializer: { serialize } });
  caller.defaults.adapter = async (config) => {
    urls.push(axios.getUri(config));
    if (urls.length === 1) throw failed(config, 'ERR_BAD_RESPONSE', 503);
    return success(config);
  };
  const client = owned(caller);
  const params = new URLSearchParams({ 'attr_a b ': 'x&y' });

  // The first attempt fails, and its retry sends the parameters once.
  await client.get('/sdk?page=1', { params });
  await client.get('/sdk', { params });

  expect(urls).toEqual([
    '/sdk?page=1&attr_a+b+=x%26y&signed=api_key',
    '/sdk?page=1&attr_a+b+=x%26y&signed=api_key',
    '/sdk?attr_a+b+=x%26y&signed=api_key',
  ]);
});

// REST PUT/DELETE retries are at-least-once: a gateway lost the response to an applied DELETE.
test('a replayed REST DELETE that was applied throws a 404 PermitApiError', async () => {
  const users = new Set(['alice']);
  const deletes: string[] = [];
  const caller = axios.create({
    adapter: async (config) => {
      deletes.push(`${config.method} ${axios.getUri(config)}`);
      if (!users.delete('alice')) throw failed(config, 'ERR_BAD_REQUEST', 404);
      throw failed(config, 'ERR_BAD_RESPONSE', 502);
    },
  });
  const permit = new Permit({
    token: 'replay-fixture',
    apiUrl: 'https://control.example',
    axiosInstance: caller,
    retry: { maxRetries: 1, retryDelay: 0 },
    log: { level: 'silent' },
  });
  permit.config.apiContext._saveApiKeyAccessibleScope('org');
  permit.config.apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  const failure = await rejectionOf(permit.api.users.delete('alice'));
  expect(failure).toBeInstanceOf(PermitApiError);
  expect(failure).toMatchObject({ status: 404 });
  const attempt = 'delete https://control.example/v2/facts/proj/env/users/alice';
  expect(deletes).toEqual([attempt, attempt]);
  expect(users.has('alice')).toBe(false);
});
