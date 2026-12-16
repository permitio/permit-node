import axios, { type AxiosError, type AxiosResponse } from 'axios';
import type { Logger } from 'pino';

import {
  type FactsSyncTimeoutPolicy,
  type IPermitConfig,
  nonnegativeOption,
  withRedactedField,
} from '#src/config';
import { APIKeysApi, Configuration, type ConfigurationParameters } from '#src/openapi/index';
import { BASE_PATH, RequiredError } from '#src/openapi/base';
import { SDK_VERSION } from '#src/version';

import {
  type ApiValidationIssue,
  diagnosticApiError,
  diagnosticAxiosError,
  diagnosticCause,
  diagnosticErrorDetails,
  diagnosticErrorSecrets,
  diagnosticMessage,
  diagnosticMetadata,
  diagnosticRequestSecrets,
  diagnosticSummary,
  diagnosticText,
} from '#src/utils/diagnostics';

import {
  API_ACCESS_LEVELS,
  ApiContextLevel,
  ApiKeyLevel,
  initializeApiContext,
  PermitContextError,
} from '#src/api/context';

/**
 * Builds a generated-client configuration that `util.inspect()` and `JSON.stringify()` render
 * with its access token replaced by `[REDACTED]`.
 *
 * @internal
 * @param parameters - Generated-client configuration parameters.
 * @returns The configuration.
 */
export function sdkConfiguration(parameters: ConfigurationParameters): Configuration {
  return withRedactedField(new Configuration(parameters), 'accessToken');
}

export interface FormattedAxiosError {
  code?: string | undefined;
  message: string;
  error?: unknown;
  status?: number | undefined;
}

/**
 * A REST or Elements call that failed: the API refused it, no answer arrived, or the answer was not
 * valid JSON. Match it with `instanceof`, or by its `name` across module formats.
 *
 * `errorCode`, `errorId`, `title`, `supportLink`, `additionalInfo` and `validationErrors` are what
 * the API's answer says; each is undefined when the answer does not have it. When the body has a
 * `detail` text and no code, `errorCode` is `NOT_FOUND` for a 404 and `DUPLICATE_ENTITY` for a 409,
 * except for a 404 that only says `Not Found`, as for a route that does not exist. When the body
 * has no ID, `errorId` is the `X-Request-ID` response header. Known credentials and request values
 * are removed from these fields, as from the message, and read `[REDACTED]`. Together they hold at
 * most 2048 characters of text; a longer text reads `[REDACTED]` too.
 */
export class PermitApiError extends Error {
  /** Detached, bounded copy of the failed Axios request. */
  public readonly originalError: AxiosError<unknown>;
  /**
   * HTTP status of the answer. `undefined` means that no answer arrived: the request was not sent,
   * could not connect, timed out or was cancelled, so a write may or may not have been done. It is
   * also undefined when an interceptor or a transform of your own `axiosInstance` throws an error
   * that has no HTTP response.
   */
  public readonly status: number | undefined;
  /**
   * Axios or transport code, such as `ERR_BAD_REQUEST` for every 4xx answer or `ECONNREFUSED`. The
   * API's own code is {@link errorCode}.
   */
  public readonly code: string | undefined;
  /**
   * The API's code for the failure, such as `NOT_FOUND`. Compare it with {@link ApiErrorCode}; the
   * API may also send a code that is newer than this SDK.
   */
  public readonly errorCode?: string | undefined;
  /** The API's ID of this failure, to quote to Permit support. */
  public readonly errorId?: string | undefined;
  /** Where the API says to get help with the failure, without a query string or fragment. */
  public readonly supportLink?: string | undefined;
  /**
   * The API's short summary of the failure. It can name an object of your environment, so the
   * error's JSON form and logs leave it out.
   */
  declare public readonly title?: string | undefined;
  /**
   * More about the failure, in a shape that depends on {@link errorCode}. It is bounded, and can
   * name objects and fields of your environment, so the error's JSON form and logs leave it out.
   */
  declare public readonly additionalInfo?: unknown;
  /**
   * The first fields that the API refused in a request it could not validate, at most 8. The
   * refused values are not included. A location can hold an object key of the request, such as an
   * attribute name, so the error's JSON form and logs leave this out.
   */
  declare public readonly validationErrors?: readonly ApiValidationIssue[] | undefined;

  /**
   * Creates a named REST failure from a detached, bounded request-error snapshot.
   *
   * @param message - Description of the failure, sanitized against request credentials and data.
   * @param originalError - Failed Axios request. Its raw response body is not retained after
   *   redaction.
   */
  constructor(message: string, originalError: AxiosError<unknown>) {
    const snapshot = diagnosticApiError(originalError);
    super(diagnosticText(message || snapshot.message, diagnosticRequestSecrets(originalError)), {
      cause: diagnosticCause(snapshot),
    });
    this.name = 'PermitApiError';
    this.originalError = snapshot;
    this.status = snapshot.status;
    this.code = snapshot.code;
    const details = diagnosticErrorDetails(snapshot);
    this.errorCode = details.errorCode;
    this.errorId = details.errorId;
    this.supportLink = details.supportLink;
  }

  public get formattedAxiosError(): FormattedAxiosError {
    return {
      code: this.code,
      message: this.message,
      error: this.originalError.response?.data,
      status: this.status,
    };
  }

  /** Underlying socket/request objects are never retained on public errors. */
  public get request(): undefined {
    // TypeScript rejects a getter without a return, and no-useless-return rejects a bare one.
    // oxlint-disable-next-line unicorn/no-useless-undefined
    return undefined;
  }

  /** Bounded response diagnostics; private fields are omitted and the resulting body is unknown. */
  public get response(): AxiosResponse<unknown> | undefined {
    return this.originalError.response;
  }
}

// Accessors on the prototype, so JSON, loggers and lists of own properties do not show the values.
// The setter lets an application set a property of the same name on the error, as before 3.1.
for (const name of ['title', 'additionalInfo', 'validationErrors'] as const) {
  Object.defineProperty(PermitApiError.prototype, name, {
    configurable: true,
    get(this: PermitApiError) {
      return diagnosticErrorDetails(this.originalError)[name];
    },
    set(this: PermitApiError, value: unknown) {
      Object.defineProperty(this, name, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      });
    },
  });
}

export interface IPagination {
  /**
   * the page number to fetch (default: 1)
   */
  page?: number;
  /**
   * how many items to fetch per page (default: 100)
   */
  perPage?: number;
}

export interface IPaginationExtended {
  /**
   * the page number to fetch (default: 1)
   */
  page?: number;
  /**
   * how many items to fetch per page (default: 100)
   */
  perPage?: number;
  /**
   * whether to return the counted page, with the total item and page counts, instead of the rows
   * (default: false)
   */
  includeTotalCount?: boolean;
}

/**
 * The list() result for its `includeTotalCount` flag: `Y` (the counted page) for a literal `true`,
 * `Z` (the rows) when the flag is absent or `false`, and `Y | Z` for a runtime or optional boolean.
 */
export type ReturnPaginationType<T extends IPaginationExtended, Y, Z> = T extends unknown
  ? ('includeTotalCount' extends keyof T ? T['includeTotalCount'] : false) extends infer Counts
    ? Counts extends true
      ? Y
      : Z
    : never
  : never;

const FACTS_UNAVAILABLE =
  'The /v2/facts routes are unavailable on this PDP (status 404). proxyFactsViaPdp needs a ' +
  'compatible Permit container PDP; the cloud PDP does not serve these routes. Point pdp at a ' +
  'container PDP, or turn proxyFactsViaPdp off to send facts to the Permit REST API.';

/**
 * Whether the PDP answered a proxied facts request with 404 and an empty body, as the cloud PDP
 * answers a route it does not serve. A 404 from a container PDP has a body, and so does the REST
 * API's 404 that it passes on, such as for a user that does not exist.
 */
function isFactsRouteUnavailable(error: unknown, config: IPermitConfig): boolean {
  return (
    config.proxyFactsViaPdp &&
    axios.isAxiosError<unknown>(error) &&
    error.response?.status === 404 &&
    error.response.data === '' &&
    error.config?.url?.startsWith(`${config.pdp}/v2/facts/`) === true
  );
}

export abstract class BasePermitApi {
  protected openapiClientConfig: Configuration;
  private scopeApi: APIKeysApi;

  constructor(
    protected config: IPermitConfig,
    protected logger: Logger,
  ) {
    this.openapiClientConfig = sdkConfiguration({
      basePath: `${this.config.apiUrl}`,
      accessToken: this.config.token,
      baseOptions: {
        headers: {
          'X-Permit-SDK-Version': `node:${SDK_VERSION}`,
        },
      },
    });
    this.scopeApi = new APIKeysApi(this.openapiClientConfig, BASE_PATH, this.config.axiosInstance);
  }

  /**
   * Sets the API context and permitted access level based on the API key scope.
   */
  private async setContextFromApiKey(): Promise<void> {
    return initializeApiContext(this.config.apiContext, async () => {
      try {
        this.logger.debug('Fetching api key scope');
        const response = await this.scopeApi.getApiKeyScope();
        return response.data;
      } catch (error) {
        const cause = axios.isAxiosError<unknown>(error)
          ? diagnosticAxiosError(error, [this.config.token])
          : diagnosticCause(error, [this.config.token]);
        // A withheld description reads as its transport code, not a second guidance sentence.
        const summary = diagnosticSummary(
          error,
          diagnosticErrorSecrets(error, [this.config.token]),
        );
        const failure = new PermitContextError(
          'Could not fetch the API key scope; check connectivity and API key access. ' +
            `Cause: ${summary}`,
          { cause },
        );
        this.logger.error(
          { err: failure, operation: 'getApiKeyScope' },
          'permit.api.getApiKeyScope() failed',
        );
        throw failure;
      }
    });
  }

  /**
   * Ensure that the API Key has the necessary permissions to successfully call the API endpoint.
   * Note that this check is not foolproof, and the API may still throw 401.
   * @param requiredAccessLevel The required API Key Access level for the endpoint.
   * @throws PermitContextError If the currently set API key access level does not match the
   *   required access level.
   */
  public async ensureAccessLevel(requiredAccessLevel: ApiKeyLevel): Promise<void> {
    // should only happen once in the lifetime of the SDK
    if (
      this.config.apiContext.contextLevel === ApiContextLevel.WAIT_FOR_INIT ||
      this.config.apiContext.permittedAccessLevel === ApiKeyLevel.WAIT_FOR_INIT
    ) {
      await this.setContextFromApiKey();
    }

    if (
      API_ACCESS_LEVELS.indexOf(requiredAccessLevel) <
      API_ACCESS_LEVELS.indexOf(this.config.apiContext.permittedAccessLevel)
    ) {
      throw new PermitContextError(
        `You're trying to use an SDK method that requires an API Key with access level: ` +
          `${requiredAccessLevel}, however the SDK is running with an API key with level ` +
          `${this.config.apiContext.permittedAccessLevel}.`,
      );
    }
  }

  /**
   * Ensure that the API context matches the required endpoint context.
   * @param requiredContext The required API context level for the endpoint.
   * @throws PermitContextError If the currently set API context level does not match the required
   *   context level.
   */
  public async ensureContext(requiredContext: ApiContextLevel): Promise<void> {
    // should only happen once in the lifetime of the SDK
    if (
      this.config.apiContext.contextLevel === ApiContextLevel.WAIT_FOR_INIT ||
      this.config.apiContext.permittedAccessLevel === ApiKeyLevel.WAIT_FOR_INIT
    ) {
      await this.setContextFromApiKey();
    }

    if (
      this.config.apiContext.contextLevel < requiredContext ||
      this.config.apiContext.contextLevel === ApiContextLevel.WAIT_FOR_INIT
    ) {
      throw new PermitContextError(
        `You're trying to use an SDK method that requires an API context of ` +
          `${ApiContextLevel[requiredContext]}, however the SDK is running in a less specific ` +
          `context level: ${ApiContextLevel[this.config.apiContext.contextLevel]}.`,
      );
    }
  }

  /**
   * Rethrows a failed call's error, as a {@link PermitApiError} unless the SDK raised it before
   * sending the request.
   *
   * @param err - The error a REST call threw.
   * @param secrets - Credentials the call sent besides the API key, to keep out of the error.
   * @throws PermitContextError Unchanged, when the selection changed before the request was built.
   * @throws RequiredError Unchanged, when the client refused a missing argument or a key that
   *   cannot go into the URL path.
   * @throws PermitApiError For every other failure, after logging it.
   */
  protected handleApiError(err: unknown, secrets: readonly string[] = []): never {
    if (err instanceof PermitContextError || err instanceof RequiredError) throw err;
    const credentials = [this.config.token, ...secrets];
    // First, because diagnosticErrorSecrets() records the whole error body as private.
    const answered = axios.isAxiosError<unknown>(err)
      ? diagnosticApiError(err, credentials)
      : undefined;
    const privacy = diagnosticErrorSecrets(err, credentials);
    const metadata = diagnosticMetadata(err, privacy);
    const snapshot =
      answered ?? new axios.AxiosError(diagnosticMessage(err, privacy), metadata.code);
    if (metadata.status !== undefined) snapshot.status = metadata.status;
    const failure = new PermitApiError(
      isFactsRouteUnavailable(err, this.config) ? FACTS_UNAVAILABLE : snapshot.message,
      snapshot,
    );
    this.logger.error({ err: failure, operation: 'REST' }, 'Permit REST API request failed');
    throw failure;
  }
}

export interface IWaitForSync {
  /**
   * Returns a copy of this API group whose writes wait until the PDP has the change, so that a
   * check sent next to the same PDP sees it. Needs `proxyFactsViaPdp: true` and a container PDP.
   * Without `proxyFactsViaPdp` it logs a warning and returns the same group.
   *
   * The PDP waits on these writes only: `create()` of users, tenants, resource instances and
   * relationship tuples, `update()` of users and resource instances, `users.sync()`,
   * `users.assignRole()`, `users.unassignRole()`, `roleAssignments.assign()` and
   * `roleAssignments.unassign()`. Every other write, such as a delete, `tenants.update()` or a bulk
   * write, returns before the PDP has the change.
   *
   * @param timeout - The maximum number of seconds to wait. 0 does not wait; null waits without a
   *   limit. Keep it shorter than `apiTimeout`, which is in milliseconds: a request that times out
   *   first throws, although the write can be done.
   * @param policy - What the PDP does when the time is up first; defaults to
   *   `factsSyncTimeoutPolicy`. The write itself is done either way.
   * - 'ignore': Respond with the result of the write
   * - 'fail': Respond with 424 status code, which the SDK throws as {@link PermitApiError}
   * @returns A copy of this API group that sends the timeout and the policy with each call.
   * @throws TypeError When `timeout` is neither null nor a finite nonnegative number.
   */
  waitForSync(timeout: number | null, policy?: FactsSyncTimeoutPolicy): this;
}

export abstract class BaseFactsPermitAPI extends BasePermitApi implements IWaitForSync {
  constructor(
    protected override config: IPermitConfig,
    protected override logger: Logger,
  ) {
    super(config, logger);
    if (config.proxyFactsViaPdp) {
      this.openapiClientConfig = sdkConfiguration({
        basePath: `${this.config.pdp}`,
        accessToken: this.config.token,
        baseOptions: {
          headers: {
            ...this.openapiClientConfig.baseOptions.headers,
            ...(this.config.factsSyncTimeout !== null && {
              'X-Wait-Timeout': this.config.factsSyncTimeout.toString(),
            }),
            ...(this.config.factsSyncTimeoutPolicy && {
              'X-Timeout-Policy': this.config.factsSyncTimeoutPolicy,
            }),
          },
        },
      });
    }
  }

  protected clone(): this {
    return new (this.constructor as any)(this.config, this.logger);
  }

  /**
   * Checks a user, tenant or resource instance key that goes into a request path to the PDP. A key
   * that goes straight to the API is returned unchecked.
   *
   * @param operation - The generated operation's name, for the error message.
   * @param field - The name of the path parameter, for the error.
   * @param key - The key or ID the caller passed.
   * @param endsPath - Whether the key is the last segment of the path. The rule for `;` applies
   *   only there.
   * @returns The same key.
   * @throws RequiredError When facts go through the PDP and the key has a `?`, `#`, `%2F`, tab or
   *   line break, ends in its only `;`, or starts with `.;` or `..;`.
   */
  protected factsPathKey(
    operation: string,
    field: 'userId' | 'tenantId' | 'instanceId',
    key: string,
    endsPath = true,
  ): string {
    if (!this.config.proxyFactsViaPdp) return key;
    let refused;
    if (/[?#\t\r\n]|%2F/iu.test(key)) {
      refused = "contain '?', '#', '%2F', a tab or a line break";
    } else if (endsPath && /^[^;]*;$|^\.{1,2};/u.test(key)) {
      refused = "end in its only ';' or start with '.;' or '..;'";
    }
    if (refused) {
      throw new RequiredError(
        field,
        `Invalid ${field} when calling ${operation}: a key sent through the PDP must not ` +
          `${refused}.`,
      );
    }
    return key;
  }

  public waitForSync(timeout: number | null, policy?: FactsSyncTimeoutPolicy): this {
    if (timeout !== null) nonnegativeOption(timeout, 'waitForSync timeout');
    if (this.config.proxyFactsViaPdp) {
      const clone = this.clone();
      clone.openapiClientConfig.baseOptions.headers['X-Wait-Timeout'] =
        timeout === null ? '' : timeout.toString();

      const timeoutPolicy = policy || this.config.factsSyncTimeoutPolicy;
      if (timeoutPolicy) {
        clone.openapiClientConfig.baseOptions.headers['X-Timeout-Policy'] = timeoutPolicy;
      }

      return clone;
    }
    this.logger.warn(
      "Attempted to wait for sync, but 'proxyFactsViaPdp' is not enabled. Ignoring.",
    );
    return this;
  }
}
