import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  type AccessRequestApproved,
  type AccessRequestCanceled,
  type AccessRequestDenied,
  type AccessRequestRead,
  type AccessRequestReview,
  type AccessRequestReviewDeny,
  type AccessRequestUserCreate,
  AccessRequestsEAPApi as AutogenAccessRequestsApi,
  type PaginatedResultAccessRequestList,
  type RequestStatus,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import { BasePermitApi, type IPagination } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export {
  type AccessRequestApproved,
  type AccessRequestCanceled,
  type AccessRequestCreateDetails,
  type AccessRequestDenied,
  type AccessRequestDetails,
  type AccessRequestList,
  type AccessRequestRead,
  type AccessRequestReview,
  type AccessRequestReviewDeny,
  type AccessRequestUserCreate,
  type PaginatedResultAccessRequestList,
  RequestStatus,
  RequestType,
} from '#src/openapi/index';

/**
 * Who an access request call acts as, in which tenant, and through which element.
 *
 * Each field is a key or ID, other than `.` and `..`. `elementsConfig` and `tenant` have only
 * letters, digits and the characters `|@+-._`, and `user` has any character but `/`. Another value
 * throws a `TypeError` and sends nothing.
 *
 * Early access: the API may change, and this type with it, also in a minor release.
 */
export interface IAccessRequestScope {
  /** Key or ID of the Elements config: the element that the access requests are filed through. */
  elementsConfig: string;
  /**
   * Key or ID of the user the call acts as: the one who asks for the role, or the one who reviews
   * the request. Each method says which.
   */
  user: string;
  /** Key or ID of the tenant the user acts in. The user must belong to it. */
  tenant: string;
}

/**
 * Filters and pagination for {@link IAccessRequestsApi.list}.
 *
 * Early access: the API may change, and this type with it, also in a minor release.
 */
export interface IListAccessRequests extends IPagination {
  /** Only the requests with this status, such as `'pending'`. */
  status?: RequestStatus;
  /** Only the requests for this role, by key or ID. */
  role?: string;
  /** Only the requests for a role on this resource type, by key or ID. */
  resource?: string;
  /**
   * For an element of resource instances (ReBAC), the resource instance whose requests to list, by
   * ID or by its key alone, such as `readme`, not `document:readme`. The API requires it for such
   * an element; leave it out for an element of tenants.
   */
  resourceInstance?: string;
}

/**
 * Files and reviews access requests: a user asks for a role, and a reviewer grants or refuses it.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 *
 * An access request asks for a role in a tenant or, through an element of resource instances
 * (ReBAC), for a role on one resource instance. While it is pending, the requester can cancel it,
 * and a reviewer can deny it or approve it. Approving it assigns the role to the requester.
 *
 * Every call acts as the user its {@link IAccessRequestScope} names. The API decides what the call
 * may do from that user's roles in the tenant and the permission levels the element gives those
 * roles, as the element's own interface does for that user.
 *
 * These calls need only the API key, on your server. To act with the Elements login of a user, use
 * `permit.elements.accessRequests`, which sends that user's token in place of the API key.
 *
 * Requests go to the Permit REST API, also with `proxyFactsViaPdp` on.
 */
export interface IAccessRequestsApi {
  /**
   * Lists the access requests filed through an element that the user may see.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element, the user who looks at the requests, and the tenant. The user's
   *   permission level in the element decides which requests the API returns.
   * @param params - Optional filters; page defaults to 1 and perPage to 100, the maximum.
   * @returns One page of access requests, with the total count. Each one names its requester, by
   *   `requesting_user_id`, email and names, and its tenant, by ID, in
   *   `access_request_details.tenant`. A server that shows the list for one tenant filters on it.
   * @throws TypeError If a scope field is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the user
   *   does not belong to the tenant, 403 when their permission level does not let them see
   *   requests, or 404 when there is no such element, role or resource.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  list(
    scope: IAccessRequestScope,
    params?: IListAccessRequests,
  ): Promise<PaginatedResultAccessRequestList>;

  /**
   * Gets an access request, for a user who may review it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element the request was filed through, a user who may review the request,
   *   and the tenant.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @returns The access request.
   * @throws TypeError If a scope field or `accessRequestId` is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the user
   *   does not belong to the tenant, 403 when their permission level does not let them review the
   *   request, or 404 when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  get(scope: IAccessRequestScope, accessRequestId: string): Promise<AccessRequestRead>;

  /**
   * Files an access request, as the user who asks for the role.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The request is pending until a reviewer approves or denies it, or the user cancels it.
   *
   * @param scope - The element to file the request through, the user who asks for the role, and
   *   the tenant, which must be the tenant the request names.
   * @param accessRequest - The `tenant` and the `role` in `access_request_details`, by key or ID,
   *   and an optional `reason` for the reviewers. Through an element of resource instances
   *   (ReBAC), the details also name the `resource` and the `resource_instance` the role is on;
   *   through an element of tenants, leave both out.
   * @returns The pending access request.
   * @throws TypeError If a scope field is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the user
   *   does not belong to the tenant, 403 when the request names another tenant, or 404 when there
   *   is no such element, role or resource.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  create(
    scope: IAccessRequestScope,
    accessRequest: AccessRequestUserCreate,
  ): Promise<AccessRequestRead>;

  /**
   * Approves a pending access request, as its reviewer, and grants the role it asks for.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The API assigns the role to the requester, in the tenant of the request or, through an element
   * of resource instances (ReBAC), on its resource instance. To grant another role, first change
   * the request with `permit.elements.accessRequests.updateReviewer()`, which takes the
   * reviewer's Elements login.
   *
   * @param scope - The element the request was filed through, the user who reviews the request,
   *   and the tenant. No one may approve a request they filed.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees.
   * @returns The approved access request, with its reviewer and review time.
   * @throws TypeError If a scope field or `accessRequestId` is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the
   *   reviewer does not belong to the tenant, 403 when the request is not pending, was filed by
   *   the reviewer, or asks for a role that the reviewer's permission level does not let them
   *   grant, or 404 when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  approve(
    scope: IAccessRequestScope,
    accessRequestId: string,
    review?: Omit<AccessRequestReview, 'role'>,
  ): Promise<AccessRequestApproved>;

  /**
   * Denies a pending access request, as its reviewer. No role is granted.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element the request was filed through, the user who reviews the request,
   *   and the tenant. No one may deny a request they filed.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees.
   * @returns The denied access request, with its reviewer and review time.
   * @throws TypeError If a scope field or `accessRequestId` is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the
   *   reviewer does not belong to the tenant, 403 when the request is not pending, was filed by
   *   the reviewer, or asks for a role that the reviewer's permission level does not let them
   *   grant, or 404 when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  deny(
    scope: IAccessRequestScope,
    accessRequestId: string,
    review?: AccessRequestReviewDeny,
  ): Promise<AccessRequestDenied>;

  /**
   * Cancels a pending access request, as the user who filed it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element the request was filed through, the user who filed the request, and
   *   the tenant. The user's permission level in the element must be 1 or 2.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @returns The canceled access request.
   * @throws TypeError If a scope field or `accessRequestId` is not a key or ID. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the user
   *   does not belong to the tenant, 403 when the request is not pending, another user filed it or
   *   the user has another permission level, or 404 when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context or API key scope is insufficient.
   */
  cancel(scope: IAccessRequestScope, accessRequestId: string): Promise<AccessRequestCanceled>;
}

// The characters of tenant and element keys and of IDs.
const KEY_OR_ID = /^(?!\.{1,2}$)[A-Za-z0-9|@+\-._]+$/u;

/**
 * Checks an element or tenant key, or an ID, that goes into the request path.
 *
 * @internal
 * @param name - The argument's name, for the error message.
 * @param value - The key or ID the caller passed.
 * @returns The same value.
 * @throws TypeError When the value has another character, or is empty, `.` or `..`.
 */
export function keyOrId(name: string, value: string): string {
  if (typeof value === 'string' && KEY_OR_ID.test(value)) return value;
  throw new TypeError(
    `Invalid ${name}: expected a key or ID of only letters, digits and the characters |@+-._, ` +
      'other than . and ..',
  );
}

/** Checks a user key or ID. A user key can have more characters than the other keys. */
function userKeyOrId(value: string): string {
  if (typeof value === 'string' && !/^\.{0,2}\n?$|\//u.test(value)) return value;
  throw new TypeError('Invalid user: expected a key or ID without a /, other than . and ..');
}

function scopePath({ elementsConfig, user, tenant }: IAccessRequestScope) {
  return {
    elementsConfigId: keyOrId('elementsConfig', elementsConfig),
    userId: userKeyOrId(user),
    tenantId: keyOrId('tenant', tenant),
  };
}

function requestPath(scope: IAccessRequestScope, accessRequestId: string) {
  return { ...scopePath(scope), accessRequestId: keyOrId('accessRequestId', accessRequestId) };
}

/**
 * Direct API-key client for six of the seven facts access request operations.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 */
export class AccessRequestsApi extends BasePermitApi implements IAccessRequestsApi {
  private readonly accessRequests: AutogenAccessRequestsApi;

  /**
   * Creates the access request client.
   * @param config - The SDK configuration and selected API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.accessRequests = new AutogenAccessRequestsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /** {@inheritDoc IAccessRequestsApi.list} */
  public async list(
    scope: IAccessRequestScope,
    params: IListAccessRequests = {},
  ): Promise<PaginatedResultAccessRequestList> {
    const path = scopePath(scope);
    const { status, role, resource, resourceInstance, page = 1, perPage = 100 } = params;
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.listAccessRequests({
          ...this.config.apiContext.environmentContext,
          ...path,
          ...(status !== undefined && { status }),
          ...(role !== undefined && { role }),
          ...(resource !== undefined && { resource }),
          ...(resourceInstance !== undefined && { resourceInstanceId: resourceInstance }),
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IAccessRequestsApi.get} */
  public async get(
    scope: IAccessRequestScope,
    accessRequestId: string,
  ): Promise<AccessRequestRead> {
    const path = requestPath(scope, accessRequestId);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.getAccessRequest({
          ...this.config.apiContext.environmentContext,
          ...path,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IAccessRequestsApi.create} */
  public async create(
    scope: IAccessRequestScope,
    accessRequest: AccessRequestUserCreate,
  ): Promise<AccessRequestRead> {
    const path = scopePath(scope);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.createAccessRequest({
          ...this.config.apiContext.environmentContext,
          ...path,
          accessRequestUserCreate: accessRequest,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IAccessRequestsApi.approve} */
  public async approve(
    scope: IAccessRequestScope,
    accessRequestId: string,
    review: Omit<AccessRequestReview, 'role'> = {},
  ): Promise<AccessRequestApproved> {
    const path = requestPath(scope, accessRequestId);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.approveAccessRequest({
          ...this.config.apiContext.environmentContext,
          ...path,
          accessRequestReview: review,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IAccessRequestsApi.deny} */
  public async deny(
    scope: IAccessRequestScope,
    accessRequestId: string,
    review: AccessRequestReviewDeny = {},
  ): Promise<AccessRequestDenied> {
    const path = requestPath(scope, accessRequestId);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.denyAccessRequest({
          ...this.config.apiContext.environmentContext,
          ...path,
          accessRequestReviewDeny: review,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IAccessRequestsApi.cancel} */
  public async cancel(
    scope: IAccessRequestScope,
    accessRequestId: string,
  ): Promise<AccessRequestCanceled> {
    const path = requestPath(scope, accessRequestId);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.accessRequests.cancelAccessRequest({
          ...this.config.apiContext.environmentContext,
          ...path,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
