import type { AxiosResponse, RawAxiosRequestConfig } from 'axios';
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
  OperationApprovalEAPApi as AutogenOperationApprovalsApi,
  type Configuration,
  type OperationApprovalApproved,
  type OperationApprovalCanceled,
  type OperationApprovalDenied,
  type OperationApprovalRead,
  type OperationApprovalReview,
  type OperationApprovalUserCreate,
  type PaginatedResultAccessRequestList,
  type PaginatedResultOperationApprovalList,
  type RequestStatus,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import { type IListAccessRequests, keyOrId } from '#src/api/access-requests';
import { BasePermitApi, type IPagination, sdkConfiguration } from '#src/api/base';
import { ApiContextLevel } from '#src/api/context';

export {
  type OperationApprovalApproved,
  type OperationApprovalCanceled,
  type OperationApprovalCreateDetails,
  type OperationApprovalDenied,
  type OperationApprovalDetails,
  type OperationApprovalList,
  type OperationApprovalRead,
  type OperationApprovalReview,
  type OperationApprovalUserCreate,
  type PaginatedResultOperationApprovalList,
} from '#src/openapi/index';

/**
 * The element a call goes through, and the Elements login it acts as.
 *
 * Early access: the API may change, and this type with it, also in a minor release.
 */
export interface IElementsScope {
  /**
   * Key or ID of the Elements config, of only letters, digits and the characters `|@+-._`, other
   * than `.` and `..`.
   */
  elementsConfig: string;
  /**
   * The user's Elements token: the `element_bearer_token` that `permit.elements.loginAs()` returns.
   * It says which user the call acts as, and in which tenant.
   *
   * It is a credential. The SDK sends it in place of the API key, does not keep it, and replaces it
   * with `[REDACTED]` in its logs and errors.
   */
  elementsToken: string;
}

/**
 * Filters and pagination for {@link IElementsAccessRequestsApi.list}.
 *
 * Early access: the API may change, and this type with it, also in a minor release.
 */
export interface IListElementsAccessRequests extends IListAccessRequests {
  /** Only the requests for a role in this tenant, by key or ID. */
  tenant?: string;
}

/**
 * Filters and pagination for {@link IElementsOperationApprovalsApi.list}.
 *
 * Early access: the API may change, and this type with it, also in a minor release.
 */
export interface IListOperationApprovals extends IPagination {
  /** Only the approvals with this status, such as `'pending'`. */
  status?: RequestStatus;
  /** Only the approvals on this resource type, by key or ID. */
  resource?: string;
  /**
   * Only the approvals on this resource instance, by ID or by its key alone, such as `readme`, not
   * `document:readme`.
   */
  resourceInstance?: string;
}

/**
 * Files and reviews access requests as a user who is logged in to Permit Elements.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 *
 * Every call needs that user's Elements token, which `permit.elements.loginAs()` returns, and acts
 * as that user in the tenant of the login, as the element's own interface does. When your server
 * has no login and names the user itself, use `permit.api.accessRequests`, which needs only the
 * API key.
 *
 * The SDK uses its API key only to look up the environment, which must be the one of the login: use
 * an environment-level key, or select the environment of a broader key. Requests go to the Permit
 * REST API, also with `proxyFactsViaPdp` on.
 */
export interface IElementsAccessRequestsApi {
  /**
   * Lists the access requests that the logged-in user may see.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * Unlike `permit.api.accessRequests.list()`, the list is not limited to the requests filed
   * through the element. Pass filters, such as the `tenant` of the login, to narrow it.
   *
   * @param scope - The element whose permission levels apply, and the user's login. A user whose
   *   permission level lets them review requests sees the requests of other users too; another user
   *   sees at most the requests they filed.
   * @param params - Optional filters; page defaults to 1 and perPage to 100, the maximum. A request
   *   filed through an element of tenants is stored on the built-in tenant resource, so a
   *   `resource` filter that names another resource leaves it out.
   * @returns One page of access requests, with the total count. Each one names its requester, by
   *   `requesting_user_id`, email and names.
   * @throws TypeError If `elementsConfig` is not a key or ID, or `elementsToken` is not a token.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the user's permission level does not let them see requests, or
   *   404 when there is no such element, tenant, role or resource.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  list(
    scope: IElementsScope,
    params?: IListElementsAccessRequests,
  ): Promise<PaginatedResultAccessRequestList>;

  /**
   * Gets an access request, for a logged-in user who may review it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element whose permission levels apply, and the reviewer's login.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @returns The access request.
   * @throws TypeError If `elementsConfig` or `accessRequestId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the user's permission level does not let them review the
   *   request, or 404 when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  get(scope: IElementsScope, accessRequestId: string): Promise<AccessRequestRead>;

  /**
   * Files an access request, as the logged-in user who asks for the role.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The request is pending until a reviewer approves or denies it, or the user cancels it.
   *
   * @param scope - The element to file the request through, and the login of the user who asks.
   * @param accessRequest - The `tenant` and the `role` in `access_request_details`, by key or ID,
   *   and an optional `reason` for the reviewers. The tenant must be the one of the login. Through
   *   an element of resource instances (ReBAC), the details also name the `resource` and the
   *   `resource_instance` the role is on; through an element of tenants, the API ignores the
   *   `resource`.
   * @returns The pending access request.
   * @throws TypeError If `elementsConfig` is not a key or ID, or `elementsToken` is not a token.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the request names another tenant than the login's, or 404 when
   *   there is no such element, role or resource.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  create(scope: IElementsScope, accessRequest: AccessRequestUserCreate): Promise<AccessRequestRead>;

  /**
   * Changes a pending access request, as its logged-in reviewer: the role it asks for, or the
   * reviewer's comment. The request stays pending.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element whose permission levels apply, and the reviewer's login.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @param review - A `role`, by key or ID, to grant in place of the one the request asks for, and
   *   a `reviewer_comment`, which the requester sees. The request keeps its role when `role` is
   *   left out, but an earlier comment is removed when `reviewer_comment` is left out.
   * @returns The access request, still pending.
   * @throws TypeError If `elementsConfig` or `accessRequestId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the request is not pending or the reviewer's permission level
   *   does not let them grant the role, or 404 when there is no such element, request or role.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  updateReviewer(
    scope: IElementsScope,
    accessRequestId: string,
    review: AccessRequestReview,
  ): Promise<AccessRequestRead>;

  /**
   * Approves a pending access request, as its logged-in reviewer, and grants the role it asks for.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The API assigns the role to the requester, in the tenant of the request or, through an element
   * of resource instances (ReBAC), on its resource instance. To grant another role, first change
   * the request with `permit.elements.accessRequests.updateReviewer()`.
   *
   * @param scope - The element whose permission levels apply, and the reviewer's login. No one may
   *   approve a request they filed.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees. It replaces an
   *   earlier one, also when it is left out.
   * @returns The approved access request, with its reviewer and review time.
   * @throws TypeError If `elementsConfig` or `accessRequestId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the request is not pending, was filed by the reviewer, or asks
   *   for a role that the reviewer's permission level does not let them grant, or 404 when there is
   *   no such element or request.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  approve(
    scope: IElementsScope,
    accessRequestId: string,
    review?: Omit<AccessRequestReview, 'role'>,
  ): Promise<AccessRequestApproved>;

  /**
   * Denies a pending access request, as its logged-in reviewer. No role is granted.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element whose permission levels apply, and the reviewer's login. No one may
   *   deny a request they filed.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees. It replaces an
   *   earlier one, also when it is left out.
   * @returns The denied access request, with its reviewer and review time.
   * @throws TypeError If `elementsConfig` or `accessRequestId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the request is not pending, was filed by the reviewer, or asks
   *   for a role that the reviewer's permission level does not let them grant, or 404 when there is
   *   no such element or request.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  deny(
    scope: IElementsScope,
    accessRequestId: string,
    review?: AccessRequestReviewDeny,
  ): Promise<AccessRequestDenied>;

  /**
   * Cancels a pending access request, as the logged-in user who filed it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - The element whose permission levels apply, and the login of the user who filed
   *   the request.
   * @param accessRequestId - The `id` of the access request. The API finds it by ID only.
   * @returns The canceled access request.
   * @throws TypeError If `elementsConfig` or `accessRequestId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the request is not pending or another user filed it, or 404
   *   when there is no such element or request.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  cancel(scope: IElementsScope, accessRequestId: string): Promise<AccessRequestCanceled>;
}

/**
 * Files and reviews operation approvals as a user who is logged in to Permit Elements.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 *
 * With an operation approval, a user asks to perform an operation on one resource instance. While
 * it is pending, the requester can cancel it, and a user who holds the reviewer role of the
 * resource on that instance can deny it or approve it. Approving it assigns the requester the
 * approved role of the resource on that instance.
 *
 * Every call needs the user's Elements token, which `permit.elements.loginAs()` returns, and acts
 * as that user in the tenant of the login. The API has no such calls for an API key alone.
 *
 * The SDK uses its API key only to look up the environment, which must be the one of the login: use
 * an environment-level key, or select the environment of a broader key. Requests go to the Permit
 * REST API, also with `proxyFactsViaPdp` on.
 */
export interface IElementsOperationApprovalsApi {
  /**
   * Lists the operation approvals that the logged-in user may review, in the tenant of the login.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The list is not limited to the approvals filed through the element.
   *
   * @param scope - An operation approval element, and the reviewer's login.
   * @param params - Optional filters; page defaults to 1 and perPage to 100, the maximum.
   * @returns One page of operation approvals. `total_count` also counts the approvals that match
   *   the filters and that the user may not review, so a page can hold fewer, or none. Each
   *   approval names its requester, by `requesting_user_id`, email and names, and its resource and
   *   resource instance by key.
   * @throws TypeError If `elementsConfig` is not a key or ID, or `elementsToken` is not a token.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, or 404 when there is no such element, resource or resource instance.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  list(
    scope: IElementsScope,
    params?: IListOperationApprovals,
  ): Promise<PaginatedResultOperationApprovalList>;

  /**
   * Gets an operation approval, for the logged-in user who filed it or who may review it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - An operation approval element, and the user's login.
   * @param operationApprovalId - The `id` of the operation approval. The API finds it by ID only.
   * @returns The operation approval.
   * @throws TypeError If `elementsConfig` or `operationApprovalId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the user neither filed the approval nor may review it, or 404
   *   when there is no such element or approval.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  get(scope: IElementsScope, operationApprovalId: string): Promise<OperationApprovalRead>;

  /**
   * Files an operation approval, as the logged-in user who asks to perform the operation.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The approval is pending until a reviewer approves or denies it, or the user cancels it.
   *
   * @param scope - The operation approval element to file it through, and the login of the user who
   *   asks.
   * @param operationApproval - The `tenant`, the `resource` and an optional `resource_instance` in
   *   `access_request_details`, by key or ID, and an optional `reason` for the reviewers. The
   *   tenant must be the one of the login. The API creates the resource instance in that tenant
   *   when there is none with that key, and one with a key of its own when none is named.
   * @returns The pending operation approval.
   * @throws TypeError If `elementsConfig` is not a key or ID, or `elementsToken` is not a token.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the approval names another tenant than the login's, or 404
   *   when there is no such element, tenant or resource.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  create(
    scope: IElementsScope,
    operationApproval: OperationApprovalUserCreate,
  ): Promise<OperationApprovalRead>;

  /**
   * Sets the reviewer's comment on a pending operation approval, as its logged-in reviewer. The
   * approval stays pending.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - An operation approval element, and the reviewer's login.
   * @param operationApprovalId - The `id` of the operation approval. The API finds it by ID only.
   * @param review - The `reviewer_comment`, which the requester sees. An earlier one is removed
   *   when it is left out.
   * @returns The operation approval, still pending.
   * @throws TypeError If `elementsConfig` or `operationApprovalId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the approval is not pending or the user may not review it, or
   *   404 when there is no such element or approval.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  updateReviewer(
    scope: IElementsScope,
    operationApprovalId: string,
    review: OperationApprovalReview,
  ): Promise<OperationApprovalRead>;

  /**
   * Approves a pending operation approval, as its logged-in reviewer.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * The API assigns the requester the approved role of the resource, on the resource instance of
   * the approval.
   *
   * @param scope - An operation approval element, and the reviewer's login. No one may approve an
   *   operation approval they filed.
   * @param operationApprovalId - The `id` of the operation approval. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees. It replaces an
   *   earlier one, also when it is left out.
   * @returns The approved operation approval, with its reviewer and review time.
   * @throws TypeError If `elementsConfig` or `operationApprovalId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the approval is not pending, was filed by the reviewer, or is
   *   on a resource instance the reviewer may not approve on, or 404 when there is no such element
   *   or approval.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  approve(
    scope: IElementsScope,
    operationApprovalId: string,
    review?: OperationApprovalReview,
  ): Promise<OperationApprovalApproved>;

  /**
   * Denies a pending operation approval, as its logged-in reviewer. No role is granted.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - An operation approval element, and the reviewer's login. No one may deny an
   *   operation approval they filed.
   * @param operationApprovalId - The `id` of the operation approval. The API finds it by ID only.
   * @param review - An optional `reviewer_comment`, which the requester sees. It replaces an
   *   earlier one, also when it is left out.
   * @returns The denied operation approval, with its reviewer and review time.
   * @throws TypeError If `elementsConfig` or `operationApprovalId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the approval is not pending, was filed by the reviewer, or is
   *   on a resource instance the reviewer may not deny on, or 404 when there is no such element or
   *   approval.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  deny(
    scope: IElementsScope,
    operationApprovalId: string,
    review?: OperationApprovalReview,
  ): Promise<OperationApprovalDenied>;

  /**
   * Cancels a pending operation approval, as the logged-in user who filed it.
   *
   * Early access: the API may change, and this method with it, also in a minor release.
   *
   * @param scope - An operation approval element, and the login of the user who filed the approval.
   * @param operationApprovalId - The `id` of the operation approval. The API finds it by ID only.
   * @returns The canceled operation approval.
   * @throws TypeError If `elementsConfig` or `operationApprovalId` is not a key or ID, or
   *   `elementsToken` is not a token. Nothing is sent.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is not a valid login, 403 when the approval is not pending or another user filed it, or 404
   *   when there is no such element or approval.
   * @throws {@link PermitContextError} If the selected context is not an environment.
   */
  cancel(scope: IElementsScope, operationApprovalId: string): Promise<OperationApprovalCanceled>;
}

/** The path parameters that every route of an element has. */
interface ElementPath {
  projId: string;
  envId: string;
  elementsConfigId: string;
}

// Printable ASCII without a space: what an Authorization header carries as one token.
const BEARER_TOKEN = /^[!-~]+$/u;

/** Sends calls as a user who is logged in to Permit Elements, in place of the API key. */
abstract class ElementsLoginApi extends BasePermitApi {
  /** Has no access token: a request can carry the user's token, or no credential at all. */
  protected readonly loginConfiguration: Configuration;

  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.loginConfiguration = sdkConfiguration({
      basePath: this.config.apiUrl,
      baseOptions: this.openapiClientConfig.baseOptions,
    });
  }

  /**
   * Checks the scope before anything is sent, then sends one request with the user's token.
   *
   * @param scope - The element and the user's login.
   * @param request - Sends the request, with the path of the element and the user's credential.
   * @returns The body of the API's answer.
   */
  protected async sendAsUser<T>(
    { elementsConfig, elementsToken }: IElementsScope,
    request: (path: ElementPath, options: RawAxiosRequestConfig) => Promise<AxiosResponse<T>>,
  ): Promise<T> {
    const elementsConfigId = keyOrId('elementsConfig', elementsConfig);
    const headers = { Authorization: `Bearer ${this.userToken(elementsToken)}` };
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const path = { ...this.config.apiContext.environmentContext, elementsConfigId };
      return (await request(path, { headers })).data;
    } catch (error) {
      this.handleApiError(error, [elementsToken]);
    }
  }

  private userToken(value: string): string {
    if (typeof value === 'string' && BEARER_TOKEN.test(value) && value !== this.config.token) {
      return value;
    }
    throw new TypeError(
      'Invalid elementsToken: expected the element_bearer_token that permit.elements.loginAs() ' +
        'returns, of printable ASCII characters without a space. The API key is not one.',
    );
  }
}

// The generator names these operations after their whole routes. The longest name alone is wider
// than a line, so the names are put together here.
const ROUTE = 'V2ElementsProjIdEnvIdConfigElementsConfigIdAccessRequests';
const ONE = `${ROUTE}AccessRequestId` as const;
const OPERATIONS = {
  list: `listAccessRequests${ROUTE}Get`,
  get: `getAccessRequest${ONE}Get`,
  create: `createAccessRequest${ROUTE}Post`,
  updateReviewer: `updateAccessRequestReviewer${ONE}ReviewerPatch`,
  approve: `approveAccessRequest${ONE}ApprovePut`,
  deny: `denyAccessRequest${ONE}DenyPut`,
  cancel: `cancelAccessRequest${ONE}CancelPut`,
} as const;

/**
 * Access request client for the token of an Elements login.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 */
export class ElementsAccessRequestsApi
  extends ElementsLoginApi
  implements IElementsAccessRequestsApi
{
  private readonly accessRequests: AutogenAccessRequestsApi;

  /**
   * Creates the access request client.
   * @param config - The SDK configuration and selected API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.accessRequests = new AutogenAccessRequestsApi(
      this.loginConfiguration,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.list} */
  public async list(
    scope: IElementsScope,
    params: IListElementsAccessRequests = {},
  ): Promise<PaginatedResultAccessRequestList> {
    const { status, tenant, role, resource, resourceInstance, page = 1, perPage = 100 } = params;
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.list](
        {
          ...path,
          ...(status !== undefined && { status }),
          ...(tenant !== undefined && { tenant }),
          ...(role !== undefined && { role }),
          ...(resource !== undefined && { resource }),
          ...(resourceInstance !== undefined && { resourceInstanceId: resourceInstance }),
          page,
          perPage,
        },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.get} */
  public async get(scope: IElementsScope, accessRequestId: string): Promise<AccessRequestRead> {
    const id = keyOrId('accessRequestId', accessRequestId);
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.get]({ ...path, accessRequestId: id }, options),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.create} */
  public async create(
    scope: IElementsScope,
    accessRequest: AccessRequestUserCreate,
  ): Promise<AccessRequestRead> {
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.create](
        { ...path, accessRequestUserCreate: accessRequest },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.updateReviewer} */
  public async updateReviewer(
    scope: IElementsScope,
    accessRequestId: string,
    review: AccessRequestReview,
  ): Promise<AccessRequestRead> {
    const id = keyOrId('accessRequestId', accessRequestId);
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.updateReviewer](
        { ...path, accessRequestId: id, accessRequestReview: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.approve} */
  public async approve(
    scope: IElementsScope,
    accessRequestId: string,
    review: Omit<AccessRequestReview, 'role'> = {},
  ): Promise<AccessRequestApproved> {
    const id = keyOrId('accessRequestId', accessRequestId);
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.approve](
        { ...path, accessRequestId: id, accessRequestReview: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.deny} */
  public async deny(
    scope: IElementsScope,
    accessRequestId: string,
    review: AccessRequestReviewDeny = {},
  ): Promise<AccessRequestDenied> {
    const id = keyOrId('accessRequestId', accessRequestId);
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.deny](
        { ...path, accessRequestId: id, accessRequestReviewDeny: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsAccessRequestsApi.cancel} */
  public async cancel(
    scope: IElementsScope,
    accessRequestId: string,
  ): Promise<AccessRequestCanceled> {
    const id = keyOrId('accessRequestId', accessRequestId);
    return this.sendAsUser(scope, (path, options) =>
      this.accessRequests[OPERATIONS.cancel]({ ...path, accessRequestId: id }, options),
    );
  }
}

/**
 * Operation approval client for the token of an Elements login.
 *
 * Early access: the API may change, and this client with it, also in a minor release.
 */
export class ElementsOperationApprovalsApi
  extends ElementsLoginApi
  implements IElementsOperationApprovalsApi
{
  private readonly operationApprovals: AutogenOperationApprovalsApi;

  /**
   * Creates the operation approval client.
   * @param config - The SDK configuration and selected API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.operationApprovals = new AutogenOperationApprovalsApi(
      this.loginConfiguration,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.list} */
  public async list(
    scope: IElementsScope,
    params: IListOperationApprovals = {},
  ): Promise<PaginatedResultOperationApprovalList> {
    const { status, resource, resourceInstance, page = 1, perPage = 100 } = params;
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.listOperationApprovals(
        {
          ...path,
          ...(status !== undefined && { status }),
          ...(resource !== undefined && { resource }),
          ...(resourceInstance !== undefined && { resourceInstance }),
          page,
          perPage,
        },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.get} */
  public async get(
    scope: IElementsScope,
    operationApprovalId: string,
  ): Promise<OperationApprovalRead> {
    const id = keyOrId('operationApprovalId', operationApprovalId);
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.getOperationApproval({ ...path, operationApprovalId: id }, options),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.create} */
  public async create(
    scope: IElementsScope,
    operationApproval: OperationApprovalUserCreate,
  ): Promise<OperationApprovalRead> {
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.createOperationApproval(
        { ...path, operationApprovalUserCreate: operationApproval },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.updateReviewer} */
  public async updateReviewer(
    scope: IElementsScope,
    operationApprovalId: string,
    review: OperationApprovalReview,
  ): Promise<OperationApprovalRead> {
    const id = keyOrId('operationApprovalId', operationApprovalId);
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.updateOperationApprovalReviewer(
        { ...path, operationApprovalId: id, operationApprovalReview: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.approve} */
  public async approve(
    scope: IElementsScope,
    operationApprovalId: string,
    review: OperationApprovalReview = {},
  ): Promise<OperationApprovalApproved> {
    const id = keyOrId('operationApprovalId', operationApprovalId);
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.approveOperationApproval(
        { ...path, operationApprovalId: id, operationApprovalReview: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.deny} */
  public async deny(
    scope: IElementsScope,
    operationApprovalId: string,
    review: OperationApprovalReview = {},
  ): Promise<OperationApprovalDenied> {
    const id = keyOrId('operationApprovalId', operationApprovalId);
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.denyOperationApproval(
        { ...path, operationApprovalId: id, operationApprovalReview: review },
        options,
      ),
    );
  }

  /** {@inheritDoc IElementsOperationApprovalsApi.cancel} */
  public async cancel(
    scope: IElementsScope,
    operationApprovalId: string,
  ): Promise<OperationApprovalCanceled> {
    const id = keyOrId('operationApprovalId', operationApprovalId);
    return this.sendAsUser(scope, (path, options) =>
      this.operationApprovals.cancelOperationApproval(
        { ...path, operationApprovalId: id },
        options,
      ),
    );
  }
}
