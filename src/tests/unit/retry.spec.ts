import { AxiosError, AxiosHeaders, CanceledError } from 'axios';

import {
  calculateRetryDelay,
  DEFAULT_RETRY_CONFIG,
  defaultRetryCondition,
  type IRetryConfig,
  parseRetryAfter,
  resolveRetryConfig,
  RETRYABLE_STATUS_CODES,
  retryConditionError,
} from '#src/utils/retry';

// Helper to create mock AxiosError
function createAxiosError(status?: number): AxiosError {
  const error = new Error('Request failed') as AxiosError;
  error.isAxiosError = true;
  error.config = { headers: new AxiosHeaders() };
  error.toJSON = () => ({});

  if (status !== undefined) {
    error.response = {
      status,
      statusText: 'Error',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: {},
    };
  }

  return error;
}

/** The default decision for an Axios error, as the transport asks for it. */
function decide(error: AxiosError): boolean {
  return defaultRetryCondition(retryConditionError(error, 'get'));
}

// ============================================
// Tests for RETRYABLE_STATUS_CODES
// ============================================

it('RETRYABLE_STATUS_CODES contains expected status codes', () => {
  expect(RETRYABLE_STATUS_CODES).toEqual([408, 429, 500, 502, 503, 504]);
});

// ============================================
// Tests for defaultRetryCondition
// ============================================

for (const code of [
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_NETWORK',
]) {
  it(`defaultRetryCondition classifies transient network code ${code}`, () => {
    expect(decide(new AxiosError('network', code))).toBe(true);
  });
}

for (const code of [
  undefined,
  'ERR_BAD_OPTION_VALUE',
  'ERR_INVALID_URL',
  'ERR_CANCELED',
  'UNKNOWN',
  'ENOTFOUND',
]) {
  it(`defaultRetryCondition does not classify missing/permanent code ${code} as transient`, () => {
    expect(decide(new AxiosError('failure', code))).toBe(false);
  });
}

it('defaultRetryCondition keeps cancellation nonretryable without a code', () => {
  const error = new CanceledError('stop');
  delete error.code;
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns true for 408 Request Timeout', () => {
  const error = createAxiosError(408);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns true for 429 Too Many Requests', () => {
  const error = createAxiosError(429);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns true for 500 Internal Server Error', () => {
  const error = createAxiosError(500);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns true for 502 Bad Gateway', () => {
  const error = createAxiosError(502);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns true for 503 Service Unavailable', () => {
  const error = createAxiosError(503);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns true for 504 Gateway Timeout', () => {
  const error = createAxiosError(504);
  expect(decide(error)).toBe(true);
});

it('defaultRetryCondition returns false for 400 Bad Request', () => {
  const error = createAxiosError(400);
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns false for 401 Unauthorized', () => {
  const error = createAxiosError(401);
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns false for 403 Forbidden', () => {
  const error = createAxiosError(403);
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns false for 404 Not Found', () => {
  const error = createAxiosError(404);
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns false for 422 Unprocessable Entity', () => {
  const error = createAxiosError(422);
  expect(decide(error)).toBe(false);
});

it('defaultRetryCondition returns false for 200 OK', () => {
  const error = createAxiosError(200);
  expect(decide(error)).toBe(false);
});

// ============================================
// Tests for parseRetryAfter
// ============================================

it('parseRetryAfter parses integer seconds correctly', () => {
  expect(parseRetryAfter('5')).toBe(5000);
  expect(parseRetryAfter('60')).toBe(60_000);
  expect(parseRetryAfter('0')).toBe(0);
  expect(parseRetryAfter('120')).toBe(120_000);
});

for (const header of [
  null,
  5,
  ['5'],
  {},
  '',
  'invalid',
  'abc123',
  '5abc',
  '-1',
  '1.5',
  'Infinity',
  '9'.repeat(400),
]) {
  it(`parseRetryAfter ignores malformed Retry-After ${JSON.stringify(header)}`, () => {
    expect(parseRetryAfter(header)).toBeNull();
  });
}

it('parseRetryAfter parses HTTP-date format', () => {
  const realNow = Date.now;
  try {
    // "Wed, 21 Oct 2015 07:28:00 GMT"
    const fixedNow = Date.UTC(2015, 9, 21, 7, 28, 0);
    Date.now = () => fixedNow;

    // 10 seconds in the future relative to the stubbed clock
    const httpDate = new Date(fixedNow + 10_000).toUTCString();
    expect(parseRetryAfter(httpDate)).toBe(10_000);
  } finally {
    Date.now = realNow;
  }
});

it('parseRetryAfter returns 0 for past HTTP-date', () => {
  const realNow = Date.now;
  try {
    const fixedNow = Date.UTC(2015, 9, 21, 7, 28, 0);
    Date.now = () => fixedNow;

    const httpDate = new Date(fixedNow - 10_000).toUTCString();
    expect(parseRetryAfter(httpDate)).toBe(0);
  } finally {
    Date.now = realNow;
  }
});

// ============================================
// Tests for calculateRetryDelay
// ============================================

it('calculateRetryDelay calculates exponential backoff correctly', () => {
  const config = { ...DEFAULT_RETRY_CONFIG, retryDelay: 1000, backoffMultiplier: 2 };

  // First retry (attempt 0): 1000 * 2^0 = 1000ms + jitter of at most 10%
  const delay0 = calculateRetryDelay(0, config);
  expect(delay0).toBeGreaterThanOrEqual(1000);
  expect(delay0).toBeLessThanOrEqual(1100);

  // Second retry (attempt 1): 1000 * 2^1 = 2000ms + jitter
  const delay1 = calculateRetryDelay(1, config);
  expect(delay1).toBeGreaterThanOrEqual(2000);
  expect(delay1).toBeLessThanOrEqual(2200);

  // Third retry (attempt 2): 1000 * 2^2 = 4000ms + jitter
  const delay2 = calculateRetryDelay(2, config);
  expect(delay2).toBeGreaterThanOrEqual(4000);
  expect(delay2).toBeLessThanOrEqual(4400);
});

it('calculateRetryDelay respects maxDelay limit', () => {
  const config = {
    ...DEFAULT_RETRY_CONFIG,
    retryDelay: 1000,
    backoffMultiplier: 10,
    maxDelay: 5000,
  };

  // Even with high multiplier, should cap at maxDelay
  const delay = calculateRetryDelay(5, config);
  expect(delay).toBe(5000);
});

it('calculateRetryDelay waits exactly a Retry-After up to maxDelay, without jitter', () => {
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
  try {
    const config = { ...DEFAULT_RETRY_CONFIG, respectRetryAfter: true, maxDelay: 30_000 };
    expect(calculateRetryDelay(0, config, '3')).toBe(3000);
    expect(calculateRetryDelay(2, config, '30')).toBe(30_000);
  } finally {
    random.mockRestore();
  }
});

it('calculateRetryDelay stops retrying when Retry-After exceeds maxDelay', () => {
  const config = { ...DEFAULT_RETRY_CONFIG, respectRetryAfter: true, maxDelay: 30_000 };

  expect(calculateRetryDelay(0, config, '120')).toBeNull();
});

it('calculateRetryDelay stops retrying when a Retry-After date is later than maxDelay', () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 0, 1));
  try {
    const config = { ...DEFAULT_RETRY_CONFIG, respectRetryAfter: true, maxDelay: 30_000 };
    const pastMaxDelay = new Date(Date.now() + 31_000).toUTCString();
    const atMaxDelay = new Date(Date.now() + 30_000).toUTCString();
    expect(calculateRetryDelay(0, config, pastMaxDelay)).toBeNull();
    expect(calculateRetryDelay(0, config, atMaxDelay)).toBe(30_000);
  } finally {
    vi.useRealTimers();
  }
});

for (const retryDelay of [0, 100]) {
  it(`calculateRetryDelay bounds backoff overflow with initial delay ${retryDelay}`, () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const config = {
        ...DEFAULT_RETRY_CONFIG,
        retryDelay,
        backoffMultiplier: Number.MAX_VALUE,
        maxDelay: 1000,
      };
      const delay = calculateRetryDelay(10, config);
      expect(delay).toBe(retryDelay === 0 ? 0 : 1000);
      expect(Number.isFinite(delay)).toBe(true);
    } finally {
      random.mockRestore();
    }
  });
}

it('calculateRetryDelay ignores Retry-After when disabled', () => {
  const config = {
    ...DEFAULT_RETRY_CONFIG,
    respectRetryAfter: false,
    retryDelay: 1000,
    backoffMultiplier: 2,
  };

  const delay = calculateRetryDelay(0, config, '60');
  // Should use exponential backoff, not Retry-After
  expect(delay).toBeGreaterThanOrEqual(1000);
  expect(delay).toBeLessThanOrEqual(1100);
});

// ============================================
// Tests for resolveRetryConfig
// ============================================

it('resolveRetryConfig returns defaults when config is undefined', () => {
  // oxlint-disable-next-line unicorn/no-useless-undefined -- the parameter is required
  const resolved = resolveRetryConfig(undefined);

  expect(resolved.enabled).toBe(false);
  expect(resolved.maxRetries).toBe(3);
  expect(resolved.retryDelay).toBe(1000);
  expect(resolved.backoffMultiplier).toBe(2);
  expect(resolved.maxDelay).toBe(30_000);
  expect(resolved.respectRetryAfter).toBe(true);
  expect(resolved.retryMethods).toEqual(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
});

it('resolveRetryConfig opts in when a config object is provided', () => {
  const resolved = resolveRetryConfig({ maxRetries: 5 });

  expect(resolved.enabled).toBe(true);
});

it('resolveRetryConfig normalizes retry methods to uppercase', () => {
  const resolved = resolveRetryConfig({ retryMethods: ['get', 'post'] });

  expect(resolved.retryMethods).toEqual(['GET', 'POST']);
});

it('resolveRetryConfig returns a copy that does not mutate the default', () => {
  // oxlint-disable-next-line unicorn/no-useless-undefined -- the parameter is required
  const resolved = resolveRetryConfig(undefined);
  resolved.retryMethods.push('PATCH');

  expect(DEFAULT_RETRY_CONFIG.retryMethods).toEqual(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
});

it('DEFAULT_RETRY_CONFIG.retryMethods is frozen', () => {
  expect(Object.isFrozen(DEFAULT_RETRY_CONFIG.retryMethods)).toBe(true);
});

it('RETRYABLE_STATUS_CODES is frozen', () => {
  expect(Object.isFrozen(RETRYABLE_STATUS_CODES)).toBe(true);
});

it('resolveRetryConfig returns disabled config when false', () => {
  const resolved = resolveRetryConfig(false);

  expect(resolved.enabled).toBe(false);
  // Other defaults should still be present
  expect(resolved.maxRetries).toBe(3);
});

it('resolveRetryConfig merges user config with defaults', () => {
  const userConfig: IRetryConfig = {
    maxRetries: 5,
    retryDelay: 500,
  };

  const resolved = resolveRetryConfig(userConfig);

  expect(resolved.enabled).toBe(true);
  // User values
  expect(resolved.maxRetries).toBe(5);
  expect(resolved.retryDelay).toBe(500);
  // Defaults
  expect(resolved.backoffMultiplier).toBe(2);
  expect(resolved.maxDelay).toBe(30_000);
});

const customCondition = () => false;

it('resolveRetryConfig allows custom retry condition', () => {
  const userConfig: IRetryConfig = {
    retryCondition: customCondition,
  };

  const resolved = resolveRetryConfig(userConfig);

  expect(resolved.retryCondition).toBe(customCondition);
});

it('resolveRetryConfig allows custom retry methods', () => {
  const userConfig: IRetryConfig = {
    retryMethods: ['GET', 'POST'],
  };

  const resolved = resolveRetryConfig(userConfig);

  expect(resolved.retryMethods).toEqual(['GET', 'POST']);
});

it('resolveRetryConfig allows disabling via enabled: false', () => {
  const userConfig: IRetryConfig = {
    enabled: false,
    maxRetries: 10,
  };

  const resolved = resolveRetryConfig(userConfig);

  expect(resolved.enabled).toBe(false);
  expect(resolved.maxRetries).toBe(10);
});

// ============================================
// Tests for DEFAULT_RETRY_CONFIG
// ============================================

it('DEFAULT_RETRY_CONFIG has expected default values', () => {
  expect(DEFAULT_RETRY_CONFIG.enabled).toBe(false);
  expect(DEFAULT_RETRY_CONFIG.maxRetries).toBe(3);
  expect(DEFAULT_RETRY_CONFIG.retryDelay).toBe(1000);
  expect(DEFAULT_RETRY_CONFIG.backoffMultiplier).toBe(2);
  expect(DEFAULT_RETRY_CONFIG.maxDelay).toBe(30_000);
  expect(DEFAULT_RETRY_CONFIG.respectRetryAfter).toBe(true);
  expect(DEFAULT_RETRY_CONFIG.retryMethods).toEqual(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
  expect(typeof DEFAULT_RETRY_CONFIG.retryCondition).toBe('function');
});

// ============================================
// Tests for exports from SDK
// ============================================

it('retry types are exported from SDK', async () => {
  const sdk = await import('#src/index');

  expect(sdk.RETRYABLE_STATUS_CODES).toBeTruthy();
  expect(sdk.RETRYABLE_STATUS_CODES).toEqual([408, 429, 500, 502, 503, 504]);
});

it('Permit accepts retry configuration', async () => {
  const { Permit } = await import('#src/index');

  // With retry off (opt-in default)
  const permit1 = new Permit({ token: 'test' });
  expect(permit1).toBeTruthy();

  // With custom retry config
  const permit2 = new Permit({
    token: 'test',
    retry: { maxRetries: 5 },
  });
  expect(permit2).toBeTruthy();

  // With retry disabled
  const permit3 = new Permit({
    token: 'test',
    retry: false,
  });
  expect(permit3).toBeTruthy();

  // With separate PDP retry config
  const permit4 = new Permit({
    token: 'test',
    retry: { maxRetries: 3 },
    pdpRetry: { maxRetries: 5 },
  });
  expect(permit4).toBeTruthy();
});
