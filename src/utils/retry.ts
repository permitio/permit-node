import { AxiosError, isCancel } from 'axios';

/**
 * HTTP status codes that should trigger a retry.
 * Frozen so consumers cannot mutate the SDK-wide retry behavior.
 */
export const RETRYABLE_STATUS_CODES: readonly number[] = Object.freeze([
  408, 429, 500, 502, 503, 504,
]);

/**
 * Default HTTP methods that are safe to retry.
 * Frozen so the shared DEFAULT_RETRY_CONFIG array cannot be mutated by consumers.
 */
const DEFAULT_RETRY_METHODS: readonly string[] = Object.freeze([
  'GET',
  'HEAD',
  'OPTIONS',
  'PUT',
  'DELETE',
]);

/**
 * Function type for custom retry condition evaluation
 */
export type RetryConditionFn = (error: AxiosError) => boolean;

/**
 * Configuration options for the retry mechanism
 */
export interface IRetryConfig {
  /**
   * Whether retry is enabled. Retries are opt-in: they are off unless a retry
   * config object is supplied (which opts you in) or `enabled: true` is set
   * explicitly. The default config is disabled.
   */
  enabled?: boolean;

  /**
   * Maximum number of retries after the initial request. Defaults to 3
   * (i.e. up to 4 total attempts).
   */
  maxRetries?: number;

  /**
   * Initial delay between retries in milliseconds. Defaults to 1000 (1 second).
   */
  retryDelay?: number;

  /**
   * Multiplier for exponential backoff. Defaults to 2.
   * Each retry will wait: retryDelay * (backoffMultiplier ^ attemptNumber)
   */
  backoffMultiplier?: number;

  /**
   * Maximum delay between retries in milliseconds. Defaults to 30000 (30 seconds).
   * Prevents exponential backoff from growing too large. A respected Retry-After header that asks
   * for longer stops retrying: the SDK throws that response's error instead of retrying early.
   */
  maxDelay?: number;

  /**
   * Custom function to determine if a request should be retried.
   * If not provided, retries recognized transient network errors and retryable status codes.
   * Cancellation, invalid request configuration and unsafe REST methods cannot be overridden.
   *
   * The callback receives the raw Axios error, unsanitized: its `config.headers` include the
   * `Authorization` header with the API key, and its `config.data` and `response` hold request and
   * response bodies. Do not log or retain the error; read only what the decision needs, such as
   * `error.code` or `error.response?.status`.
   */
  retryCondition?: RetryConditionFn;

  /**
   * Whether to respect a Retry-After header (delta-seconds or HTTP-date) on any retried response,
   * such as 429 or 503. Defaults to true. The retry then waits exactly that long, without backoff
   * or jitter. When the header asks for longer than `maxDelay`, or than the timeout budget has
   * left, the SDK stops retrying and throws that response's error. When false, the header is
   * ignored and the backoff applies.
   */
  respectRetryAfter?: boolean;

  /**
   * HTTP methods to retry. Defaults to ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'].
   * REST POST/PATCH are never retried by the SDK, even if listed. PDP/OPA authorization
   * POST requests are idempotent and are added to their separate retry policy.
   *
   * Retried REST PUT and DELETE requests are at-least-once. When the server applies an attempt
   * but its response is lost (a connection reset, or a 502 or 504 from a gateway), the retry
   * replays it. A replayed DELETE then throws a 404 `PermitApiError` for a delete that succeeded,
   * and a replayed PUT reports an object an earlier attempt created as replaced, such as
   * `created: false` from `users.sync()`.
   */
  retryMethods?: readonly string[];
}

/**
 * Resolved retry configuration with all defaults applied
 */
export interface IResolvedRetryConfig {
  enabled: boolean;
  maxRetries: number;
  retryDelay: number;
  backoffMultiplier: number;
  maxDelay: number;
  retryCondition: RetryConditionFn;
  respectRetryAfter: boolean;
  retryMethods: string[];
}

/**
 * Default retry condition: retry on recognized transient network codes and retryable HTTP status
 * codes. A response-less error with any other code, such as `ENOTFOUND`, or no code is not retried.
 */
export function defaultRetryCondition(error: AxiosError): boolean {
  if (isNonRetryableError(error)) return false;
  if (error.response) return RETRYABLE_STATUS_CODES.includes(error.response.status);
  return transientNetworkCodes.has(error.code ?? '');
}

const transientNetworkCodes = new Set([
  'ERR_NETWORK',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const permanentErrorCodes = new Set([
  'ERR_CANCELED',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_INVALID_URL',
  'ERR_NOT_SUPPORT',
  'ERR_DEPRECATED',
  'ERR_FR_TOO_MANY_REDIRECTS',
]);

/** Cancellation and invalid request configuration cannot be overridden by retry predicates. */
export function isNonRetryableError(error: AxiosError): boolean {
  return (
    isCancel(error) ||
    Boolean(error.config?.signal?.aborted) ||
    Boolean(error.config?.cancelToken?.reason) ||
    permanentErrorCodes.has(error.code ?? '') ||
    (!error.response && ['ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE'].includes(error.code ?? ''))
  );
}

/**
 * Default retry configuration values.
 * Retries are opt-in, so the default config is disabled.
 */
export const DEFAULT_RETRY_CONFIG: IResolvedRetryConfig = Object.freeze({
  enabled: false,
  maxRetries: 3,
  retryDelay: 1000,
  backoffMultiplier: 2,
  maxDelay: 30000,
  retryCondition: defaultRetryCondition,
  respectRetryAfter: true,
  // Cast keeps the public IResolvedRetryConfig.retryMethods type as string[];
  // the array is frozen at runtime and resolveRetryConfig always clones it
  // before returning, so callers receive a mutable copy.
  retryMethods: DEFAULT_RETRY_METHODS as string[],
});

/**
 * Parse Retry-After header value
 * Supports both seconds (integer) and HTTP-date formats
 *
 * @param value - The Retry-After header value
 * @returns The delay in milliseconds, or null if parsing fails
 */
export function parseRetryAfter(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  // Try parsing as delta-seconds. Per the Retry-After spec this must be
  // digits only, so reject values like "5abc" that parseInt would accept.
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1000;
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }

  // Try parsing as HTTP-date (e.g., "Wed, 21 Oct 2015 07:28:00 GMT")
  if (!/^[A-Za-z]{3,9},?\s/.test(trimmed)) return null;
  const date = Date.parse(trimmed);
  if (!isNaN(date)) {
    return Math.max(0, date - Date.now());
  }

  return null;
}

/**
 * Calculate delay for next retry attempt using exponential backoff with jitter.
 *
 * A valid Retry-After header, when respected, replaces the backoff: the retry waits exactly that
 * long. A server that asks for longer than `maxDelay` is not retried early.
 *
 * @param attemptNumber - The current retry attempt number (0-indexed)
 * @param config - The resolved retry configuration
 * @param retryAfterHeader - Optional Retry-After header value from response
 * @returns The delay in milliseconds before the next retry, or null when Retry-After asks for
 *   longer than `maxDelay`, which means the request must not be retried.
 */
export function calculateRetryDelay(
  attemptNumber: number,
  config: IResolvedRetryConfig,
  retryAfterHeader?: unknown,
): number | null {
  if (config.respectRetryAfter && retryAfterHeader) {
    const retryAfterMs = parseRetryAfter(retryAfterHeader);
    if (retryAfterMs !== null) {
      return retryAfterMs > config.maxDelay ? null : retryAfterMs;
    }
  }

  // Exponential backoff: delay * (multiplier ^ attempt)
  const exponentialDelay =
    config.retryDelay === 0
      ? 0
      : Math.min(
          config.retryDelay * Math.pow(config.backoffMultiplier, attemptNumber),
          config.maxDelay,
        );

  // Add jitter (0-10% of the delay) to prevent thundering herd
  const jitter = Math.random() * 0.1 * exponentialDelay;

  // Apply max delay cap
  return Math.min(exponentialDelay + jitter, config.maxDelay);
}

/**
 * Resolve user-provided retry config with defaults
 *
 * @param userConfig - User-provided retry configuration or false to disable
 * @returns Resolved configuration with all defaults applied
 */
export function resolveRetryConfig(
  userConfig: IRetryConfig | false | undefined,
): IResolvedRetryConfig {
  // No retry config (undefined) or explicit `false` => retries are off.
  // Return a fresh object with a cloned retryMethods array so callers can
  // never mutate DEFAULT_RETRY_CONFIG or its array.
  if (userConfig === undefined || userConfig === false) {
    return {
      ...DEFAULT_RETRY_CONFIG,
      enabled: false,
      retryMethods: [...DEFAULT_RETRY_CONFIG.retryMethods],
    };
  }

  validateRetryConfig(userConfig);
  // Providing a retry config object opts you in, unless `enabled: false` is set.
  const retryMethods = userConfig.retryMethods ?? DEFAULT_RETRY_CONFIG.retryMethods;
  return {
    enabled: userConfig.enabled ?? true,
    maxRetries: userConfig.maxRetries ?? DEFAULT_RETRY_CONFIG.maxRetries,
    retryDelay: userConfig.retryDelay ?? DEFAULT_RETRY_CONFIG.retryDelay,
    backoffMultiplier: userConfig.backoffMultiplier ?? DEFAULT_RETRY_CONFIG.backoffMultiplier,
    maxDelay: userConfig.maxDelay ?? DEFAULT_RETRY_CONFIG.maxDelay,
    retryCondition: userConfig.retryCondition ?? DEFAULT_RETRY_CONFIG.retryCondition,
    respectRetryAfter: userConfig.respectRetryAfter ?? DEFAULT_RETRY_CONFIG.respectRetryAfter,
    // Normalize to uppercase so lowercase user methods match the owned transport,
    // which uppercases the request method.
    retryMethods: retryMethods.map((m) => m.toUpperCase()),
  };
}

const maximumTimerDelay = 2_147_483_647;
const httpMethods = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'PUT',
  'DELETE',
  'POST',
  'PATCH',
  'TRACE',
  'CONNECT',
]);

function validateRetryConfig(config: IRetryConfig): void {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Invalid retry configuration: use an options object or false.');
  }
  for (const key of ['enabled', 'respectRetryAfter'] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') {
      throw new TypeError(`Invalid retry.${key}: expected a boolean.`);
    }
  }
  if (
    config.maxRetries !== undefined &&
    (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0)
  ) {
    throw new TypeError('Invalid retry.maxRetries: expected a nonnegative safe integer.');
  }
  for (const key of ['retryDelay', 'maxDelay'] as const) {
    const value = config[key];
    if (
      value !== undefined &&
      (!Number.isFinite(value) || value < 0 || value > maximumTimerDelay)
    ) {
      throw new TypeError(
        `Invalid retry.${key}: expected milliseconds between 0 and ${maximumTimerDelay}.`,
      );
    }
  }
  if (
    config.backoffMultiplier !== undefined &&
    (!Number.isFinite(config.backoffMultiplier) || config.backoffMultiplier < 1)
  ) {
    throw new TypeError('Invalid retry.backoffMultiplier: expected a finite number of at least 1.');
  }
  if (config.retryCondition !== undefined && typeof config.retryCondition !== 'function') {
    throw new TypeError('Invalid retry.retryCondition: expected a function returning a boolean.');
  }
  if (
    config.retryMethods !== undefined &&
    (!Array.isArray(config.retryMethods) ||
      Array.from(config.retryMethods).some(
        (method) => typeof method !== 'string' || !httpMethods.has(method.toUpperCase()),
      ))
  ) {
    throw new TypeError('Invalid retry.retryMethods: expected an array of HTTP method names.');
  }
}
