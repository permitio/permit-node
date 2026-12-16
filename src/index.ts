// For Default export
import type pino from 'pino';

import { ApiClient, type IPermitApi } from '#src/api/api-client';
import { ElementsClient, type IPermitElementsApi } from '#src/api/elements';
import {
  ConfigFactory,
  type IPermitConfig,
  type IPermitOptions,
  withRedactedField,
} from '#src/config';
import { Enforcer, type IEnforcer } from '#src/enforcement/enforcer';
import type {
  IAuthorizedUsersResult,
  ICheckQuery,
  IFilterObject,
  ILocalRoleAssignment,
  ILocalRoleAssignmentsQuery,
  IResource,
  IUser,
  IUserPermissions,
  TenantDetails,
} from '#src/enforcement/interfaces';
import { LoggerFactory } from '#src/logger';
import type {
  CheckConfig,
  CheckUrlConfig,
  Context,
  GetUserPermissionsConfig,
} from '#src/utils/context';
import { createOwnedTransport } from '#src/utils/http-transport';
import { resolveRetryConfig } from '#src/utils/retry';

// exported interfaces
export * from '#src/api/index';
export {
  type IPermitConfig,
  type IPermitOptions,
  type FactsSyncTimeoutPolicy,
  type ILoggerConfig,
  type IMultiTenancyConfig,
} from '#src/config';
export {
  type IUser,
  type ICheckQuery,
  type IUserPermissions,
  type IAction,
  type IResource,
  type IFilterObject,
  type IAuthorizedUserAssignment,
  type IAuthorizedUsersResult,
  type ILocalRoleAssignment,
  type ILocalRoleAssignmentsQuery,
  type TenantDetails,
  type TenantPermissions,
  type ResourcePermissions,
} from '#src/enforcement/interfaces';
export {
  PermitConnectionError,
  PermitError,
  PermitPDPStatusError,
} from '#src/enforcement/enforcer';
export {
  type Context,
  type CheckConfig,
  type CheckUrlConfig,
  type GetUserPermissionsConfig,
} from '#src/utils/context';
export {
  ApiContext,
  ApiContextLevel,
  PermitContextError,
  PermitContextChangeError,
  ApiKeyLevel,
} from '#src/api/context';
export { PermitApiError, type FormattedAxiosError } from '#src/api/base';
export { type ApiValidationIssue } from '#src/utils/diagnostics';
export {
  type IRetryConditionError,
  type IRetryConfig,
  type RetryConditionFn,
  RETRYABLE_STATUS_CODES,
} from '#src/utils/retry';

const CLOUD_PDP_HOST = 'cloudpdp.api.permit.io';

export interface IPermitClient extends IEnforcer {
  /**
   * Access the SDK configuration using this property.
   * Once the SDK is initialized, the configuration is read-only.
   */
  readonly config: IPermitConfig;

  /**
   * Access the Permit REST API using this property.
   */
  api: IPermitApi;

  /**
   * Access the Permit Elements API using this property.
   */
  elements: IPermitElementsApi;
}

/**
 * The `Permit` class represents the main entry point for interacting with the Permit.io SDK.
 * The SDK constructor expects {@link IPermitOptions}; effective settings are validated and frozen.
 *
 * Example usage:
 *
 * ```typescript
 * import { Permit } from 'permitio';
 *
 * const permit = new Permit({
 *   // this is typically the same API Key you would use for the PDP container
 *   token: "[YOUR_API_KEY]",
 *   // in production, you might need to change this url to fit your deployment
 *   pdp: "http://localhost:7766",
 *   // see IPermitOptions for logging, retry, tenancy and other settings
 * });
 *
 * // creates (or updates) a user on that can be assigned roles and permissions
 * const { user } = await permit.api.users.sync({
 *   // the user key must be a unique id of the user
 *   key: 'auth0|elon',
 *   // optional params
 *   email: 'elonmusk@tesla.com',
 *   first_name: 'Elon',
 *   last_name: 'Musk',
 *   // user attributes can be used in attribute-based access-control policies
 *   attributes: {
 *     age: 50,
 *     favoriteColor: 'red',
 *   },
 * });
 *
 * // 'document' is the protected resource we are enforcing access to
 * const resource = 'document';
 * // the action the user is trying to do on the resource
 * const action = 'read';
 *
 * const permitted = await permit.check(user, action, resource);
 * if (permitted) {
 *     console.log('User is authorized to read a document.');
 * } else {
 *     console.log('User is not authorized to read a document.');
 * }
 * ```
 */
export class Permit implements IPermitClient {
  private logger: pino.Logger;
  private enforcer: IEnforcer;

  /**
   * Access the SDK configuration using this property.
   * Once the SDK is initialized, the configuration is read-only.
   *
   * Usage example:
   *
   * ```typescript
   * const pdpUrl = permit.config.pdp;
   * ```
   */
  public readonly config: IPermitConfig;

  /**
   * Access the Permit REST API using this property.
   *
   * Usage example:
   *
   * ```typescript
   * const role = await permit.api.roles.create({ key: 'viewer', name: 'Viewer' });
   * ```
   */
  public readonly api: IPermitApi;

  /**
   * Access the Permit Elements API using this property.
   *
   * Usage example:
   *
   * ```typescript
   * const login = await permit.elements.loginAs({ userId: 'alice', tenantId: 'east' });
   * ```
   */
  public readonly elements: IPermitElementsApi;

  /**
   * Constructs a new instance of the {@link Permit} class with the specified configuration.
   *
   * @param config - The configuration for the Permit SDK.
   * @throws TypeError When effective constructor options are invalid.
   */
  constructor(config: IPermitOptions = {}) {
    this.config = ConfigFactory.build(config);
    Object.defineProperty(this, 'config', { writable: false, configurable: false });
    this.logger = LoggerFactory.createLogger(this.config);
    const resolvedRetryConfig = resolveRetryConfig(this.config.retry);
    // Spread skips the non-enumerable renderers, so the REST copy defines them again.
    const restConfig = withRedactedField(
      {
        ...this.config,
        axiosInstance: createOwnedTransport({
          caller: this.config.axiosInstance,
          logger: this.logger,
          retry: {
            ...resolvedRetryConfig,
            retryMethods: resolvedRetryConfig.retryMethods.filter(
              (method) => method !== 'POST' && method !== 'PATCH',
            ),
          },
          name: 'API',
          ...(this.config.apiTimeout !== undefined && {
            defaults: { timeout: this.config.apiTimeout },
          }),
          requireJson: true,
          apiKey: this.config.token,
        }),
      },
      'token',
    );
    this.api = new ApiClient(restConfig, this.logger);
    this.enforcer = new Enforcer(this.config, this.logger);
    this.elements = new ElementsClient(restConfig, this.logger);

    const apiUrl = new URL(this.config.apiUrl);
    if (apiUrl.username !== '' || apiUrl.password !== '') {
      this.logger.warn(
        { apiUrl: apiUrl.origin },
        'apiUrl has a user name or password, which replaces the API key: every REST API call ' +
          'will fail with HTTP 401. Remove the user name and password from apiUrl.',
      );
    }

    // Where the SDK sends requests, and nothing else: never the token or other settings. Origins
    // only, since a base URL's path can hold a value that a later request marks private.
    const pdp = new URL(this.config.pdp);
    this.logger.debug(
      { pdp: pdp.origin, apiUrl: new URL(this.config.apiUrl).origin },
      'Permit.io SDK initialized',
    );
    if (this.config.proxyFactsViaPdp && pdp.hostname === CLOUD_PDP_HOST) {
      this.logger.warn(
        { pdp: pdp.origin },
        'proxyFactsViaPdp is on, but pdp is the cloud PDP, which does not serve the facts ' +
          'routes: every users, tenants, roleAssignments, resourceInstances and ' +
          'relationshipTuples call sent to it will fail with HTTP 404. Point pdp at a ' +
          'container PDP, or turn proxyFactsViaPdp off to send facts to the Permit REST API.',
      );
    }
  }

  /**
   * Checks if a `user` is authorized to perform an `action` on a `resource` within the specified
   * context.
   *
   * @param user     - The user object representing the user.
   * @param action   - The action to be performed on the resource.
   * @param resource - The resource object representing the resource.
   * @param context  - The context object representing the context in which the action is performed.
   * @param config   - Per-call options: `useOpa` sends the check to OPA, and `timeout` and
   *   `throwOnError` override the SDK settings for this call.
   * @returns `true` if the user is authorized, `false` otherwise.
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   *   request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP returned an unexpected status code or response
   *   body.
   */
  public async check(
    user: string | IUser,
    action: string,
    resource: string | IResource,
    context?: Context | undefined,
    config?: CheckConfig | undefined,
  ): Promise<boolean> {
    return await this.enforcer.check(user, action, resource, context, config);
  }

  /**
   * Checks a full URL against URL mappings on a compatible Permit container PDP.
   *
   * @param user - User key or attributes.
   * @param httpMethod - HTTP method string, sent unchanged without an invented method enum.
   * @param url - Absolute URI, 1..65536 Unicode characters, sent unchanged; it is not fetched.
   * @param config - Tenant, context, timeout/error policy; unsupported OPA always rejects.
   * @returns Literal allow decision, or false for ordinary failures in non-throwing mode.
   * @throws {PermitError} For invalid input, input that cannot be JSON-serialized,
   *   or a missing tenant with default tenancy disabled.
   * @throws {PermitPDPStatusError} For malformed decisions or unavailable 404/405/501 regardless
   *   of error policy; other rejected responses throw in throwing mode.
   * @throws {PermitConnectionError} On connection/timeout failure in throwing mode.
   */
  public async checkUrl(
    user: IUser | string,
    httpMethod: string,
    url: string,
    config?: CheckUrlConfig,
  ): Promise<boolean> {
    return await this.enforcer.checkUrl(user, httpMethod, url, config);
  }

  /**
   * Checks multiple requests within the specified context.
   *
   * @param checks   - The check requests. Each request's `context` overrides the method `context`.
   * @param context  - Context applied to every check in this call. It overrides the global context,
   * and each check's own `context` overrides it. Contexts merge key by key: a nested object under
   * the same key replaces the lower-precedence one instead of merging into it.
   * @param config   - Per-call `timeout` and `throwOnError`, overriding the SDK settings for this
   *   call. `useOpa: true` is unsupported: it throws in throwing mode and denies every position
   *   otherwise.
   * @returns array containing `true` if the user is authorized, `false` otherwise for each check
   *   request.
   * @throws {@link PermitError} if an array position holds no check object with a string or object
   * `user` and `resource` and a string `action` (such as a hole, `null`, a primitive or `{}`); in
   * non-throwing mode every position is denied instead.
   * @throws {@link PermitError} if `checks` is not an array, or for an invalid per-call timeout,
   *   regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   *   request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP returned an unexpected status code or response
   *   body.
   */
  public async bulkCheck(
    checks: ICheckQuery[],
    context?: Context | undefined,
    config?: CheckConfig | undefined,
  ): Promise<boolean[]> {
    return await this.enforcer.bulkCheck(checks, context, config);
  }

  /**
   * Returns the full PDP result for users authorized to perform an action on a resource.
   *
   * @param action - Action to evaluate.
   * @param resource - Resource type, type:key string, or resource attributes and tenant.
   * @param context - Request context overriding existing global context.
   * @param config - Timeout/error policy; unsupported useOpa:true always rejects.
   * @returns The validated result or a normalized empty result in non-throwing mode.
   * @throws {PermitError} For unsupported OPA or invalid resource strings regardless of policy;
   *   for non-JSON input in throwing mode.
   * @throws {PermitError} For an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {PermitConnectionError} On an operational failure in throwing mode.
   * @throws {PermitPDPStatusError} On a rejected or malformed response in throwing mode.
   */
  public async getAuthorizedUsers(
    action: string,
    resource: IResource | string,
    context?: Context,
    config?: CheckConfig,
  ): Promise<IAuthorizedUsersResult> {
    return await this.enforcer.getAuthorizedUsers(action, resource, context, config);
  }

  /**
   * Returns a user's role-derived tenants from a container PDP that serves `/user-tenants`.
   *
   * @param user - User key or attributes.
   * @param context - Request context overriding existing global context.
   * @param config - Timeout/error policy; unsupported useOpa:true always rejects.
   * @returns Validated tenants, or [] on operational failure in non-throwing mode.
   * @throws {PermitError} For unsupported OPA regardless of policy; for non-JSON input in throwing
   *   mode.
   * @throws {PermitError} For an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {PermitPDPStatusError} For an unavailable 404/405/501 endpoint regardless of error
   *   policy, or other rejected/malformed responses in throwing mode.
   * @throws {PermitConnectionError} On an operational failure in throwing mode.
   */
  public async getUserTenants(
    user: IUser | string,
    context?: Context,
    config?: CheckConfig,
  ): Promise<TenantDetails[]> {
    return await this.enforcer.getUserTenants(user, context, config);
  }

  /**
   * Returns one page of role assignments cached by a compatible container PDP.
   *
   * @param query - Key filters and pagination; defaults to page 1 and page size 30, maximum 100.
   * @param config - Timeout/error policy; useOpa:true is unsupported and always rejects.
   * @returns Complete local rows, or [] on ordinary operational failure in non-throwing mode.
   *   Omitted tenant is unfiltered. There is no automatic pagination or cache synchronization.
   * @throws {PermitError} For invalid input or unsupported OPA, regardless of error policy.
   * @throws {PermitPDPStatusError} For malformed responses or unavailable 404/405/501 endpoints
   *   regardless of policy; for other rejected responses in throwing mode.
   * @throws {PermitConnectionError} On operational failure in throwing mode.
   */
  public async getLocalRoleAssignments(
    query?: ILocalRoleAssignmentsQuery,
    config?: CheckConfig,
  ): Promise<ILocalRoleAssignment[]> {
    return await this.enforcer.getLocalRoleAssignments(query, config);
  }

  /**
   * Filters objects through bulk authorization while retaining original references and order.
   *
   * @param user - User key or attributes.
   * @param action - Action to evaluate for every object.
   * @param objects - Dense readonly array; extra fields remain in returned objects only.
   * @param context - Shared request context; an object's context overrides it.
   * @param config - Bulk timeout/error policy; unsupported OPA queries always reject.
   * @returns Authorized original objects from a synchronous snapshot, including duplicates.
   * @throws {PermitError} Regardless of policy for unsupported OPA, a user that is not a string or
   *   object, an action that is not a string, a non-array or an invalid slot; for non-JSON input in
   *   throwing mode.
   * @throws {PermitError} For an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {PermitConnectionError} On an operational failure in throwing mode.
   * @throws {PermitPDPStatusError} On rejected/malformed bulk responses in throwing mode.
   */
  public async filterObjects<T extends IFilterObject>(
    user: IUser | string,
    action: string,
    objects: readonly T[],
    context?: Context,
    config?: CheckConfig,
  ): Promise<T[]> {
    return await this.enforcer.filterObjects(user, action, objects, context, config);
  }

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
  public async checkAllTenants(
    user: IUser | string,
    action: string,
    resource: IResource | string,
    context?: Context | undefined,
    sdk?: string | undefined,
  ): Promise<TenantDetails[]> {
    return await this.enforcer.checkAllTenants(user, action, resource, context, sdk);
  }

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
   *   permissions.
   * @throws {@link PermitError} for an invalid per-call timeout, regardless of `throwOnError`.
   * @throws {@link PermitConnectionError} if an error occurs while sending the authorization
   *   request to the PDP.
   * @throws {@link PermitPDPStatusError} if the PDP returned an unexpected status code or response
   *   body.
   */
  public async getUserPermissions(
    user: IUser | string,
    tenants?: string[],
    resources?: string[],
    resource_types?: string[],
    config?: GetUserPermissionsConfig,
  ): Promise<IUserPermissions> {
    return await this.enforcer.getUserPermissions(user, tenants, resources, resource_types, config);
  }
}
