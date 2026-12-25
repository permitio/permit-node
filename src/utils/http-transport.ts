import axios, {
  type AxiosAdapter,
  type AxiosDefaults,
  AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosRequestTransformer,
  type AxiosResponse,
  type AxiosResponseTransformer,
  CanceledError,
  type InternalAxiosRequestConfig,
  isAxiosError,
} from 'axios';
import type { Logger } from 'pino';

import {
  diagnosticCallerSecrets,
  diagnosticRequestSecrets,
  diagnosticStatus,
  diagnosticUrl,
  invalidJsonError,
  recordDiagnosticSecrets,
  withoutShortValues,
} from '#src/utils/diagnostics';

import {
  calculateRetryDelay,
  evaluateRetryCondition,
  type IResolvedRetryConfig,
  isNonRetryableError,
  readRetryAfter,
} from '#src/utils/retry';

interface TransportOptions {
  caller: AxiosInstance;
  logger: Logger;
  retry: IResolvedRetryConfig;
  name: string;
  defaults?: Pick<AxiosRequestConfig, 'baseURL' | 'headers' | 'timeout'>;
  /** Rejects a 2xx answer that is not JSON. A transport without it leaves that to its caller. */
  requireJson?: boolean;
  /** The SDK's API key. A request that the SDK sends with another credential never carries it. */
  apiKey?: string;
  /**
   * The sockets that have answered this transport, with the bytes each had received by then. With
   * it, a request is sent again when it fails because such a connection was closed while idle, so
   * give it only to read-only requests.
   */
  answeredSockets?: WeakMap<object, number>;
}

/**
 * Checks that a timeout is whole milliseconds from 0 to 2147483647, the range Node timers accept.
 * Axios parseInt()s a timeout, so 0.5 became 0: no timeout on Node's native transport, or an
 * immediate one through follow-redirects.
 *
 * @internal
 * @param value - Timeout to check.
 * @returns Whether Axios sends the timeout unchanged.
 */
export function isWholeMilliseconds(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
  );
}

/** Axios's rule: a URL with a scheme, or starting with `//`, is not joined to the base URL. */
const absoluteUrl = /^(?:[a-z][a-z\d+.-]*:)?\/\//iu;

/**
 * Builds the URL a debug or retry line shows: a relative URL after the base URL it goes to, joined
 * as Axios joins them. The base URL is configuration, such as the PDP address, so short request
 * values are left in it; credentials and longer request values are removed from both parts.
 *
 * @param url - The request URL, absolute or relative.
 * @param baseURL - The base URL Axios joins a relative URL to, if any.
 * @param privacy - Secrets collected for the request.
 * @returns A bounded URL without user information, query or fragment; empty when both are absent.
 */
function loggedUrl(
  url: string | undefined,
  baseURL: string | undefined,
  privacy: ReturnType<typeof diagnosticRequestSecrets>,
): string {
  const path = url === undefined ? undefined : diagnosticUrl(url, privacy);
  if (!baseURL || (url !== undefined && absoluteUrl.test(url))) return path ?? '';
  const base = diagnosticUrl(baseURL, withoutShortValues(privacy));
  return path ? `${base.replace(/\/+$/u, '')}/${path.replace(/^\/+/u, '')}` : base;
}

function throwIfCancelled(config: InternalAxiosRequestConfig): void {
  config.cancelToken?.throwIfRequested();
  if (config.signal?.aborted) throw new CanceledError('Request canceled', config);
}

/** Waits between attempts, releasing both cancellation subscriptions on every completion. */
function waitForRetry(
  delay: number,
  configs: readonly InternalAxiosRequestConfig[],
): Promise<void> {
  for (const config of configs) throwIfCancelled(config);
  const signals = new Set(
    configs.map((config) => config.signal).filter((signal) => signal !== undefined),
  );
  const tokens = new Set(
    configs.map((config) => config.cancelToken).filter((token) => token !== undefined),
  );
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener?.('abort', cancel);
      for (const token of tokens) token.unsubscribe(cancel);
    };
    const cancel = () => {
      cleanup();
      const config = configs.find((entry) => entry.cancelToken?.reason || entry.signal?.aborted);
      reject(config?.cancelToken?.reason ?? new CanceledError('Request canceled', config));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delay);
    for (const signal of signals) signal.addEventListener?.('abort', cancel);
    for (const token of tokens) token.subscribe(cancel);
  });
}

/** Axios takes one transform, a list of them, or none. */
function transformList<T extends AxiosRequestTransformer | AxiosResponseTransformer>(
  transforms: T | T[] | undefined,
): T[] {
  if (Array.isArray(transforms)) return transforms;
  return transforms ? [transforms] : [];
}

/**
 * Whether a 2xx answer is not the JSON that every REST call expects. Only text that reached the SDK
 * as it was sent is judged: a value that the caller's own transform, interceptor or `responseType`
 * made is the caller's.
 *
 * @param response - The answer, after the caller's whole pipeline.
 * @param sent - The body before the caller's response transforms; undefined when they were
 *   replaced.
 * @param method - Upper-case request method. Only a DELETE may have an empty answer: each REST
 *   method that returns nothing is one.
 * @returns Whether the answer must be rejected.
 */
function isInvalidJson(response: AxiosResponse<unknown>, sent: unknown, method: string): boolean {
  if (typeof sent !== 'string' || response.data !== sent) return false;
  if (response.status < 200 || response.status > 299) return false;
  if (sent.trim() === '') return method !== 'DELETE';
  try {
    JSON.parse(sent);
    return false;
  } catch {
    return true;
  }
}

function clearDefaultBasicAuth(this: InternalAxiosRequestConfig, data: unknown): unknown {
  delete this.auth;
  return data;
}

/** Makes a transform that removes every header holding the API key, whoever added it. */
function withholdApiKey(apiKey: string): AxiosRequestTransformer {
  return (data: unknown, headers) => {
    for (const [name, value] of Object.entries(headers)) {
      if (String(value).includes(apiKey)) headers.delete(name);
    }
    return data;
  };
}

/**
 * Makes an adapter that removes Basic auth and what `withhold` removes, then sends the request
 * through the caller's adapter. It stays in the request's config, so it also runs when the caller's
 * instance repeats the request from that config.
 */
function withholdingAdapter(
  caller: AxiosInstance,
  withhold: AxiosRequestTransformer,
): AxiosAdapter {
  return (config) => {
    delete config.auth;
    withhold.call(config, config.data, config.headers);
    return axios.getAdapter(caller.defaults.adapter ?? axios.defaults.adapter, config)(config);
  };
}

/** Reads a Node.js request's socket and the bytes it has received, if the adapter has one. */
function socketOf(request: unknown): { socket: object; bytesRead: number } | undefined {
  if (typeof request !== 'object' || request === null || !('socket' in request)) return undefined;
  const { socket } = request;
  if (typeof socket !== 'object' || socket === null || !('bytesRead' in socket)) return undefined;
  return typeof socket.bytesRead === 'number' ? { socket, bytesRead: socket.bytesRead } : undefined;
}

/**
 * Whether a request failed, before any answer, on a connection that had answered before: the server
 * or a proxy closed it while it was idle. A new connection that is reset does not count.
 *
 * The socket is forgotten, so each one allows a single resend and the resends of a call end.
 *
 * @param error - The failure.
 * @param method - Upper-case method of the SDK's request. A caller's hook may have changed it.
 * @param answered - The sockets that have answered this transport, with the bytes received by then.
 * @returns Whether the request can be sent again.
 */
function takeStaleSocket(
  error: unknown,
  method: string,
  answered: WeakMap<object, number>,
): boolean {
  if (!isAxiosError(error) || error.response) return false;
  if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') return false;
  if ((error.config?.method ?? method).toUpperCase() !== method) return false;
  const used = socketOf(error.request);
  if (!used) return false;
  const bytesAtLastAnswer = answered.get(used.socket);
  answered.delete(used.socket);
  // Axios reports a reset part way through an answer without a response, as it does this failure.
  return used.bytesRead === bytesAtLastAnswer;
}

async function dispatch(
  options: TransportOptions,
  config: InternalAxiosRequestConfig,
): Promise<AxiosResponse> {
  // The SDK may supply serialized JSON; the caller owns applied transforms and its adapter.
  const {
    adapter: _adapter,
    transformRequest: _request,
    transformResponse: _response,
    ...requestConfig
  } = config;
  const forward: InternalAxiosRequestConfig = requestConfig;
  // The SDK's own parameters go in the URL, with those of the generated clients. In `params` they
  // would replace the caller's default ones.
  if (forward.params instanceof URLSearchParams) {
    const separator = forward.url?.includes('?') ? '&' : '?';
    forward.url = `${forward.url}${separator}${forward.params.toString()}`;
    delete forward.params;
  }
  const signal = forward.signal ?? options.caller.defaults.signal;
  const cancelToken = forward.cancelToken ?? options.caller.defaults.cancelToken;
  if (signal !== undefined) forward.signal = signal;
  if (cancelToken !== undefined) forward.cancelToken = cancelToken;
  const timeout = forward.timeout ?? options.caller.defaults.timeout;
  if (timeout !== undefined && !isWholeMilliseconds(timeout)) {
    throw new TypeError('Invalid HTTP timeout: expected whole milliseconds from 0 to 2147483647.');
  }
  // Read now: a caller may rotate a default credential, such as a refreshed token, mid-request.
  // Its default Basic auth is cleared from each attempt below, so no failure's config holds it.
  const callerCredentials = diagnosticCallerSecrets(options.caller.defaults);
  // The request body is walked on first use (a debug line, a retry warning or a failure).
  let privacy: ReturnType<typeof diagnosticRequestSecrets> | undefined;
  const requestPrivacy = () =>
    (privacy ??= diagnosticRequestSecrets({ config: forward }, callerCredentials));
  let safeUrl: string | undefined;
  // An SDK base URL, such as the PDP's, prevails over the caller's default one.
  const requestUrl = () =>
    (safeUrl ??= loggedUrl(
      forward.url,
      forward.baseURL ?? options.caller.defaults.baseURL,
      requestPrivacy(),
    ));
  const debug = options.logger.isLevelEnabled('debug');
  const started = performance.now();
  // Zero and undefined both mean no timeout.
  const timeLimit = timeout || Infinity;
  // Axios sets the method before it calls an adapter.
  const method = String(forward.method).toUpperCase();
  const { answeredSockets, apiKey, retry } = options;
  const sendsApiKey =
    apiKey === undefined || String(forward.headers.get('Authorization')).includes(apiKey);
  const withhold = sendsApiKey ? undefined : withholdApiKey(apiKey);
  if (withhold) forward.adapter = withholdingAdapter(options.caller, withhold);
  const canRetry = retry.enabled && retry.retryMethods.includes(method);
  let retries = 0;
  let cancellationConfig = forward;
  let sentBody: unknown;
  const rememberSocket = (response: AxiosResponse | undefined) => {
    const used = answeredSockets && socketOf(response?.request);
    if (used) answeredSockets.set(used.socket, used.bytesRead);
  };
  const limitToRemainingTime = () => {
    // Whole milliseconds: Axios parseInt()s the timeout, and 0 would turn it off.
    const remaining = Math.floor(timeLimit - (performance.now() - started));
    if (remaining < 1) return false;
    if (remaining !== Infinity) forward.timeout = remaining;
    return true;
  };
  const logResend = () => {
    if (!debug) return;
    options.logger.debug(
      { transport: options.name, method, url: requestUrl() },
      `Idle connection was closed, sending again: ${method} ${requestUrl()}`,
    );
  };
  const keepSentBody = (body: unknown) => {
    sentBody = body;
    return body;
  };
  try {
    while (true) {
      throwIfCancelled(forward);
      throwIfCancelled(cancellationConfig);
      // Axios applies default Basic auth after merging headers. Keep the SDK's explicit Bearer
      // token authoritative without touching caller defaults; caller hooks may still replace
      // transforms.
      forward.transformRequest = [
        ...transformList(options.caller.defaults.transformRequest),
        clearDefaultBasicAuth,
        ...(withhold ? [withhold] : []),
      ];
      if (options.requireJson) {
        sentBody = undefined;
        forward.transformResponse = [
          keepSentBody,
          ...transformList(options.caller.defaults.transformResponse),
        ];
      }
      if (debug) {
        options.logger.debug(
          { transport: options.name, method, url: requestUrl() },
          `Sending HTTP request: ${method} ${requestUrl()}`,
        );
      }
      let response: AxiosResponse;
      try {
        // Plain headers let a caller's other Axios module instance merge its live defaults.
        response = await options.caller.request({
          ...forward,
          headers: { ...forward.headers },
        });
      } catch (error) {
        throwIfCancelled(forward);
        if (isAxiosError(error) && error.config) cancellationConfig = error.config;
        throwIfCancelled(cancellationConfig);
        if (isAxiosError(error)) rememberSocket(error.response);
        if (
          answeredSockets &&
          takeStaleSocket(error, method, answeredSockets) &&
          limitToRemainingTime()
        ) {
          logResend();
          continue;
        }
        if (
          !canRetry ||
          retries >= retry.maxRetries ||
          !isAxiosError(error) ||
          !retry.retryMethods.includes((error.config?.method ?? method).toUpperCase()) ||
          isNonRetryableError(error)
        ) {
          throw error;
        }
        if (!evaluateRetryCondition(retry, error, method)) throw error;
        const delay = calculateRetryDelay(retries, retry, readRetryAfter(error));
        if (delay === null) throw error;
        if (performance.now() - started + delay >= timeLimit) throw error;
        retries += 1;
        const status = diagnosticStatus(error.response?.status);
        options.logger.warn(
          {
            transport: options.name,
            method,
            url: requestUrl(),
            retry: retries,
            status,
          },
          `[${options.name}] Request failed (${status ?? 'network error'}), ` +
            `retry ${retries}/${retry.maxRetries}: ${method} ${requestUrl()}`,
        );
        await waitForRetry(delay, [forward, cancellationConfig]);
        throwIfCancelled(cancellationConfig);
        if (!limitToRemainingTime()) throw error;
        continue;
      }
      rememberSocket(response);
      if (debug) {
        const status = diagnosticStatus(response.status);
        options.logger.debug(
          {
            transport: options.name,
            method,
            url: requestUrl(),
            status,
          },
          `Received HTTP response: ${method} ${requestUrl()}, status: ${status ?? 'unknown'}`,
        );
      }
      // The SDK reports an accepted response with an unexpected status or body as an error.
      recordDiagnosticSecrets(response, callerCredentials);
      recordDiagnosticSecrets(response, diagnosticCallerSecrets(options.caller.defaults));
      if (options.requireJson && isInvalidJson(response, sentBody, method)) {
        throw invalidJsonError(response);
      }
      return response;
    }
  } catch (error) {
    // Axios itself rejects the answer when the caller turned its silentJSONParsing option off.
    const failure =
      options.requireJson &&
      isAxiosError(error) &&
      error.code === AxiosError.ERR_BAD_RESPONSE &&
      error.response &&
      isInvalidJson(error.response, sentBody, method)
        ? invalidJsonError(error.response)
        : error;
    recordDiagnosticSecrets(failure, requestPrivacy());
    // A retry sends the caller's defaults as they are then, so the current ones are kept out too.
    recordDiagnosticSecrets(failure, diagnosticCallerSecrets(options.caller.defaults));
    throw failure;
  }
}

/**
 * Creates a private SDK facade without registering anything on the caller's Axios instance.
 *
 * @param options - Caller transport, SDK retry/logging policy and explicit routing defaults.
 * @returns An SDK-owned instance delegating each attempt through the caller's live pipeline.
 */
export function createOwnedTransport(options: TransportOptions): AxiosInstance {
  const client = axios.create();
  const defaults: AxiosDefaults = {
    allowAbsoluteUrls: true,
    adapter: (config) => dispatch(options, config),
    transformRequest: [],
    transformResponse: [],
    headers: { common: {}, delete: {}, get: {}, head: {}, post: {}, put: {}, patch: {} },
  };
  // Axios binds request() to this original defaults object. Clear only our new facade's
  // inherited defaults so an implicit timeout:0 or transform cannot mask caller defaults.
  for (const key of Object.keys(client.defaults)) Reflect.deleteProperty(client.defaults, key);
  Object.assign(client.defaults, defaults, options.defaults);
  return client;
}
