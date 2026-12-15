import axios, { AxiosError, AxiosHeaders, type AxiosInstance, type AxiosResponse } from 'axios';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  type CheckConfig,
  type CheckUrlConfig,
  type Context,
  ContextStore,
  type GetUserPermissionsConfig,
} from '#src/utils/context';
import { createOwnedTransport, isWholeMilliseconds } from '#src/utils/http-transport';
import {
  diagnosticAxiosError,
  diagnosticBody,
  diagnosticCause,
  diagnosticErrorSecrets,
  diagnosticMetadata,
  diagnosticStatus,
  diagnosticSummary,
  diagnosticText,
  diagnosticUrl,
} from '#src/utils/diagnostics';
import { resolveRetryConfig } from '#src/utils/retry';
import { SDK_VERSION } from '#src/version';

import type {
  IAction,
  IAuthorizedUsersResult,
  ICheckInput,
  ICheckOpaInput,
  ICheckQuery,
  ICheckUrlInput,
  IFilterObject,
  ILocalRoleAssignment,
  ILocalRoleAssignmentsQuery,
  IResource,
  IUser,
  IUserPermissions,
  TenantDetails,
} from '#src/enforcement/interfaces';

import {
  parseAllTenantsResponse,
  parseAuthorizedUsersResponse,
  parseBulkResponse,
  parseCheckResponse,
  parseCheckUrlResponse,
  parseLocalRoleAssignmentsResponse,
  parsePermissionsResponse,
  parseUserTenantsResponse,
} from '#src/enforcement/responses';

const RESOURCE_DELIMITER = ':';

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns the user to send to the PDP. A user read from the API can hold null for a missing email
 * or missing attributes, and a PDP can refuse a null there, so those two fields are left out.
 */
function toUserInput(user: IUser | string): IUser {
  if (isString(user)) return { key: user };
  if (!isRecord(user) || (user.email !== null && user.attributes !== null)) return user;
  const input: IUser = { ...user };
  if (input.email === null) delete input.email;
  if (input.attributes === null) delete input.attributes;
  return input;
}

/** Whether a bulkCheck() slot has a string or object user and resource, and a string action. */
function isCheckQuery(slot: unknown): slot is ICheckQuery {
  if (!isRecord(slot)) return false;
  const { user, action, resource } = slot;
  return (
    (isString(user) || isRecord(user)) &&
    isString(action) &&
    (isString(resource) || isRecord(resource))
  );
}

/**
 * Rejects a per-call timeout that the SDK transport would reject, so it never surfaces as a
 * connection failure.
 *
 * @param method - Public method name used in the message.
 * @param timeout - Per-call timeout in milliseconds; undefined keeps the configured default.
 * @throws {PermitError} Unless the timeout is undefined or whole milliseconds from 0 to 2147483647.
 */
function validateCallTimeout(method: string, timeout: unknown): void {
  if (timeout !== undefined && !isWholeMilliseconds(timeout)) {
    throw new PermitError(
      `Permit.${method}() timeout must be whole milliseconds from 0 to 2147483647.`,
    );
  }
}

/** Describes a PDP answer that is not a usable result: another status, or an unexpected body. */
function pdpStatusMessage(
  method: string,
  status: number | undefined,
  malformedBody: boolean,
): string {
  const unavailable = status === 404 || status === 405 || status === 501;
  if (method === 'checkUrl' && unavailable) {
    return (
      `Permit.checkUrl() endpoint /allowed_url is unavailable (status ${status}). ` +
      'Configure a compatible Permit container PDP; the cloud PDP contract does not publish ' +
      'this endpoint.'
    );
  }
  if (method === 'getLocalRoleAssignments' && unavailable) {
    return (
      `Permit.getLocalRoleAssignments() endpoint /local/role_assignments is unavailable ` +
      `(status ${status}). Configure a compatible Permit container PDP; the cloud PDP ` +
      'contract does not publish this endpoint.'
    );
  }
  if (method === 'checkAllTenants' && unavailable) {
    return (
      `Permit.checkAllTenants() endpoint /allowed/all-tenants is unavailable (status ${status}). ` +
      'Configure a compatible Permit container PDP; the cloud PDP contract does not publish ' +
      'this endpoint. On the cloud PDP, call Permit.getUserPermissions() without a tenants ' +
      "filter instead: it returns the user's permissions in every tenant."
    );
  }
  if (method === 'getUserTenants' && unavailable) {
    return (
      `Permit.getUserTenants() endpoint /user-tenants is unavailable (status ${status}). ` +
      'The PDP answered that it does not serve this endpoint; point the SDK at a PDP ' +
      'version that serves it.'
    );
  }
  const statusLabel = status ?? 'unknown';
  if (malformedBody) {
    return (
      `Permit.${method}() got an unexpected response body from the PDP ` +
      `(status ${statusLabel}), please check that the SDK's pdp URL points to a Permit ` +
      'PDP. Read more about setting up the PDP at https://docs.permit.io'
    );
  }
  return (
    `Permit.${method}() got an unexpected status code: ${statusLabel}, ` +
    'please check your SDK init and make sure the PDP sidecar is configured ' +
    'correctly. Read more about setting up the PDP at https://docs.permit.io'
  );
}

export class PermitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    const privacy = diagnosticErrorSecrets(options?.cause);
    const cause = options?.cause === undefined ? undefined : diagnosticCause(options.cause);
    super(diagnosticText(message, privacy), cause === undefined ? undefined : { cause });
    this.name = 'PermitError';
  }
}

export class PermitConnectionError extends PermitError {
  public readonly code: string | undefined;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PermitConnectionError';
    this.code = diagnosticMetadata(this.cause).code;
  }
}

export class PermitPDPStatusError extends PermitConnectionError {
  public readonly responseBody: unknown;
  public readonly statusCode?: number;

  /**
   * Creates an error for an unexpected HTTP status code or response body from the PDP.
   *
   * @param message - Description of the failed operation.
   * @param statusCode - HTTP status code, supplied for errors raised by the SDK.
   * @param responseBody - Body reduced to bounded error-description fields.
   * @param options - Optional cause; only safe message, status and code metadata are retained.
   */
  constructor(
    message: string,
    statusCode?: number,
    responseBody?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PermitPDPStatusError';
    const status = diagnosticStatus(statusCode);
    if (status !== undefined) this.statusCode = status;
    this.responseBody = diagnosticBody(responseBody, diagnosticErrorSecrets(options?.cause));
  }
}

export interface IEnforcer {
  /**
   * Checks if a `user` is authorized to perform an `action` on a `resource` within the specified
   * context.
   *
   * @param user     - The user object representing the user.
   * @param action   - The action to be performed on the resource.
   * @param resource - The resource object representing the resource.
   * @param context  - The context object representing the context in which the action is performed.
   * @returns `true` if the user is authorized, `false` otherwise.
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   * request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP's status code or response body is unexpected.
   */
  check(
    user: IUser | string,
    action: IAction,
    resource: IResource | string,
    context?: Context,
    config?: CheckConfig,
  ): Promise<boolean>;

  /** Checks a full URL on a compatible container PDP; invalid or unavailable decisions reject. */
  checkUrl(
    user: IUser | string,
    httpMethod: string,
    url: string,
    config?: CheckUrlConfig,
  ): Promise<boolean>;

  /**
   * Checks multiple requests within the specified context.
   *
   * @param checks   - The check requests. Each request's `context` overrides the method `context`.
   * @param context  - Context applied to every check in this call. It overrides the global context,
   * and each check's own `context` overrides it. Contexts merge key by key: a nested object under
   * the same key replaces the lower-precedence one instead of merging into it.
   * @returns array containing `true` if the user is authorized, `false` otherwise for each check
   * request.
   * @throws {@link PermitError} if an array position holds no check object with a string or object
   * `user` and `resource` and a string `action` (such as a hole, `null`, a primitive or `{}`); in
   * non-throwing mode every position is denied instead.
   * @throws {@link PermitError} if `checks` is not an array, or for an invalid per-call timeout,
   * regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   * request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP's status code or response body is unexpected.
   */
  bulkCheck(checks: ICheckQuery[], context?: Context, config?: CheckConfig): Promise<boolean[]>;

  /**
   * Get all permissions for the specified user.
   *
   * @param user     - The user object representing the user.
   * @param tenants  - The list of tenants to filter the permissions on (given by roles).
   * @param resources - The list of resources to filter the permissions on (given by resource
   *   roles).
   * @param resource_types - The list of resource types to filter the permissions on (given by
   *   resource roles).
   * @param config - Timeout/error policy and request context overriding existing global context.
   * @returns object with key as the resource identifier and value as the resource details and
   * permissions.
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   * request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP's status code or response body is unexpected.
   */
  getUserPermissions(
    user: IUser | string,
    tenants?: string[],
    resources?: string[],
    resource_types?: string[],
    config?: GetUserPermissionsConfig,
  ): Promise<IUserPermissions>;

  /**
   * Queries the full authorized-user envelope; unsupported OPA queries always reject.
   *
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   */
  getAuthorizedUsers(
    action: IAction,
    resource: IResource | string,
    context?: Context,
    config?: CheckConfig,
  ): Promise<IAuthorizedUsersResult>;

  /**
   * Queries container PDP role-derived tenants; an unavailable endpoint (HTTP 404, 405 or 501)
   * always rejects.
   *
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   */
  getUserTenants(
    user: IUser | string,
    context?: Context,
    config?: CheckConfig,
  ): Promise<TenantDetails[]>;

  /** Reads one validated container PDP page; invalid, malformed or unavailable reads reject. */
  getLocalRoleAssignments(
    query?: ILocalRoleAssignmentsQuery,
    config?: CheckConfig,
  ): Promise<ILocalRoleAssignment[]>;

  /**
   * Filters a stable snapshot of objects through positional bulk authorization decisions.
   *
   * @throws {@link PermitError} regardless of `throwOnError` for an invalid per-call timeout,
   * unsupported OPA, a user that is not a string or object, an action that is not a string,
   * `objects` that is not an array, or a position without a resource.
   */
  filterObjects<T extends IFilterObject>(
    user: IUser | string,
    action: IAction,
    objects: readonly T[],
    context?: Context,
    config?: CheckConfig,
  ): Promise<T[]>;

  /**
   * Returns the tenants in which the PDP allows `user` to perform `action` on `resource`, from one
   * all-tenants query. The default tenant is not added to the resource. There are no per-call
   * options: the SDK `throwOnError` and `timeout` settings apply.
   *
   * Needs a container PDP: the cloud PDP does not serve this query. There, call
   * {@link getUserPermissions} without a `tenants` filter, which returns the user's permissions
   * in every tenant.
   *
   * @param user - User key or attributes.
   * @param action - Action to evaluate in each tenant.
   * @param resource - Resource type, `type:key` string, or resource attributes.
   * @param context - Request context overriding the existing global context.
   * @param sdk - Value of the `X-Permit-Sdk-Language` header; defaults to `node`.
   * @returns The permitted tenants, or `[]` on any failure when the SDK `throwOnError` setting is
   *   false.
   * @throws {@link PermitError} For an invalid resource string or input that cannot be
   *   JSON-serialized, in throwing mode.
   * @throws {@link PermitConnectionError} On a connection or timeout failure in throwing mode.
   * @throws {@link PermitPDPStatusError} On a rejected or malformed PDP response in throwing mode.
   */
  checkAllTenants(
    user: IUser | string,
    action: string,
    resource: IResource | string,
    context?: Context,
    sdk?: string,
  ): Promise<TenantDetails[]>;
}

/**
 * Builds the OPA client base URL from the configured PDP URL by forcing the OPA
 * port (8181) and appending the OPA data path. It uses the global WHATWG `URL`, which every
 * supported Node release provides, in place of the previous `url-parse` dependency (#106).
 *
 * @param pdp - The configured PDP base URL (e.g. `http://localhost:7766`).
 * @returns The OPA base URL (e.g. `http://localhost:8181/v1/data/permit/`). A PDP
 *   path prefix is a directory: `/prefix` and `/prefix/` both give
 *   `/prefix/v1/data/permit/`.
 * @throws {PermitError} on input without a scheme (e.g. `localhost`); a `host:port`
 *   value like `localhost:7766` is misparsed, not rejected — pass a full URL. The
 *   error omits the configured value because it may carry credentials.
 */
export function buildOpaBaseUrl(pdp: string): string {
  let opaBaseUrl: URL;
  try {
    opaBaseUrl = new URL(pdp);
  } catch {
    throw new PermitError(
      'Invalid PDP URL in the "pdp" option: expected an absolute http(s) URL, ' +
        'e.g. "http://localhost:7766".',
    );
  }
  opaBaseUrl.port = '8181';
  // A PDP path prefix is a directory: `/pdp` and `/pdp/` both give `/pdp/v1/data/permit/`.
  const prefix = opaBaseUrl.pathname.endsWith('/')
    ? opaBaseUrl.pathname
    : `${opaBaseUrl.pathname}/`;
  opaBaseUrl.pathname = `${prefix}v1/data/permit/`;
  return opaBaseUrl.toString();
}

/**
 * The {@link Enforcer} class is responsible for performing permission checks against the PDP.
 * It implements the {@link IEnforcer} interface.
 */
export class Enforcer implements IEnforcer {
  /** Global context, added to every query. */
  public contextStore: ContextStore;
  private client: AxiosInstance;
  private opaClient: AxiosInstance;

  /**
   * Creates an instance of the Enforcer class.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(
    private config: IPermitConfig,
    private logger: Logger,
  ) {
    const opaBaseUrl = buildOpaBaseUrl(this.config.pdp);
    const resolvedRetry = resolveRetryConfig(
      config.pdpRetry === undefined ? config.retry : config.pdpRetry,
    );
    const retry = {
      ...resolvedRetry,
      retryMethods: [...new Set([...resolvedRetry.retryMethods, 'POST'])],
    };
    const headers = {
      'X-Permit-SDK-Version': `node:${SDK_VERSION}`,
      'Content-Type': 'application/json',
    };
    const pdpCaller = axios.create();
    pdpCaller.defaults.headers = { ...pdpCaller.defaults.headers };
    for (const key of Object.keys(pdpCaller.defaults.headers)) {
      if (key.toLowerCase() === 'x-request-id' && pdpCaller.defaults.headers[key] === false) {
        delete pdpCaller.defaults.headers[key];
      }
    }
    // Axios treats false as a locked header. Clear unusable IDs only in our private copies.
    for (const method of ['common', 'get', 'post', 'put', 'patch', 'delete', 'head'] as const) {
      const inherited = { ...pdpCaller.defaults.headers[method] };
      for (const key of Object.keys(inherited)) {
        if (key.toLowerCase() === 'x-request-id' && inherited[key] === false) delete inherited[key];
      }
      pdpCaller.defaults.headers[method] = inherited;
    }
    this.client = createOwnedTransport({
      caller: pdpCaller,
      logger: this.logger,
      retry,
      name: 'PDP',
      defaults: { baseURL: `${this.config.pdp}/`, headers },
    });
    // pdpCaller is private and never changes after this, so the X-Request-ID it would add
    // to each method is worked out once here.
    const methods = ['get', 'post', 'put', 'patch', 'delete', 'head'] as const;
    const inheritedIds = new Map<string | undefined, unknown>();
    for (const method of methods) {
      const inherited = new AxiosHeaders();
      for (const group of [pdpCaller.defaults.headers.common, pdpCaller.defaults.headers[method]]) {
        for (const [key, value] of Object.entries(group)) {
          if (value !== undefined) inherited.set(key, value);
        }
      }
      const topLevelId = Object.keys(pdpCaller.defaults.headers).find(
        (key) => key.toLowerCase() === 'x-request-id',
      );
      if (topLevelId && pdpCaller.defaults.headers[topLevelId] !== undefined) {
        inherited.set('X-Request-ID', pdpCaller.defaults.headers[topLevelId]);
      }
      inheritedIds.set(method, inherited.get('X-Request-ID'));
    }
    // Axios sets request.method, in lower case, before it runs request interceptors.
    this.client.interceptors.request.use((request) => {
      const id = request.headers.get('X-Request-ID') ?? inheritedIds.get(request.method);
      request.headers.set(
        'X-Request-ID',
        typeof id === 'string' && id.trim().length > 0 ? id : randomUUID(),
        true,
      );
      return request;
    });
    this.opaClient = createOwnedTransport({
      caller: config.opaAxiosInstance ?? axios.create(),
      logger: this.logger,
      retry,
      name: 'OPA',
      defaults: { baseURL: opaBaseUrl, headers },
    });

    this.contextStore = new ContextStore();
  }

  public async getUserPermissions(
    user: IUser | string,
    tenants?: string[],
    resources?: string[],
    resource_types?: string[],
    config: GetUserPermissionsConfig = {},
  ): Promise<IUserPermissions> {
    validateCallTimeout('getUserPermissions', config.timeout);
    return await this.getUserPermissionsWithExceptions(
      user,
      tenants,
      resources,
      resource_types,
      config,
    ).catch((error) => {
      const shouldThrow =
        config.throwOnError === undefined ? this.config.throwOnError : config.throwOnError;
      if (shouldThrow) {
        throw error;
      } else {
        this.logger.error(
          { err: diagnosticCause(error, [this.config.token]) },
          'Permit authorization failed',
        );
        return {};
      }
    });
  }

  private async getUserPermissionsWithExceptions(
    user: IUser | string,
    tenants?: string[],
    resources?: string[],
    resource_types?: string[],
    config: GetUserPermissionsConfig = {},
  ): Promise<IUserPermissions> {
    const checkTimeout = config.timeout ?? this.config.timeout;
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    const input = {
      user: toUserInput(user),
      tenants,
      resources,
      resource_types,
      context: this.contextStore.getDerivedContext(config.context ?? {}),
    };
    return await this.client
      .post<unknown>('user-permissions', this.serializeInput(input, 'getUserPermissions'), {
        headers: {
          Authorization: `Bearer ${this.config.token}`,
        },
        ...(checkTimeout !== undefined && { timeout: checkTimeout }),
      })
      .then((response) => {
        if (response.status !== 200) {
          throw this.pdpStatusError('getUserPermissions', response);
        }
        const permissions = this.parsePdpResponse(
          'getUserPermissions',
          response,
          parsePermissionsResponse,
        );
        this.logger.info(
          { operation: 'getUserPermissions' },
          'permit.getUserPermissions() succeeded',
        );
        return permissions;
      })
      .catch((error: unknown) => this.handlePDPError(error, 'getUserPermissions'));
  }

  /**
   * Queries the users authorized for a resource using the PDP's complete result envelope.
   *
   * @param action - Action to evaluate.
   * @param resource - Resource type, type:key string or resource attributes and tenant.
   * @param context - Request context overriding the existing global context.
   * @param config - Timeout and error policy; useOpa:true is unsupported and always rejects.
   * @returns The full result, or a normalized empty result in explicit non-throwing mode.
   * @throws {PermitError} For unsupported OPA or invalid resource strings regardless of policy;
   *   for non-JSON input in throwing mode.
   * @throws {PermitConnectionError} On operational failure in throwing mode.
   * @throws {PermitPDPStatusError} On a rejected or malformed PDP response in throwing mode.
   */
  public async getAuthorizedUsers(
    action: IAction,
    resource: IResource | string,
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<IAuthorizedUsersResult> {
    validateCallTimeout('getAuthorizedUsers', config.timeout);
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    const normalized = this.normalizeResource(
      isString(resource) ? Enforcer.resourceFromString(resource) : resource,
    );
    const empty: IAuthorizedUsersResult = {
      resource: `${normalized.type}:${normalized.key ?? '*'}`,
      tenant: normalized.tenant || 'default',
      users: {},
    };
    return await this.getAuthorizedUsersWithExceptions(action, normalized, context, config).catch(
      (error: unknown) => {
        if (config.throwOnError ?? this.config.throwOnError) throw error;
        this.logger.error(
          { err: diagnosticCause(error, [this.config.token]) },
          'Permit authorization failed',
        );
        return empty;
      },
    );
  }

  private async getAuthorizedUsersWithExceptions(
    action: IAction,
    resource: IResource,
    context: Context,
    config: CheckConfig,
  ): Promise<IAuthorizedUsersResult> {
    const input = { action, resource, context: this.contextStore.getDerivedContext(context) };
    const timeout = config.timeout ?? this.config.timeout;
    return await this.client
      .post<unknown>('authorized_users', this.serializeInput(input, 'getAuthorizedUsers'), {
        headers: { Authorization: `Bearer ${this.config.token}` },
        ...(timeout !== undefined && { timeout }),
      })
      .then((response) => {
        if (response.status !== 200) throw this.pdpStatusError('getAuthorizedUsers', response);
        return this.parsePdpResponse('getAuthorizedUsers', response, parseAuthorizedUsersResponse);
      })
      .catch((error: unknown) => this.handlePDPError(error, 'getAuthorizedUsers'));
  }

  /**
   * Queries role-derived tenants for a user on a compatible container PDP.
   *
   * @param user - User key or attributes to query.
   * @param context - Request context overriding the existing global context.
   * @param config - Timeout and error policy; useOpa:true is unsupported and always rejects.
   * @returns All tenants, or [] on operational failure in explicit non-throwing mode.
   * @throws {PermitError} For unsupported OPA regardless of policy; for non-JSON input in throwing
   *   mode.
   * @throws {PermitPDPStatusError} If the endpoint is unavailable (HTTP 404, 405 or 501), even in
   *   non-throwing mode; also on other rejected or malformed responses in throwing mode.
   * @throws {PermitConnectionError} On operational failure in throwing mode.
   */
  public async getUserTenants(
    user: IUser | string,
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<TenantDetails[]> {
    validateCallTimeout('getUserTenants', config.timeout);
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    return await this.getUserTenantsWithExceptions(user, context, config).catch(
      (error: unknown) => {
        if (
          (error instanceof PermitPDPStatusError &&
            [404, 405, 501].includes(error.statusCode ?? 0)) ||
          (config.throwOnError ?? this.config.throwOnError)
        ) {
          throw error;
        }
        this.logger.error(
          { err: diagnosticCause(error, [this.config.token]) },
          'Permit authorization failed',
        );
        return [];
      },
    );
  }

  private async getUserTenantsWithExceptions(
    user: IUser | string,
    context: Context,
    config: CheckConfig,
  ): Promise<TenantDetails[]> {
    const input = {
      user: toUserInput(user),
      context: this.contextStore.getDerivedContext(context),
    };
    const timeout = config.timeout ?? this.config.timeout;
    return await this.client
      .post<unknown>('user-tenants', this.serializeInput(input, 'getUserTenants'), {
        headers: { Authorization: `Bearer ${this.config.token}` },
        ...(timeout !== undefined && { timeout }),
      })
      .then((response) => {
        if (response.status !== 200) throw this.pdpStatusError('getUserTenants', response);
        return this.parsePdpResponse('getUserTenants', response, parseUserTenantsResponse);
      })
      .catch((error: unknown) => this.handlePDPError(error, 'getUserTenants'));
  }

  /**
   * Reads one page of role assignments cached by a compatible container PDP.
   *
   * @param query - Optional key filters and pagination; defaults to page 1 and page size 30.
   * @param config - Timeout/error policy; useOpa:true is unsupported and always rejects.
   * @returns The complete validated page, or [] on ordinary operational failure in
   *   non-throwing mode. This does not automatically paginate or synchronize the local cache.
   * @throws {PermitError} For invalid query/options or unsupported OPA, regardless of policy.
   * @throws {PermitPDPStatusError} For malformed responses or unavailable 404/405/501 endpoints
   *   regardless of policy; for other rejected responses in throwing mode.
   * @throws {PermitConnectionError} On operational failure in throwing mode.
   */
  public async getLocalRoleAssignments(
    query: ILocalRoleAssignmentsQuery = {},
    config: CheckConfig = {},
  ): Promise<ILocalRoleAssignment[]> {
    const params = this.buildLocalRoleAssignmentsQuery(query, config);
    const shouldThrow = config.throwOnError ?? this.config.throwOnError;
    const timeout = config.timeout ?? this.config.timeout;
    return await this.client
      .get<unknown>('local/role_assignments', {
        params,
        headers: { Authorization: `Bearer ${this.config.token}` },
        ...(timeout !== undefined && { timeout }),
      })
      .then((response) => {
        if (response.status !== 200) throw this.pdpStatusError('getLocalRoleAssignments', response);
        return this.parsePdpResponse(
          'getLocalRoleAssignments',
          response,
          parseLocalRoleAssignmentsResponse,
        );
      })
      .catch((error: unknown) => this.handlePDPError(error, 'getLocalRoleAssignments'))
      .catch((failure: unknown) => {
        if (
          (failure instanceof PermitPDPStatusError &&
            [200, 404, 405, 501].includes(failure.statusCode ?? 0)) ||
          shouldThrow
        ) {
          throw failure;
        }
        return [];
      });
  }

  private buildLocalRoleAssignmentsQuery(
    query: ILocalRoleAssignmentsQuery,
    config: CheckConfig,
  ): Record<string, string | number> {
    if (query === null || typeof query !== 'object' || Array.isArray(query)) {
      throw new PermitError('Permit.getLocalRoleAssignments() query must be an object.');
    }
    const fields = ['user', 'role', 'tenant', 'resource', 'resourceInstance', 'page', 'perPage'];
    for (const field of Reflect.ownKeys(query)) {
      if (typeof field !== 'string' || !fields.includes(field)) {
        throw new PermitError('Permit.getLocalRoleAssignments() query has an unsupported field.');
      }
    }
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      throw new PermitError('Permit.getLocalRoleAssignments() options must be an object.');
    }
    for (const field of Reflect.ownKeys(config)) {
      if (typeof field !== 'string' || !['useOpa', 'throwOnError', 'timeout'].includes(field)) {
        throw new PermitError(
          'Permit.getLocalRoleAssignments() options have an unsupported field.',
        );
      }
    }
    for (const field of ['useOpa', 'throwOnError'] as const) {
      if (config[field] !== undefined && typeof config[field] !== 'boolean') {
        throw new PermitError(`Permit.getLocalRoleAssignments() ${field} must be a boolean.`);
      }
    }
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    validateCallTimeout('getLocalRoleAssignments', config.timeout);
    const params: Record<string, string | number> = {};
    for (const field of ['user', 'role', 'tenant', 'resource', 'resourceInstance'] as const) {
      const value = query[field];
      if (value !== undefined) {
        if (typeof value !== 'string') {
          throw new PermitError(`Permit.getLocalRoleAssignments() ${field} must be a string.`);
        }
        params[field === 'resourceInstance' ? 'resource_instance' : field] = value;
      }
    }
    const page = query.page ?? 1;
    const perPage = query.perPage ?? 30;
    if (
      (query.page !== undefined && typeof query.page !== 'number') ||
      !Number.isSafeInteger(page) ||
      page < 1
    ) {
      throw new PermitError(
        'Permit.getLocalRoleAssignments() page must be a positive safe integer.',
      );
    }
    if (
      (query.perPage !== undefined && typeof query.perPage !== 'number') ||
      !Number.isInteger(perPage) ||
      perPage < 1 ||
      perPage > 100
    ) {
      throw new PermitError(
        'Permit.getLocalRoleAssignments() perPage must be an integer from 1 to 100.',
      );
    }
    params['page'] = page;
    params['per_page'] = perPage;
    return params;
  }

  /**
   * Keeps objects authorized for an action, preserving original references and input order.
   *
   * @param user - User key or user attributes.
   * @param action - Action to evaluate for every object.
   * @param objects - Readonly dense array; only known resource fields are sent to the PDP.
   * @param context - Shared context, overridden by each object's request context.
   * @param config - Bulk timeout/error policy; unsupported OPA queries always reject.
   * @returns The authorized subset of a synchronous array snapshot, including duplicates.
   * @throws {PermitError} Regardless of policy for unsupported OPA, a user that is not a string or
   *   object, an action that is not a string, a non-array or an invalid slot; for non-JSON input in
   *   throwing mode.
   * @throws {PermitConnectionError} On operational failure in throwing mode.
   * @throws {PermitPDPStatusError} On rejected or malformed bulk results in throwing mode.
   */
  public async filterObjects<T extends IFilterObject>(
    user: IUser | string,
    action: IAction,
    objects: readonly T[],
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<T[]> {
    validateCallTimeout('filterObjects', config.timeout);
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    if (!(isString(user) || isRecord(user)) || !isString(action)) {
      throw new PermitError(
        'permit.filterObjects() requires a string or object user and a string action',
      );
    }
    // Testing `objects` itself would narrow `readonly T[]` to `any[]` and lose the element type.
    const objectsValue: unknown = objects;
    if (!Array.isArray(objectsValue)) {
      throw new PermitError('permit.filterObjects() requires an array of objects');
    }
    const snapshot = [...objects];
    const checks: ICheckQuery[] = [];
    for (const object of snapshot) {
      if (object === undefined || object === null || typeof object.type !== 'string') {
        throw new PermitError('permit.filterObjects() requires a resource at every array position');
      }
      const resource: IResource = {
        type: object.type,
        ...(object.key !== undefined && { key: object.key }),
        ...(object.tenant !== undefined && { tenant: object.tenant }),
        ...(object.attributes !== undefined && { attributes: object.attributes }),
      };
      checks.push({
        user,
        action,
        resource,
        ...(object.context !== undefined && {
          context: object.context,
        }),
      });
    }
    if (snapshot.length === 0) return [];
    const allowed = await this.bulkCheck(checks, context, config);
    return snapshot.filter((_object, index) => allowed[index] === true);
  }

  public async bulkCheck(
    checks: ICheckQuery[],
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<boolean[]> {
    validateCallTimeout('bulkCheck', config.timeout);
    // A denial needs one false per check; without an array there is no count to deny.
    if (!Array.isArray(checks)) {
      throw new PermitError('permit.bulkCheck() requires an array of checks');
    }
    const checkCount = checks.length;
    return await this.bulkCheckWithExceptions(checks, context, config).catch((error) => {
      const shouldThrow =
        config.throwOnError === undefined ? this.config.throwOnError : config.throwOnError;
      if (shouldThrow) {
        throw error;
      } else {
        this.logger.error(
          { err: diagnosticCause(error, [this.config.token]) },
          'Permit authorization failed',
        );
        return Array.from({ length: checkCount }, () => false);
      }
    });
  }

  private buildCheckInput(
    user: IUser | string,
    action: IAction,
    resource: IResource | string,
    context: Context = {},
  ): ICheckInput {
    const resourceObj = isString(resource) ? Enforcer.resourceFromString(resource) : resource;
    const normalizedResource: IResource = this.normalizeResource(resourceObj);

    const queryContext = this.contextStore.getDerivedContext(context);

    return {
      user: toUserInput(user),
      action,
      resource: normalizedResource,
      context: queryContext,
    };
  }

  private async bulkCheckWithExceptions(
    checks: ICheckQuery[],
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<boolean[]> {
    const checkTimeout = config.timeout ?? this.config.timeout;
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    const inputs: ICheckInput[] = [];
    for (const check of checks) {
      // Without this guard a null slot would throw a raw TypeError, and a primitive or incomplete
      // slot would reach the PDP as a check without its user, action or resource.
      if (!isCheckQuery(check)) {
        throw new PermitError('permit.bulkCheck() requires a check object at every array position');
      }
      const input = this.buildCheckInput(check.user, check.action, check.resource, {
        ...context,
        ...check.context,
      });
      inputs.push(input);
    }

    return await this.client
      .post<unknown>('allowed/bulk', this.serializeInput(inputs, 'bulkCheck'), {
        headers: {
          Authorization: `Bearer ${this.config.token}`,
        },
        ...(checkTimeout !== undefined && { timeout: checkTimeout }),
      })
      .then((response) => {
        if (response.status !== 200) {
          throw this.pdpStatusError('bulkCheck', response);
        }
        const decisions = this.parsePdpResponse('bulkCheck', response, (data) =>
          parseBulkResponse(data, inputs.length),
        );
        this.logger.info(
          { operation: 'bulkCheck', count: inputs.length },
          'permit.bulkCheck() succeeded',
        );
        return decisions;
      })
      .catch((error: unknown) => this.handlePDPError(error, 'bulkCheck'));
  }

  public async checkAllTenants(
    user: IUser | string,
    action: string,
    resource: IResource | string,
    context: Context = {},
    sdk = 'node',
  ): Promise<TenantDetails[]> {
    return await this.checkAllTenantsWithExceptions(user, action, resource, context, sdk).catch(
      (error) => {
        if (this.config.throwOnError) {
          throw error;
        } else {
          this.logger.error(
            { err: diagnosticCause(error, [this.config.token]) },
            'Permit authorization failed',
          );
          return [];
        }
      },
    );
  }

  private async checkAllTenantsWithExceptions(
    user: IUser | string,
    action: string,
    resource: IResource | string,
    context: Context,
    sdk: string,
  ): Promise<TenantDetails[]> {
    // checkAllTenants evaluates the request across ALL tenants, so the resource
    // must NOT be pinned to a tenant. We normalize the string forms of user and
    // resource to match check()'s input contract, but intentionally skip
    // normalizeResource() because it injects config.multiTenancy.defaultTenant.
    const input: ICheckInput = {
      user: toUserInput(user),
      action,
      resource: isString(resource) ? Enforcer.resourceFromString(resource) : resource,
      context: this.contextStore.getDerivedContext(context),
    };

    return await this.client
      .post<unknown>('allowed/all-tenants', this.serializeInput(input, 'checkAllTenants'), {
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          'X-Permit-Sdk-Language': sdk,
        },
        ...(this.config.timeout !== undefined && { timeout: this.config.timeout }),
      })
      .then((response) => {
        if (response.status !== 200) {
          throw this.pdpStatusError('checkAllTenants', response);
        }
        return this.parsePdpResponse('checkAllTenants', response, parseAllTenantsResponse);
      })
      .catch((error: unknown) => this.handlePDPError(error, 'checkAllTenants'));
  }

  /**
   * Checks access to a full URL using the container PDP's configured URL mappings.
   *
   * @param user - User key or user attributes.
   * @param httpMethod - HTTP method string sent unchanged; the published contract has no enum.
   * @param url - Absolute URI, 1..65536 Unicode characters, sent unchanged to the PDP.
   * @param config - Tenant, context, timeout and error policy; useOpa:true always rejects.
   * @returns The literal allow decision; ordinary operational failures return false in
   *   non-throwing mode.
   * @throws {PermitError} For invalid input, input that cannot be JSON-serialized, unsupported OPA,
   *   or a missing tenant when default tenancy is disabled.
   * @throws {PermitPDPStatusError} For malformed decisions or unavailable HTTP 404/405/501,
   *   regardless of error policy; other rejected responses throw in throwing mode.
   * @throws {PermitConnectionError} On a connection or timeout failure in throwing mode.
   */
  public async checkUrl(
    user: IUser | string,
    httpMethod: string,
    url: string,
    config: CheckUrlConfig = {},
  ): Promise<boolean> {
    const input = this.buildCheckUrlInput(user, httpMethod, url, config);
    const shouldThrow = config.throwOnError ?? this.config.throwOnError;
    return await this.checkUrlWithExceptions(input, config).catch((error: unknown) => {
      if (
        (error instanceof PermitError && !(error instanceof PermitConnectionError)) ||
        (error instanceof PermitPDPStatusError &&
          [200, 404, 405, 501].includes(error.statusCode ?? 0)) ||
        shouldThrow
      ) {
        throw error;
      }
      this.logger.error(
        { err: diagnosticCause(error, [this.config.token]) },
        'Permit authorization failed',
      );
      return false;
    });
  }

  private buildCheckUrlInput(
    user: IUser | string,
    httpMethod: string,
    url: string,
    config: CheckUrlConfig,
  ): ICheckUrlInput {
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      throw new PermitError('Permit.checkUrl() options must be an object.');
    }
    for (const field of ['useOpa', 'throwOnError'] as const) {
      if (config[field] !== undefined && typeof config[field] !== 'boolean') {
        throw new PermitError(`Permit.checkUrl() ${field} must be a boolean.`);
      }
    }
    if (config.useOpa) {
      throw new PermitError('The useOpa option is supported only by permit.check()');
    }
    validateCallTimeout('checkUrl', config.timeout);
    const normalizedUser = toUserInput(user);
    if (
      normalizedUser === null ||
      typeof normalizedUser !== 'object' ||
      Array.isArray(normalizedUser) ||
      typeof normalizedUser.key !== 'string'
    ) {
      throw new PermitError(
        'Permit.checkUrl() user must be a string or an object with a string key.',
      );
    }
    for (const field of ['email', 'firstName', 'lastName'] as const) {
      if (normalizedUser[field] !== undefined && typeof normalizedUser[field] !== 'string') {
        throw new PermitError(`Permit.checkUrl() user.${field} must be a string.`);
      }
    }
    for (const [field, value] of [
      ['user.attributes', normalizedUser.attributes],
      ['context', config.context],
    ] as const) {
      if (
        value !== undefined &&
        (value === null || typeof value !== 'object' || Array.isArray(value))
      ) {
        throw new PermitError(`Permit.checkUrl() ${field} must be an object.`);
      }
    }
    if (typeof httpMethod !== 'string') {
      throw new PermitError('Permit.checkUrl() httpMethod must be a string.');
    }
    let urlLength = 0;
    if (typeof url === 'string') {
      for (const _ of url) {
        urlLength += 1;
        if (urlLength > 65_536) break;
      }
    }
    if (urlLength < 1 || urlLength > 65_536) {
      throw new PermitError('Permit.checkUrl() URL must contain 1..65536 Unicode characters.');
    }
    const invalidSyntax = /[\\\s\p{Cc}]/u.test(url) || /%(?![0-9A-Fa-f]{2})/u.test(url);
    if (invalidSyntax || !URL.canParse(url)) {
      throw new PermitError('Permit.checkUrl() URL must be an absolute URI.');
    }
    if (config.tenant !== undefined && typeof config.tenant !== 'string') {
      throw new PermitError('Permit.checkUrl() tenant must be a string.');
    }
    let { tenant } = config;
    if (!tenant) {
      if (!this.config.multiTenancy.useDefaultTenantIfEmpty) {
        throw new PermitError(
          'Permit.checkUrl() requires a tenant when default tenancy is disabled.',
        );
      }
      tenant = this.config.multiTenancy.defaultTenant;
    }
    return {
      user: normalizedUser,
      http_method: httpMethod,
      url,
      tenant,
      context: this.contextStore.getDerivedContext(config.context ?? {}),
    };
  }

  private async checkUrlWithExceptions(
    input: ICheckUrlInput,
    config: CheckUrlConfig,
  ): Promise<boolean> {
    const timeout = config.timeout ?? this.config.timeout;
    return await this.client
      .post<unknown>('allowed_url', this.serializeInput(input, 'checkUrl'), {
        headers: { Authorization: `Bearer ${this.config.token}` },
        ...(timeout !== undefined && { timeout }),
      })
      .then((response) => {
        if (response.status !== 200) throw this.pdpStatusError('checkUrl', response);
        return this.parsePdpResponse('checkUrl', response, parseCheckUrlResponse);
      })
      .catch((error: unknown) => this.handlePDPError(error, 'checkUrl'));
  }

  public async check(
    user: IUser | string,
    action: IAction,
    resource: IResource | string,
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<boolean> {
    validateCallTimeout('check', config.timeout);
    return await this.checkWithExceptions(user, action, resource, context, config).catch(
      (error) => {
        const shouldThrow =
          config.throwOnError === undefined ? this.config.throwOnError : config.throwOnError;
        if (shouldThrow) {
          throw error;
        } else {
          this.logger.error(
            { err: diagnosticCause(error, [this.config.token]) },
            'Permit authorization failed',
          );
          return false;
        }
      },
    );
  }

  private async checkWithExceptions(
    user: IUser | string,
    action: IAction,
    resource: IResource | string,
    context: Context = {},
    config: CheckConfig = {},
  ): Promise<boolean> {
    const checkInput = this.buildCheckInput(user, action, resource, context);
    const input: ICheckOpaInput | ICheckInput = config.useOpa ? { input: checkInput } : checkInput;
    const client = config?.useOpa ? this.opaClient : this.client;
    const path = config?.useOpa ? 'root' : 'allowed';

    const checkTimeout = config.timeout ?? this.config.timeout;

    return await client
      .post<unknown>(path, this.serializeInput(input, 'check'), {
        headers: {
          Authorization: `Bearer ${this.config.token}`,
        },
        ...(checkTimeout !== undefined && { timeout: checkTimeout }),
      })
      .then((response) => {
        if (response.status !== 200) {
          throw this.pdpStatusError('check', response);
        }
        const decision = this.parsePdpResponse('check', response, parseCheckResponse);

        this.logger.info({ operation: 'check', decision }, 'permit.check() succeeded');
        return decision;
      })
      .catch((error: unknown) => this.handlePDPError(error, 'check'));
  }

  private serializeInput(input: unknown, method: string): string {
    try {
      const body = JSON.stringify(input);
      if (typeof body === 'string') return body;
    } catch {
      // JSON errors may contain caller property names; omit the raw exception and request data.
    }
    throw new PermitError(
      `Permit.${method}() input must be JSON-serializable. ` +
        'Remove circular references and unsupported JSON values.',
    );
  }

  private pdpStatusError(
    method: string,
    response: AxiosResponse<unknown>,
    malformedBody = false,
    source?: AxiosError<unknown>,
  ): PermitPDPStatusError {
    const status = diagnosticStatus(response.status);
    const message = pdpStatusMessage(method, status, malformedBody);
    const snapshot = diagnosticAxiosError(
      source ?? new AxiosError(message, undefined, response.config, undefined, response),
      diagnosticErrorSecrets(response, [this.config.token]),
    );
    return new PermitPDPStatusError(message, status, snapshot.response?.data, {
      cause: snapshot,
    });
  }

  /**
   * Reads the body of a successful PDP response. The PDP was reachable, so a body without the
   * expected shape is reported as a {@link PermitPDPStatusError}, not as a connection failure.
   */
  private parsePdpResponse<R>(
    method: string,
    response: AxiosResponse<unknown>,
    parse: (data: unknown) => R,
  ): R {
    try {
      return parse(response.data);
    } catch {
      throw this.pdpStatusError(method, response, true);
    }
  }

  private handlePDPError(error: unknown, method: string): never {
    let failure: PermitConnectionError;
    if (error instanceof PermitPDPStatusError) {
      failure = error;
    } else if (axios.isAxiosError<unknown>(error) && error.response) {
      failure = this.pdpStatusError(method, error.response, false, error);
    } else {
      const privacy = diagnosticErrorSecrets(error, [this.config.token]);
      const cause = axios.isAxiosError<unknown>(error)
        ? diagnosticAxiosError(error, [this.config.token])
        : diagnosticCause(error, [this.config.token]);
      // The PDP address is configuration, not request data: short request values, such as 0, 1
      // or `http`, are not removed from it. When a large request overflows privacy collection,
      // show it with credentials, query and fragment removed rather than hiding the one value the
      // guidance is about.
      const pdpUrl = diagnosticUrl(
        this.config.pdp,
        privacy.complete ? { ...privacy, tokens: [] } : [this.config.token],
      );
      // A withheld description reads as its transport code, not a second guidance sentence.
      const summary = diagnosticSummary(error, privacy);
      failure = new PermitConnectionError(
        `Permit SDK got error: ${summary} and cannot connect to the PDP. ` +
          `Check your configuration and make sure the PDP is running at ${pdpUrl} ` +
          'and accepting requests. Read more about setting up the PDP at https://docs.permit.io',
        { cause },
      );
    }
    this.logger.error({ err: failure, operation: method }, `permit.${method}() failed`);
    throw failure;
  }

  /** Copies the resource, with the default tenant when it has none and the config allows it. */
  private normalizeResource(resource: IResource): IResource {
    const normalizedResource: IResource = { ...resource };

    if (!normalizedResource.tenant && this.config.multiTenancy.useDefaultTenantIfEmpty) {
      normalizedResource.tenant = this.config.multiTenancy.defaultTenant;
    }

    return normalizedResource;
  }

  private static resourceFromString(resource: string): IResource {
    const parts = resource.split(RESOURCE_DELIMITER);
    const [type, key] = parts;
    if (type === undefined || parts.length > 2) {
      throw new PermitError('Invalid resource string: expected a resource type or type:key.');
    }
    return {
      type,
      ...(key !== undefined && { key }),
    };
  }
}
