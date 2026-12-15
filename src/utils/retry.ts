import { type AxiosError, isCancel } from 'axios';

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
 * The failed attempt, as a custom {@link IRetryConfig.retryCondition} receives it.
 *
 * A plain object with the Axios error's field names, so `error.code` and `error.response?.status`
 * read as they do on that error. It holds these fields only: no URL, other header, body or message,
 * and no reference to the Axios error, whose request config carries the API key.
 */
export interface IRetryConditionError {
  /** Transport code, such as `ECONNRESET` or `ERR_BAD_RESPONSE`; absent when the error has none. */
  readonly code?: string;

  /** The response; absent when none arrived, as for a refused connection or a timeout. */
  readonly response?: {
    /** HTTP status code. */
    readonly status: number;

    /** The `Retry-After` header, under its lower-case name; no other header is included. */
    readonly headers: {
      /** Delta-seconds or an HTTP date, as received; absent when the response does not have it. */
      readonly 'retry-after'?: string;
    };
  };

  /** The request. */
  readonly config: {
    /** HTTP method, in lower case, such as `get`. */
    readonly method: string;
  };
}

/**
 * Decides whether a failed request is retried. Receives an {@link IRetryConditionError}, not the
 * Axios error, and returns `true` to retry or `false` not to. Any other result, such as `undefined`
 * or a Promise, fails the request.
 */
export type RetryConditionFn = (error: IRetryConditionError) => boolean;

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
   * Cancellation, invalid request configuration, unsafe REST methods and a used-up timeout cannot
   * be overridden.
   *
   * The function receives an {@link IRetryConditionError}: `code`, `response.status`, the
   * `retry-after` response header and `config.method`. It is not the Axios error, so it holds no
   * API key, URL or body, and `axios.isAxiosError()` returns `false` for it.
   *
   * The function must return `true` or `false`. For any other result, such as `undefined` or the
   * Promise of an `async` function, the request fails and its error says that a boolean was
   * expected, not why the request failed.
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
 * The transport checks {@link isNonRetryableError} before it calls any retry condition.
 */
export function defaultRetryCondition(error: IRetryConditionError): boolean {
  if (error.response) return RETRYABLE_STATUS_CODES.includes(error.response.status);
  return transientNetworkCodes.has(error.code ?? '');
}

/**
 * Finds the Retry-After value of a failed attempt, whatever letter case its header name has.
 *
 * @param error - Failed attempt.
 * @returns The value as the adapter set it, or undefined without a response or the header.
 */
export function readRetryAfter(error: AxiosError): unknown {
  return Object.entries(error.response?.headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'retry-after',
  )?.[1];
}

/**
 * Builds what a retry condition receives: a new object holding only the listed fields. Nothing in
 * it refers to the Axios error, whose config and response hold the API key and both bodies.
 *
 * @param error - Failed attempt.
 * @param method - Request method, for an error that has no request config.
 * @returns The fields a retry decision needs.
 */
export function retryConditionError(error: AxiosError, method: string): IRetryConditionError {
  const { code, response } = error;
  const retryAfter = readRetryAfter(error);
  return {
    ...(code !== undefined && { code }),
    ...(response && {
      response: {
        status: response.status,
        headers:
          retryAfter === undefined || retryAfter === null
            ? {}
            : { 'retry-after': String(retryAfter) },
      },
    }),
    config: { method: (error.config?.method ?? method).toLowerCase() },
  };
}

/**
 * Asks a retry condition, which is customer code, whether to retry a failed attempt.
 *
 * @param config - The resolved retry configuration, which is also the function's `this`.
 * @param error - Failed attempt; the condition receives a {@link retryConditionError} of it.
 * @param method - Request method, for an error that has no request config.
 * @returns The decision.
 * @throws TypeError When the condition returns anything but a boolean. It has no cause, because the
 *   Axios error holds the API key.
 * @throws The Axios error, unchanged, when the condition rethrows what it received, as when it
 *   declines the retry; anything else the condition throws, unchanged.
 */
export function evaluateRetryCondition(
  config: IResolvedRetryConfig,
  error: AxiosError,
  method: string,
): boolean {
  const received = retryConditionError(error, method);
  let decision: unknown;
  try {
    decision = config.retryCondition(received);
  } catch (caught) {
    throw caught === received ? error : caught;
  }
  if (typeof decision !== 'boolean') {
    // An async condition gives a Promise, or another library's thenable. Nothing awaits it, so a
    // rejection would be unhandled, which ends the process: handle it and drop the reason.
    void Promise.allSettled([decision]);
    throw new TypeError('Invalid retry.retryCondition result: expected a boolean.');
  }
  return decision;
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
  maxDelay: 30_000,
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
  if (/^\d+$/u.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1000;
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }

  // Try parsing as HTTP-date (e.g., "Wed, 21 Oct 2015 07:28:00 GMT")
  if (!/^[A-Za-z]{3,9},?\s/u.test(trimmed)) return null;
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
      : Math.min(config.retryDelay * config.backoffMultiplier ** attemptNumber, config.maxDelay);

  // Add jitter (0-10% of the delay) to prevent thundering herd
  const jitter = Math.random() * 0.1 * exponentialDelay;

  // Apply max delay cap
  return Math.min(exponentialDelay + jitter, config.maxDelay);
}

/**
 * Resolve user-provided retry config with defaults
 *
 * @param userConfig - User-provided retry configuration or false to disable
 * @param option - The client option that holds it, which a validation error names
 * @returns Resolved configuration with all defaults applied
 */
export function resolveRetryConfig(
  userConfig: IRetryConfig | false | undefined,
  option: 'retry' | 'pdpRetry' = 'retry',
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

  validateRetryConfig(userConfig, option);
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
    retryMethods: retryMethods.map((method) => method.toUpperCase()),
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

function validateRetryConfig(config: IRetryConfig, option: string): void {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError(`Invalid ${option} configuration: use an options object or false.`);
  }
  for (const key of ['enabled', 'respectRetryAfter'] as const) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') {
      throw new TypeError(`Invalid ${option}.${key}: expected a boolean.`);
    }
  }
  if (
    config.maxRetries !== undefined &&
    (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0)
  ) {
    throw new TypeError(`Invalid ${option}.maxRetries: expected a nonnegative safe integer.`);
  }
  for (const key of ['retryDelay', 'maxDelay'] as const) {
    const value = config[key];
    if (
      value !== undefined &&
      (!Number.isFinite(value) || value < 0 || value > maximumTimerDelay)
    ) {
      throw new TypeError(
        `Invalid ${option}.${key}: expected milliseconds between 0 and ${maximumTimerDelay}.`,
      );
    }
  }
  if (
    config.backoffMultiplier !== undefined &&
    (!Number.isFinite(config.backoffMultiplier) || config.backoffMultiplier < 1)
  ) {
    throw new TypeError(
      `Invalid ${option}.backoffMultiplier: expected a finite number of at least 1.`,
    );
  }
  if (config.retryCondition !== undefined && typeof config.retryCondition !== 'function') {
    throw new TypeError(
      `Invalid ${option}.retryCondition: expected a function returning a boolean.`,
    );
  }
  if (
    config.retryMethods !== undefined &&
    (!Array.isArray(config.retryMethods) ||
      [...config.retryMethods].some(
        (method) => typeof method !== 'string' || !httpMethods.has(method.toUpperCase()),
      ))
  ) {
    throw new TypeError(`Invalid ${option}.retryMethods: expected an array of HTTP method names.`);
  }
}
