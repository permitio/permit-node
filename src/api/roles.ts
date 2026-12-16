import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  RolesApi as AutogenRolesApi,
  BulkOperationsApi,
  type PaginatedResultRoleRead,
  type RoleCreate,
  type RoleCreateBulk,
  type RoleCreateBulkOperationResult,
  type RoleRead,
  type RoleUpdate,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi, type IPaginationExtended, type ReturnPaginationType } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export {
  type RoleCreate,
  type RoleCreateBulk,
  type RoleCreateBulkOperationResult,
  type RoleRead,
  type RoleUpdate,
  type PaginatedResultRoleRead,
} from '#src/openapi/index';

/** Filters and pagination for role listing. */
export interface IListRoles extends IPaginationExtended {
  /** Text to find in the role name or key. */
  search?: string;
}

export interface IRolesApi {
  /**
   * Retrieves a list of roles.
   *
   * Accepts optional filters and pagination settings; see {@link IListRoles}.
   * @returns Role rows by default, or the counted page when includeTotalCount is true.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(): Promise<RoleRead[]>;
  list<T extends IListRoles>(
    params?: T,
  ): Promise<ReturnPaginationType<T, PaginatedResultRoleRead, RoleRead[]>>;

  /**
   * Retrieves a role by its key.
   *
   * @param roleKey The key of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get(roleKey: string): Promise<RoleRead>;

  /**
   * Retrieves a role by its key.
   * Alias for the {@link get} method.
   *
   * @param roleKey The key of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey(roleKey: string): Promise<RoleRead>;

  /**
   * Retrieves a role by its ID.
   * Alias for the {@link get} method.
   *
   * @param roleId The ID of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById(roleId: string): Promise<RoleRead>;

  /**
   * Creates a new role.
   *
   * @param roleData The data for the new role.
   * @returns A promise that resolves to the created role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(roleData: RoleCreate): Promise<RoleRead>;

  /**
   * Creates or replaces tenant and resource roles in the selected environment.
   * With REST retries enabled, a retried PUT can replay a request the server already applied, so
   * the `created` and `updated` classification is reliable only when nothing retries the PUT:
   * neither the SDK `retry` option nor retry logic in a supplied `axiosInstance`.
   * @param roles - Role definitions; omit resource for a tenant role, or supply its resource key.
   * @returns The complete published result containing created and updated string arrays.
   * @throws {@link PermitApiError} If the API rejects the definitions or denies write access.
   * @throws {@link PermitContextError} If the environment or API key scope is insufficient.
   */
  bulkCreateOrReplace(roles: RoleCreateBulk[]): Promise<RoleCreateBulkOperationResult>;

  /**
   * Updates a role.
   *
   * @param roleKey The key of the role.
   * @param roleData The updated data for the role.
   * @returns A promise that resolves to the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update(roleKey: string, roleData: RoleUpdate): Promise<RoleRead>;

  /**
   * Deletes a role.
   *
   * @param roleKey The key of the role to delete.
   * @returns A promise that resolves when the role is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(roleKey: string): Promise<void>;

  /**
   * Assigns permissions to a role.
   * @param roleKey - The key of the role.
   * @param permissions - An array of permission keys (<resourceKey:actionKey>) to be assigned to
   *   the role.
   * @returns A promise that resolves to a RoleRead object representing the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  assignPermissions(roleKey: string, permissions: string[]): Promise<RoleRead>;

  /**
   * Removes permissions from a role.
   * @param roleKey - The key of the role.
   * @param permissions - An array of permission keys (<resourceKey:actionKey>) to be removed from
   *   the role.
   * @returns A promise that resolves to a RoleRead object representing the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  removePermissions(roleKey: string, permissions: string[]): Promise<RoleRead>;
}

/**
 * The RolesApi class provides methods for interacting with Permit Roles.
 */
export class RolesApi extends BasePermitApi implements IRolesApi {
  private roles: AutogenRolesApi;
  private readonly bulkOperationsApi: BulkOperationsApi;

  /**
   * Creates an instance of the RolesApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.roles = new AutogenRolesApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
    this.bulkOperationsApi = new BulkOperationsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of roles.
   *
   * Accepts optional filters and pagination settings; see {@link IListRoles}.
   * @returns Role rows by default, or the counted page when includeTotalCount is true.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(): Promise<RoleRead[]>;
  public async list<T extends IListRoles>(
    params?: T,
  ): Promise<ReturnPaginationType<T, PaginatedResultRoleRead, RoleRead[]>>;
  public async list(params?: IListRoles): Promise<PaginatedResultRoleRead | RoleRead[]> {
    const { search, page = 1, perPage = 100, includeTotalCount } = params ?? {};
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.listRoles({
          ...this.config.apiContext.environmentContext,
          ...(search !== undefined && { search }),
          page,
          perPage,
          ...(includeTotalCount !== undefined && { includeTotalCount }),
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a role by its key.
   *
   * @param roleKey The key of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get(roleKey: string): Promise<RoleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.getRole({
          ...this.config.apiContext.environmentContext,
          roleId: roleKey,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a role by its key.
   * Alias for the {@link get} method.
   *
   * @param roleKey The key of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey(roleKey: string): Promise<RoleRead> {
    return await this.get(roleKey);
  }

  /**
   * Retrieves a role by its ID.
   * Alias for the {@link get} method.
   *
   * @param roleId The ID of the role.
   * @returns A promise that resolves to the role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById(roleId: string): Promise<RoleRead> {
    return await this.get(roleId);
  }

  /**
   * Creates a new role.
   *
   * @param roleData The data for the new role.
   * @returns A promise that resolves to the created role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(roleData: RoleCreate): Promise<RoleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.createRole({
          ...this.config.apiContext.environmentContext,
          roleCreate: roleData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IRolesApi.bulkCreateOrReplace} */
  public async bulkCreateOrReplace(
    roles: RoleCreateBulk[],
  ): Promise<RoleCreateBulkOperationResult> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkCreateOrReplaceRoles({
          ...this.config.apiContext.environmentContext,
          roleCreateBulkOperation: { operations: roles },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a role.
   *
   * @param roleKey The key of the role.
   * @param roleData The updated data for the role.
   * @returns A promise that resolves to the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update(roleKey: string, roleData: RoleUpdate): Promise<RoleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.updateRole({
          ...this.config.apiContext.environmentContext,
          roleId: roleKey,
          roleUpdate: roleData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a role.
   *
   * @param roleKey The key of the role to delete.
   * @returns A promise that resolves when the role is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(roleKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.roles.deleteRole({
        ...this.config.apiContext.environmentContext,
        roleId: roleKey,
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Assigns permissions to a role.
   * @param roleKey - The key of the role.
   * @param permissions - An array of permission keys (<resourceKey:actionKey>) to be assigned to
   *   the role.
   * @returns A promise that resolves to a RoleRead object representing the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async assignPermissions(roleKey: string, permissions: string[]): Promise<RoleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.assignPermissionsToRole({
          ...this.config.apiContext.environmentContext,
          roleId: roleKey,
          addRolePermissions: {
            permissions,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Removes permissions from a role.
   * @param roleKey - The key of the role.
   * @param permissions - An array of permission keys (<resourceKey:actionKey>) to be removed from
   *   the role.
   * @returns A promise that resolves to a RoleRead object representing the updated role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async removePermissions(roleKey: string, permissions: string[]): Promise<RoleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roles.removePermissionsFromRole({
          ...this.config.apiContext.environmentContext,
          roleId: roleKey,
          removeRolePermissions: {
            permissions,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
