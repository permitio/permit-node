import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import { MembersApi as AutogenMembersApi, type OrgMemberReadWithGrants } from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import { BasePermitApi, type IPagination } from '#src/api/base';

/**
 * Optional filters and pagination for listing members. The filters take IDs, not keys. They match
 * grants of every `access_level`, also `no_access`, and leave out each member's unrelated grants.
 */
export interface IListMembers extends IPagination {
  /** Project UUID: lists the members with a grant on the whole project or organization. */
  projId?: string;
  /** Environment UUID: lists the members with a grant on it, its project or organization. */
  envId?: string;
}

/**
 * Reads the members of an organization, who sign in to the Permit dashboard, and their grants. The
 * users of your application are in `permit.api.users`.
 *
 * The client's token can be an API key or the access token of a signed-in dashboard member. These
 * methods do not look up the token's scope; the API decides what it may access.
 */
export interface IMembersApi {
  /**
   * Lists the members of one organization, each with their grants in it.
   *
   * With an API key, that is the key's organization. With a member's token, the API chooses one of
   * the member's organizations: the `organization_id` of the grants says which one it is, and a
   * member without an organization gets only themself, without grants. To list a given
   * organization, use an API key of it.
   *
   * A member whose grants all have the `access_level` `no_access` is listed too, but has no access.
   * The list also includes invited people who have never signed in to Permit: their `identities` is
   * empty, and their `invite` can be null. The `invite` of a member who was invited has an
   * `invite_code`. Treat it as a secret: do not log it or show it to other users.
   *
   * The API currently returns every match in each answer, whatever page you request, so do not
   * request pages until one is empty.
   *
   * @param params - Optional filters and pagination; page defaults to 1 and perPage to 100, the
   *   maximum.
   * @returns The members, without a total count.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 403 when the token
   *   is not an admin of the organization, or of the project or environment in the filter, or 404
   *   when that organization has no such project or environment.
   */
  list(params?: IListMembers): Promise<OrgMemberReadWithGrants[]>;

  /**
   * Gets the signed-in member whose access token this client uses, with their grants in every
   * organization. A grant names its organization, project and environment by ID; the API sets
   * their keys and names only in the results of {@link IMembersApi.list}. A grant can name an
   * organization that `permit.api.organizations.get` answers 404 for: one that is being deleted, or
   * where the member's grants all have the `access_level` `no_access`.
   * @returns The member and their grants.
   * @throws {@link PermitApiError} If the API rejects the request, such as with 401 when the token
   *   is invalid or expired, or 403 when it is an API key.
   */
  getAuthenticated(): Promise<OrgMemberReadWithGrants>;
}

/** Direct control-plane client for listing members and reading the signed-in one. */
export class MembersApi extends BasePermitApi implements IMembersApi {
  private readonly members: AutogenMembersApi;

  /**
   * Creates the members client.
   * @param config - The SDK configuration; these methods do not initialize its API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.members = new AutogenMembersApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /** {@inheritDoc IMembersApi.list} */
  public async list(params: IListMembers = {}): Promise<OrgMemberReadWithGrants[]> {
    const { projId, envId, page = 1, perPage = 100 } = params;
    try {
      return (
        await this.members.listOrganizationMembers({
          ...(projId !== undefined && { projectId: projId }),
          ...(envId !== undefined && { envId }),
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IMembersApi.getAuthenticated} */
  public async getAuthenticated(): Promise<OrgMemberReadWithGrants> {
    try {
      return (await this.members.getAuthenticatedMember()).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
