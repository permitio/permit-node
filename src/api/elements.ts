import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import { AuthenticationApi, type EmbeddedLoginRequestOutput } from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi } from '#src/api/base';
import {
  ElementsAccessRequestsApi,
  ElementsOperationApprovalsApi,
  type IElementsAccessRequestsApi,
  type IElementsOperationApprovalsApi,
} from '#src/api/elements-requests';

/**
 * Represents the response returned by the `loginAs` method of the `ElementsClient` class, with
 * additional content.
 */
export interface EmbeddedLoginRequestOutputWithContent extends EmbeddedLoginRequestOutput {
  content?: any;
}

/**
 * Interface for interacting with the Permit Elements API.
 */
export interface IPermitElementsApi {
  /**
   * Logs in as a user in the context of a specific tenant.
   * @param loginData - The login data containing the user key and tenant key.
   * @returns The embedded login authentication session data.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   */
  loginAs({ userId, tenantId }: loginAsSchema): Promise<EmbeddedLoginRequestOutputWithContent>;

  /**
   * Files and reviews access requests with the token of a user's Elements login. Use
   * `permit.api.accessRequests` to do it with the API key alone.
   *
   * Early access: the API may change, and this client with it, also in a minor release.
   */
  readonly accessRequests: IElementsAccessRequestsApi;

  /**
   * Files and reviews operation approvals with the token of a user's Elements login.
   *
   * Early access: the API may change, and this client with it, also in a minor release.
   */
  readonly operationApprovals: IElementsOperationApprovalsApi;
}

/**
 * Represents the possible error messages returned by the Elements API.
 */
export enum ElementsApiErrors {
  USER_NOT_FOUND = 'User not found',
  TENANT_NOT_FOUND = 'Tenant not found',
  INVALID_PERMISSION_LEVEL = 'Invalid user permission level',
  FORBIDDEN_ACCESS = 'Forbidden access',
}

/**
 * Input schema of the {@link ElementsClient.loginAs} method.
 */
export interface loginAsSchema {
  /**
   * The key (or ID) of the user the element will log in as.
   */
  userId: string;
  /**
   * The key (or ID) of the active tenant for the logged in user.
   * The embedded user will only be able to access the active tenant.
   */
  tenantId: string;
}

/**
 * API client for interacting with the Permit Elements API.
 */
export class ElementsClient extends BasePermitApi implements IPermitElementsApi {
  private authApi: AuthenticationApi;
  /** {@inheritDoc IPermitElementsApi.accessRequests} */
  public readonly accessRequests: IElementsAccessRequestsApi;
  /** {@inheritDoc IPermitElementsApi.operationApprovals} */
  public readonly operationApprovals: IElementsOperationApprovalsApi;

  /**
   * Creates an instance of the ElementsClient.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.authApi = new AuthenticationApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
    this.accessRequests = new ElementsAccessRequestsApi(config, logger);
    this.operationApprovals = new ElementsOperationApprovalsApi(config, logger);
  }

  /**
   * Logs in as a user in the context of a specific tenant.
   * @param loginData - The login data containing the user key and tenant key.
   * @returns The embedded login authentication session data.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   */
  public async loginAs({
    userId,
    tenantId,
  }: loginAsSchema): Promise<EmbeddedLoginRequestOutputWithContent> {
    try {
      const response = await this.authApi.elementsLoginAs({
        userLoginRequestInput: {
          user_id: userId,
          tenant_id: tenantId,
        },
      });
      return {
        ...response.data,
        content: { url: response.data.redirect_url },
      };
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
