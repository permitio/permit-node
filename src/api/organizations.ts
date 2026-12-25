import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  OrganizationsApi as AutogenOrganizationsApi,
  type OrganizationCreate,
  type OrganizationRead,
  type OrganizationReadWithAPIKey,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import { replaceWithSerializableTypeIfNeeded } from '#src/openapi/common';
import { BasePermitApi, type IPagination } from '#src/api/base';

export {
  BillingTierType,
  type OrganizationCreate,
  type OrganizationRead,
  type OrganizationReadWithAPIKey,
  type UsageLimits,
} from '#src/openapi/index';

/** Text search and pagination for listing organizations. */
export interface IListOrganizations extends IPagination {
  /** Text to find in the organization's name, key or ID. */
  search?: string;
}

/**
 * Lists, gets and creates organizations through the control plane.
 *
 * The client's token can be an API key or the access token of a signed-in dashboard member. These
 * methods do not look up the token's scope; the API decides what it may access.
 */
export interface IOrganizationsApi {
  /**
   * Lists the organizations that the token can access.
   * @param params - Optional search and pagination; page defaults to 1 and perPage to 100, the
   *   maximum.
   * @returns The organizations of the page, without a total count.
   * @throws {@link PermitApiError} If the API denies access or rejects the request.
   */
  list(params?: IListOrganizations): Promise<OrganizationRead[]>;

  /**
   * Gets an organization by its key or ID.
   * @param organizationKey - The organization's key or ID.
   * @returns The organization.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 404 when there is
   *   no such organization or the token cannot access it.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  get(organizationKey: string): Promise<OrganizationRead>;

  /**
   * Creates an organization. The SDK does not retry the request.
   *
   * A signed-in member can access the organization they create with the same token. An API key
   * cannot access the one it creates: `api_key_secret` in the result is the secret of a new API
   * key that can. Store it securely, and do not log it. For a member, `api_key_id` and
   * `api_key_secret` are null.
   *
   * Do not rely on a 409 to notice a `key` that you already used: if your users choose the `key`,
   * keep track of yours and refuse to use one twice.
   *
   * @param organizationData - The key and name of the organization, and optional settings.
   * @returns The organization, with the secret of its API key when an API key created it.
   * @throws {@link PermitApiError} If the data cannot be serialized, or the API rejects the
   *   request, such as with 409 when another organization has the `key`, or 403 when an API key may
   *   not create organizations: Permit adds that permission to a key on request.
   */
  create(organizationData: OrganizationCreate): Promise<OrganizationReadWithAPIKey>;
}

/** Direct control-plane client for listing, getting and creating organizations. */
export class OrganizationsApi extends BasePermitApi implements IOrganizationsApi {
  private readonly organizations: AutogenOrganizationsApi;

  /**
   * Creates the organizations client.
   * @param config - The SDK configuration; these methods do not initialize its API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.organizations = new AutogenOrganizationsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /** {@inheritDoc IOrganizationsApi.list} */
  public async list(params: IListOrganizations = {}): Promise<OrganizationRead[]> {
    const { search, page = 1, perPage = 100 } = params;
    try {
      return (
        await this.organizations.listOrganizations({
          ...(search !== undefined && { search }),
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IOrganizationsApi.get} */
  public async get(organizationKey: string): Promise<OrganizationRead> {
    try {
      return (await this.organizations.getOrganization({ orgId: organizationKey })).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IOrganizationsApi.create} */
  public async create(organizationData: OrganizationCreate): Promise<OrganizationReadWithAPIKey> {
    try {
      // Not structuredClone: it would drop the toJSON method of a setting, such as a database ID.
      const body: OrganizationCreate = JSON.parse(
        JSON.stringify(organizationData ?? null, replaceWithSerializableTypeIfNeeded),
      );
      return (await this.organizations.createOrganization({ organizationCreate: body })).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
