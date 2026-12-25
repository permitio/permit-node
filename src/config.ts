import globalAxios, { type AxiosInstance } from 'axios';
import { inspect } from 'node:util';
import { ApiContext, snapshotApiContext } from '#src/api/context';
import { isWholeMilliseconds } from '#src/utils/http-transport';
import { type IRetryConfig, resolveRetryConfig } from '#src/utils/retry';

export type FactsSyncTimeoutPolicy = 'ignore' | 'fail';

const REDACTED = '[REDACTED]';

export interface ILoggerConfig {
  /**
   * Sets the log level configured for the Permit SDK Logger.
   */
  level: string;

  /**
   * Sets the label configured for logs emitted by the Permit SDK Logger.
   */
  label: string;

  /**
   * Sets whether the SDK log output should be in JSON format.
   */
  json: boolean;
}

export interface IMultiTenancyConfig {
  /**
   * the key of the default tenant to be used if {@link useDefaultTenantIfEmpty} is set.
   */
  defaultTenant: string;

  /**
   * whether or not the SDK should automatically associate a resource with the {@link defaultTenant}
   * if the resource provided in permit.check() was not associated with a tenant (i.e: undefined
   * tenant).
   */
  useDefaultTenantIfEmpty: boolean;
}

export interface IPermitConfig {
  /**
   * The token (API Key) used for authorization against the PDP and the Permit REST API.
   * `permit.api.organizations` and `permit.api.members` also take the access token of a member who
   * is signed in to the Permit dashboard. Check first that the member has one: if the option is
   * undefined, the client uses `PERMIT_API_KEY` instead.
   *
   * Only `util.inspect()` and `JSON.stringify()` of the SDK's configuration render it as
   * `[REDACTED]`. Other paths read the enumerable property and expose the key: a spread copy,
   * `Object.entries()`, `console.table()`, `structuredClone()` of a copy without the Axios
   * instances, and passing the configuration to pino as a merge object
   * (`logger.info(permit.config)`) or as child bindings.
   * The `[REDACTED]` placeholder itself, as a JSON copy of the configuration carries, is rejected
   * at construction with a `TypeError`.
   */
  readonly token: string;

  /**
   * Configures the absolute HTTP(S) PDP base URL. It starts with `http://` or `https://` (any
   * case) and has no whitespace, control character, backslash, query or fragment component.
   *
   * A user name or password in it is sent as Basic auth in place of the API key, so a PDP answers
   * 401. Only `useOpa` checks can use one, for an OPA server behind Basic auth.
   *
   * Each permission check or query sent to it has an `X-Request-ID` header: a new UUID for each
   * call, kept when the SDK retries that call. An ID in the default headers of
   * {@link pdpAxiosInstance}, or without one in the global Axios defaults when the client is
   * created, is sent with every call instead.
   */
  readonly pdp: string;

  /**
   * Configures the absolute HTTP(S) REST base URL. It starts with `http://` or `https://` (any
   * case) and has no whitespace, control character, backslash, query or fragment component.
   *
   * A user name or password in it is sent as Basic auth in place of the API key, so REST calls
   * fail with 401. The SDK logs a warning when such a client is created.
   */
  readonly apiUrl: string;

  /**
   * the logger configuration used by the SDK, @see {@link ILoggerConfig}
   */
  readonly log: Readonly<ILoggerConfig>;

  /**
   * @see: {@link IMultiTenancyConfig}
   */
  readonly multiTenancy: Readonly<IMultiTenancyConfig>;

  /**
   * PDP/OPA request timeout in whole milliseconds from 0 to 2147483647; 0 disables it. A fraction
   * such as 0.5 throws a `TypeError`, since Axios would truncate it. REST and Elements use
   * {@link apiTimeout} instead. When retries are enabled,
   * failed attempts and backoff consume one shared timeout budget. Each retry receives
   * the remaining Axios timeout. Caller adapters must honor it; arbitrary caller hooks
   * are not interrupted. When omitted, supplied transport timeout defaults are preserved.
   */
  readonly timeout: number | undefined;

  /**
   * Timeout of REST, Elements and proxied facts requests, in whole milliseconds from 0 to
   * 2147483647; 0 disables it. It limits how long a request waits for its answer, and then for more
   * of the answer, with the shared retry budget of {@link timeout}. It replaces the default timeout
   * of a supplied `axiosInstance`. When omitted, that default applies, and without one there is no
   * limit.
   *
   * Keep every facts wait shorter: `factsSyncTimeout` and `waitForSync()` count in seconds, and
   * without either the PDP waits up to 10 seconds by default. When the request times out first, the
   * call throws, although the write can be done.
   */
  readonly apiTimeout?: number | undefined;

  /**
   * whether or not permit.check() will throw on error, or return a default denied decision.
   */
  readonly throwOnError: boolean | undefined;

  /**
   * represents the current API key authorization level.
   * @see {@link ApiContext}
   */
  readonly apiContext: ApiContext;

  /**
   * an optional custom axios instance, to control the behavior of the HTTP client
   * used to connect to the Permit REST API.
   *
   * This instance applies to REST and Elements only. The SDK delegates each attempt
   * through its current adapters, transforms and interceptors without changing defaults
   * or installing handlers. SDK routes and Bearer tokens override transport defaults.
   * SDK requests explicitly set allowAbsoluteUrls:true so caller base URLs cannot prefix
   * an SDK destination. Direct caller requests retain the caller's own setting.
   * SDK retry/logging policies stay private; caller-owned retries and redirects remain
   * the caller's responsibility. PDP and OPA calls have their own options, but facts calls sent
   * through the PDP with `proxyFactsViaPdp` use this instance.
   *
   * @see https://axios-http.com/docs/instance
   * @see https://axios-http.com/docs/req_config
   */
  readonly axiosInstance: AxiosInstance;
  /**
   * Create facts via the PDP API instead of using the default Permit REST API. This needs a
   * container PDP: the cloud PDP does not serve the facts routes.
   */
  readonly proxyFactsViaPdp: boolean;
  /**
   * The amount of time in seconds to wait for facts to be available
   * in the PDP cache before returning the response. 0 does not wait; null sends no timeout, so
   * the PDP uses its own, 10 seconds unless it is configured otherwise. `waitForSync()` names the
   * writes that wait. Keep it shorter than {@link apiTimeout}, which is in milliseconds.
   */
  readonly factsSyncTimeout: number | null;
  /**
   * Controls what happens when the facts synchronization timeout is reached during proxy requests
   * to the PDP.
   * - 'ignore': Respond immediately when data update did not apply within the timeout period
   * - 'fail': Respond with 424 status code when data update did not apply within the timeout period
   */
  readonly factsSyncTimeoutPolicy: FactsSyncTimeoutPolicy | null;
  /**
   * An optional custom axios instance for the PDP, such as one with a proxy, a private CA, an agent
   * or interceptors. It serves `check()` and every other query to the PDP, but not `useOpa` checks,
   * which use {@link opaAxiosInstance}, nor facts calls sent through the PDP, which use
   * {@link axiosInstance}. When omitted, the SDK uses an internal instance.
   *
   * Its defaults and interceptors remain unchanged. SDK routing, headers and retry policy
   * are applied privately; intentional caller hooks still run for each attempt. {@link timeout} or
   * the timeout of a call replaces its default timeout.
   *
   * @see https://axios-http.com/docs/instance
   * @see https://axios-http.com/docs/req_config
   */
  readonly pdpAxiosInstance?: AxiosInstance;
  /**
   * an optional custom axios instance for OPA, to control the behavior of the HTTP
   * client used to connect to OPA. This applies to OPA calls only and is separate
   * from `axiosInstance` (REST API) and `pdpAxiosInstance` (PDP).
   * Its defaults and interceptors remain unchanged. SDK routing, headers and retry policy
   * are applied privately; intentional caller hooks still run for each attempt.
   *
   * @see https://axios-http.com/docs/instance
   * @see https://axios-http.com/docs/req_config
   */
  readonly opaAxiosInstance?: AxiosInstance;

  /**
   * Configuration for automatic retry of failed requests.
   * Retries are opt-in: when omitted or set to false, retries are disabled.
   * Providing a config object enables them (3 retries with exponential backoff
   * by default).
   *
   * @see {@link IRetryConfig}
   */
  readonly retry?: Readonly<IRetryConfig> | false;

  /**
   * Optional separate retry configuration for PDP (enforcement) calls.
   * If not provided, uses the main `retry` configuration.
   * Set to false to disable retries for PDP calls only. A query that fails because the server had
   * closed its idle connection is sent again in any case; that is not a retry.
   *
   * @see {@link IRetryConfig}
   */
  readonly pdpRetry?: Readonly<IRetryConfig> | false;
}

/** Nested constructor options: a field that is omitted or `undefined` keeps its default. */
type OptionalFields<T> = { [K in keyof T]?: T[K] | undefined };

/**
 * Constructor options. An omitted or `undefined` option uses its environment variable or SDK
 * default. The constructor checks the effective values and throws `TypeError` for an invalid one,
 * without echoing it. Supplied clients and callbacks retain their complete public types.
 */
export interface IPermitOptions {
  /**
   * API key; defaults to `PERMIT_API_KEY`. It must be nonempty, contain no whitespace or control
   * characters, and not be the `[REDACTED]` placeholder. See {@link IPermitConfig.token}.
   */
  token?: string | undefined;
  /**
   * PDP base URL; defaults to `PERMIT_PDP_URL`, then `http://localhost:7766`.
   * {@link IPermitConfig.pdp} gives the accepted form.
   */
  pdp?: string | undefined;
  /**
   * REST API base URL; defaults to `PERMIT_API_URL`, then `https://api.permit.io`.
   * {@link IPermitConfig.apiUrl} gives the accepted form.
   */
  apiUrl?: string | undefined;
  /**
   * Logger settings. `level` is fatal, error, warn, info, debug, trace or silent, and defaults to
   * `PERMIT_LOG_LEVEL`, then `warn`. `label` defaults to `PERMIT_LOG_LABEL`, then `Permit.io`.
   * `json` defaults to `true`; `PERMIT_LOG_JSON=false` selects pretty text.
   */
  log?: OptionalFields<ILoggerConfig> | undefined;
  /**
   * Tenant settings. `defaultTenant` is a nonempty tenant key, `default` unless set;
   * `useDefaultTenantIfEmpty` defaults to `true`.
   */
  multiTenancy?: OptionalFields<IMultiTenancyConfig> | undefined;
  /** PDP/OPA request timeout in whole milliseconds; see {@link IPermitConfig.timeout}. */
  timeout?: number | undefined;
  /**
   * Timeout of REST, Elements and proxied facts requests in whole milliseconds; defaults to
   * `PERMIT_API_TIMEOUT`, then to the timeout of `axiosInstance`. See
   * {@link IPermitConfig.apiTimeout}.
   */
  apiTimeout?: number | undefined;
  /** Whether `permit.check()` throws on PDP errors (`true`, the default) or returns a denial. */
  throwOnError?: boolean | undefined;
  /** Initial permissions and selection are copied; edit permit.config.apiContext afterward. */
  apiContext?: ApiContext | undefined;
  /**
   * An instance from `axios.create()` for REST and Elements requests; see
   * {@link IPermitConfig.axiosInstance}.
   */
  axiosInstance?: AxiosInstance | undefined;
  /**
   * Whether facts calls go through the PDP; defaults to `false`. See
   * {@link IPermitConfig.proxyFactsViaPdp}.
   */
  proxyFactsViaPdp?: boolean | undefined;
  /**
   * Seconds a proxied facts write waits for the PDP cache: a finite number of at least 0, or
   * `null` (the default) to send no timeout.
   */
  factsSyncTimeout?: number | null | undefined;
  /** `ignore`, `fail` or `null`; see {@link IPermitConfig.factsSyncTimeoutPolicy}. */
  factsSyncTimeoutPolicy?: FactsSyncTimeoutPolicy | null | undefined;
  /**
   * An instance from `axios.create()` for PDP requests; see
   * {@link IPermitConfig.pdpAxiosInstance}.
   */
  pdpAxiosInstance?: AxiosInstance | undefined;
  /**
   * An instance from `axios.create()` for OPA requests; see
   * {@link IPermitConfig.opaAxiosInstance}.
   */
  opaAxiosInstance?: AxiosInstance | undefined;
  /** Retry settings; retries are off unless set. See {@link IPermitConfig.retry}. */
  retry?: IRetryConfig | false | undefined;
  /** Retry settings for PDP calls only; see {@link IPermitConfig.pdpRetry}. */
  pdpRetry?: IRetryConfig | false | undefined;
}

/**
 * Reads PERMIT_LOG_JSON, ignoring letter case and surrounding whitespace. Only `false` selects
 * pretty output: `true`, an unset variable and unrecognized values all keep the JSON default.
 */
function logJsonFromEnv(): boolean {
  return process.env['PERMIT_LOG_JSON']?.trim().toLowerCase() !== 'false';
}

/**
 * Reads PERMIT_API_TIMEOUT, ignoring surrounding whitespace. Anything but decimal digits gives NaN,
 * which the validation rejects: an empty value must not read as 0, which turns the timeout off.
 */
function apiTimeoutFromEnv(): number | undefined {
  const value = process.env['PERMIT_API_TIMEOUT']?.trim();
  if (value === undefined) return undefined;
  return /^\d+$/u.test(value) ? Number(value) : NaN;
}

/**
 * A factory for the Permit SDK configuration
 */
export const ConfigFactory = {
  /**
   * Builds the Permit SDK configuration from the values provided by the SDK user
   * and from the default SDK configuration when no specific values are set.
   *
   * @param options - Constructor options, using environment/default values when omitted.
   * @returns Frozen SDK-owned settings with a mutable SDK-owned API context.
   * @throws TypeError When an effective option is invalid, including a `[REDACTED]` token or a
   * fractional `timeout` or `apiTimeout`; errors never echo caller values.
   */
  build(options: IPermitOptions = {}): IPermitConfig {
    objectOption(options, 'options');
    if (options.log !== undefined) objectOption(options.log, 'log');
    if (options.multiTenancy !== undefined) objectOption(options.multiTenancy, 'multiTenancy');
    const defaults = defaultSettings();
    const apiTimeout = options.apiTimeout === undefined ? defaults.apiTimeout : options.apiTimeout;
    const settings = {
      token: options.token ?? defaults.token,
      pdp: options.pdp ?? defaults.pdp,
      apiUrl: options.apiUrl ?? defaults.apiUrl,
      log: { ...defaults.log, ...definedEntries<ILoggerConfig>(options.log) },
      multiTenancy: {
        ...defaults.multiTenancy,
        ...definedEntries<IMultiTenancyConfig>(options.multiTenancy),
      },
      timeout: options.timeout,
      throwOnError: options.throwOnError ?? defaults.throwOnError,
      proxyFactsViaPdp: options.proxyFactsViaPdp ?? defaults.proxyFactsViaPdp,
      factsSyncTimeout: options.factsSyncTimeout ?? defaults.factsSyncTimeout,
      factsSyncTimeoutPolicy: options.factsSyncTimeoutPolicy ?? defaults.factsSyncTimeoutPolicy,
    };
    // Check the supplied values as well as the effective defaults, so null cannot hide behind ??.
    for (const key of ['token', 'pdp', 'apiUrl'] as const) {
      if (options[key] !== undefined) stringOption(options[key], key, true);
    }
    stringOption(settings.token, 'token', true);
    if (/[\s\p{Cc}]/u.test(settings.token)) {
      throw new TypeError(
        'Invalid token: API keys must not contain whitespace or control characters.',
      );
    }
    if (settings.token === REDACTED) {
      throw new TypeError('Invalid token: a redacted placeholder was passed; pass the API key.');
    }
    urlOption(settings.pdp, 'pdp');
    urlOption(settings.apiUrl, 'apiUrl');
    stringOption(settings.log.level, 'log.level', true);
    if (
      !['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(settings.log.level)
    ) {
      throw new TypeError(
        'Invalid log.level: use fatal, error, warn, info, debug, trace or silent.',
      );
    }
    stringOption(settings.log.label, 'log.label', false);
    booleanOption(settings.log.json, 'log.json');
    stringOption(settings.multiTenancy.defaultTenant, 'multiTenancy.defaultTenant', true);
    booleanOption(
      settings.multiTenancy.useDefaultTenantIfEmpty,
      'multiTenancy.useDefaultTenantIfEmpty',
    );
    for (const key of ['throwOnError', 'proxyFactsViaPdp'] as const) {
      if (options[key] !== undefined) booleanOption(options[key], key);
      booleanOption(settings[key], key);
    }
    if (settings.timeout !== undefined && !isWholeMilliseconds(settings.timeout)) {
      throw new TypeError('Invalid timeout: expected whole milliseconds from 0 to 2147483647.');
    }
    if (apiTimeout !== undefined && !isWholeMilliseconds(apiTimeout)) {
      throw new TypeError('Invalid apiTimeout: expected whole milliseconds from 0 to 2147483647.');
    }
    if (settings.factsSyncTimeout !== null) {
      nonnegativeOption(settings.factsSyncTimeout, 'factsSyncTimeout');
    }
    if (
      settings.factsSyncTimeoutPolicy !== null &&
      !['ignore', 'fail'].includes(settings.factsSyncTimeoutPolicy)
    ) {
      throw new TypeError('Invalid factsSyncTimeoutPolicy: use ignore, fail or null.');
    }
    if (options.axiosInstance !== undefined) axiosOption(options.axiosInstance, 'axiosInstance');
    if (options.pdpAxiosInstance !== undefined) {
      axiosOption(options.pdpAxiosInstance, 'pdpAxiosInstance');
    }
    if (options.opaAxiosInstance !== undefined) {
      axiosOption(options.opaAxiosInstance, 'opaAxiosInstance');
    }
    const retry = snapshotRetry(options.retry, 'retry');
    const pdpRetry = snapshotRetry(options.pdpRetry, 'pdpRetry');
    const apiContext =
      options.apiContext === undefined ? new ApiContext() : snapshotApiContext(options.apiContext);
    return Object.freeze(
      withRedactedField(
        {
          ...settings,
          ...(apiTimeout !== undefined && { apiTimeout }),
          log: Object.freeze(settings.log),
          multiTenancy: Object.freeze(settings.multiTenancy),
          apiContext,
          axiosInstance: options.axiosInstance ?? globalAxios.create(),
          ...(options.pdpAxiosInstance !== undefined && {
            pdpAxiosInstance: options.pdpAxiosInstance,
          }),
          ...(options.opaAxiosInstance !== undefined && {
            opaAxiosInstance: options.opaAxiosInstance,
          }),
          ...(retry !== undefined && { retry }),
          ...(pdpRetry !== undefined && { pdpRetry }),
        },
        'token',
      ),
    );
  },
};

/**
 * Makes `util.inspect()` and `JSON.stringify()` render an SDK-held object with one credential
 * field replaced by `[REDACTED]`, including `inspect()` with `showHidden`.
 *
 * The field stays an ordinary enumerable property, so `permit.config.token` reads it and
 * `new Permit({ ...permit.config, pdp })` still carries the token into a new client; a hidden
 * token would make that copy fall back to `PERMIT_API_KEY`. The two renderers are
 * non-enumerable, so a spread copy is a plain object.
 *
 * @internal
 * @param target - Object owned by the SDK, before it is frozen.
 * @param field - Name of the credential field.
 * @returns The same object.
 */
export function withRedactedField<T extends object>(target: T, field: keyof T & string): T {
  function redacted(this: T): Record<string, unknown> {
    return { ...this, [field]: REDACTED };
  }
  return Object.defineProperties(target, {
    toJSON: { value: redacted },
    [inspect.custom]: { value: redacted },
  });
}

function defaultSettings() {
  return {
    token: process.env['PERMIT_API_KEY'] ?? '',
    pdp: process.env['PERMIT_PDP_URL'] ?? 'http://localhost:7766',
    apiUrl: process.env['PERMIT_API_URL'] ?? 'https://api.permit.io',
    log: {
      level: process.env['PERMIT_LOG_LEVEL'] ?? 'warn',
      label: process.env['PERMIT_LOG_LABEL'] ?? 'Permit.io',
      json: logJsonFromEnv(),
    },
    multiTenancy: { defaultTenant: 'default', useDefaultTenantIfEmpty: true },
    timeout: undefined,
    apiTimeout: apiTimeoutFromEnv(),
    throwOnError: true,
    proxyFactsViaPdp: false,
    factsSyncTimeout: null,
    factsSyncTimeoutPolicy: null,
  };
}

// A nested option left `undefined` keeps its default, as a top-level one does (`??`) and as
// 2.x's merge did. `null` is kept, so validation still rejects it.
function definedEntries<T extends object>(value: OptionalFields<T> | undefined): Partial<T> {
  if (value === undefined) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
}

function objectOption(value: unknown, name: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Invalid ${name}: expected an options object.`);
  }
}

function stringOption(value: unknown, name: string, nonempty: boolean): void {
  if (typeof value !== 'string' || (nonempty && value.trim().length === 0)) {
    throw new TypeError(`Invalid ${name}: expected ${nonempty ? 'a nonempty' : 'a'} string.`);
  }
}

function booleanOption(value: unknown, name: string): void {
  if (typeof value !== 'boolean') throw new TypeError(`Invalid ${name}: expected a boolean.`);
}

/**
 * Checks that an option is a finite nonnegative number.
 *
 * @internal
 * @param value - The value given for the option.
 * @param name - The option name the error message uses.
 * @throws TypeError When the value is not a finite nonnegative number.
 */
export function nonnegativeOption(value: unknown, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Invalid ${name}: expected a finite nonnegative number.`);
  }
}

function urlOption(value: string, name: string): void {
  // The URL parser also accepts `http:/host`, `http:\\host` and `https:host`, which Axios refuses
  // to send (`missing "//" after protocol`), and reads any backslash as `/`. Require a literal
  // `//` after the scheme and no backslash, so the URL sent is the one configured.
  if (
    /^https?:\/\//iu.test(value) &&
    URL.canParse(value) &&
    !/[\s\p{Cc}]/u.test(value) &&
    !/[\\?#]/u.test(value)
  ) {
    return;
  }
  throw new TypeError(
    `Invalid ${name}: expected a valid http:// or https:// URL without whitespace, ` +
      'control characters, backslashes, query or fragment.',
  );
}

function axiosOption(value: unknown, name: string): void {
  if (typeof value === 'function') {
    const methods = [
      'request',
      'getUri',
      'get',
      'delete',
      'head',
      'options',
      'post',
      'put',
      'patch',
      'postForm',
      'putForm',
      'patchForm',
    ];
    const defaults: unknown = Reflect.get(value, 'defaults');
    const interceptors: unknown = Reflect.get(value, 'interceptors');
    if (
      methods.every((method) => typeof Reflect.get(value, method) === 'function') &&
      defaults !== null &&
      typeof defaults === 'object' &&
      interceptors !== null &&
      typeof interceptors === 'object' &&
      ['request', 'response'].every((kind) => {
        const manager: unknown = Reflect.get(interceptors, kind);
        return (
          manager !== null &&
          typeof manager === 'object' &&
          ['use', 'eject', 'clear'].every(
            (method) => typeof Reflect.get(manager, method) === 'function',
          )
        );
      })
    ) {
      return;
    }
  }
  throw new TypeError(
    `Invalid ${name}: expected a complete Axios instance created with axios.create().`,
  );
}

function snapshotRetry(
  value: IRetryConfig | false | undefined,
  option: 'retry' | 'pdpRetry',
): Readonly<IRetryConfig> | false | undefined {
  resolveRetryConfig(value, option);
  if (value === false || value === undefined) return value;
  return Object.freeze({
    ...value,
    ...(value.retryMethods !== undefined && {
      retryMethods: Object.freeze([...value.retryMethods]),
    }),
  });
}
