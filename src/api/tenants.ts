import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  TenantsApi as AutogenTenantsApi,
  BulkOperationsApi,
  type PaginatedResultTenantRead as GeneratedPaginatedResultTenantRead,
  type TenantRead as GeneratedTenantRead,
  type TenantCreate,
  type TenantUpdate,
  type UserCreate,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import type { PaginatedResultUserRead, UserRead } from '#src/api/users';

import {
  BaseFactsPermitAPI,
  type IPagination,
  type IWaitForSync,
  sdkConfiguration,
} from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export { type TenantCreate, type TenantUpdate } from '#src/openapi/index';

export type { PaginatedResultUserRead } from '#src/api/users';

/** A tenant response with an optional caller-declared attribute shape; no runtime validation. */
export interface TenantRead<Attributes extends object = object> extends GeneratedTenantRead {
  /** Attribute values in the caller's declared shape, or null when the tenant has none. */
  attributes?: Attributes | null;
}

/** The full tenant page with the selected attribute shape on every returned tenant. */
export interface PaginatedResultTenantRead<
  Attributes extends object = object,
> extends GeneratedPaginatedResultTenantRead {
  data: TenantRead<Attributes>[];
}

export interface IListTenantUsers extends IPagination {
  tenantKey: string;
  search?: string;
  role?: string;
  /**
   * Includes resource instance roles in each user's associated tenant details.
   * The API defaults to false; the result remains the full paginated envelope.
   */
  includeResourceInstanceRoles?: boolean;
}

/**
 * Tenant list filters and pagination. `list()` takes `includeTotalCount` separately, so a value
 * of this type selects the tenant-array result.
 */
export interface IListTenantsParams extends IPagination {
  search?: string;
}

export interface ITenantsApi extends IWaitForSync {
  /**
   * Retrieves a list of tenants.
   *
   * @param params Filtering and pagination options, @see {@link IListTenantsParams}, plus
   *   `includeTotalCount`: true returns the full page with total_count; false or omitted returns
   *   tenant rows, matching the API's false default.
   * @returns Tenant rows by default, or the complete page when includeTotalCount is true.
   * A dynamic or optional boolean flag gives the union of both result shapes.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list<Attributes extends object = object>(
    params: IListTenantsParams & { includeTotalCount: true },
  ): Promise<PaginatedResultTenantRead<Attributes>>;
  list<Attributes extends object = object>(
    params?: IListTenantsParams & { includeTotalCount?: false },
  ): Promise<TenantRead<Attributes>[]>;
  list<Attributes extends object = object>(
    params?: IListTenantsParams & { includeTotalCount?: boolean },
  ): Promise<TenantRead<Attributes>[] | PaginatedResultTenantRead<Attributes>>;

  /**
   * Retrieves a list of users for a given tenant.
   *
   * @param params - pagination and filtering params.
   * @returns A promise that resolves to a PaginatedResultUserRead object containing the list of
   *   tenant users.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  listTenantUsers<Attributes extends object = object>(
    params: IListTenantUsers,
  ): Promise<PaginatedResultUserRead<Attributes>>;

  /**
   * Creates a new user and associates it with a tenant, without requiring a role assignment.
   * Uses the control-plane API even when facts proxying or waitForSync is enabled.
   * The acknowledgement does not guarantee that the PDP has synchronized the membership.
   * @param tenantKey - The existing tenant key or ID.
   * @param userData - New user data; role_assignments is optional.
   * @returns The created user, including its tenant membership.
   * @throws {@link PermitApiError} If the user already exists, the tenant is missing,
   * or the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  addUser<Attributes extends object = object>(
    tenantKey: string,
    userData: UserCreate,
  ): Promise<UserRead<Attributes>>;

  /**
   * Retrieves a tenant by its key.
   *
   * @param tenantKey The key of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get<Attributes extends object = object>(tenantKey: string): Promise<TenantRead<Attributes>>;

  /**
   * Retrieves a tenant by its key.
   * Alias for the {@link get} method.
   *
   * @param tenantKey The key of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey<Attributes extends object = object>(tenantKey: string): Promise<TenantRead<Attributes>>;

  /**
   * Retrieves a tenant by its ID.
   * Alias for the {@link get} method.
   *
   * @param tenantId The ID of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById<Attributes extends object = object>(tenantId: string): Promise<TenantRead<Attributes>>;

  /**
   * Creates a new tenant.
   *
   * @param tenantData The data for the new tenant.
   * @returns A promise that resolves to the created tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create<Attributes extends object = object>(
    tenantData: TenantCreate,
  ): Promise<TenantRead<Attributes>>;

  /**
   * Updates a tenant.
   *
   * @param tenantKey The key of the tenant.
   * @param tenantData The updated data for the tenant.
   * @returns A promise that resolves to the updated tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update<Attributes extends object = object>(
    tenantKey: string,
    tenantData: TenantUpdate,
  ): Promise<TenantRead<Attributes>>;

  /**
   * Deletes a tenant.
   *
   * @param tenantKey The key of the tenant to delete.
   * @returns A promise that resolves when the tenant is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(tenantKey: string): Promise<void>;

  /**
   * Deletes a user from a given tenant (also removes all roles granted to the user in that tenant).
   *
   * @param tenantKey - The key of the tenant from which the user will be deleted.
   * @param userKey - The key of the user to be deleted.
   * @returns A promise that resolves when the user is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  deleteTenantUser(tenantKey: string, userKey: string): Promise<void>;

  /**
   * Creates tenants in bulk.
   *
   * With `proxyFactsViaPdp` on, the request goes through the PDP, which forwards it without waiting
   * for the change, so `waitForSync()` has no effect on it.
   *
   * @param tenants The tenants to create.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API rejects the request, such as one with an empty array.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkCreate(tenants: TenantCreate[]): Promise<object>;

  /**
   * Deletes tenants in bulk.
   *
   * With `proxyFactsViaPdp` on, the request goes through the PDP, which forwards it without waiting
   * for the change, so `waitForSync()` has no effect on it.
   *
   * @param tenantKeys The keys or IDs of the tenants to delete.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API rejects the request, such as one with an empty array.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkDelete(tenantKeys: string[]): Promise<object>;
}

/**
 * The TenantsApi class provides methods for interacting with Permit Tenants.
 */
export class TenantsApi extends BaseFactsPermitAPI implements ITenantsApi {
  private tenants: AutogenTenantsApi;
  private membership: AutogenTenantsApi;
  private readonly bulkOperationsApi: BulkOperationsApi;

  /**
   * Creates an instance of the TenantsApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.membership = new AutogenTenantsApi(
      sdkConfiguration({
        basePath: this.config.apiUrl,
        accessToken: this.config.token,
        baseOptions: {
          headers: {
            'X-Permit-SDK-Version':
              this.openapiClientConfig.baseOptions.headers['X-Permit-SDK-Version'],
          },
        },
      }),
      BASE_PATH,
      this.config.axiosInstance,
    );
    this.tenants = new AutogenTenantsApi(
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
   * Retrieves a list of tenants.
   *
   * @param params Filtering and pagination options, @see {@link IListTenantsParams}, plus
   *   `includeTotalCount`: true returns the full page with total_count; false or omitted returns
   *   tenant rows, matching the API's false default.
   * @returns Tenant rows by default, or the complete page when includeTotalCount is true.
   * A dynamic or optional boolean flag gives the union of both result shapes.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public list<Attributes extends object = object>(
    params: IListTenantsParams & { includeTotalCount: true },
  ): Promise<PaginatedResultTenantRead<Attributes>>;
  public list<Attributes extends object = object>(
    params?: IListTenantsParams & { includeTotalCount?: false },
  ): Promise<TenantRead<Attributes>[]>;
  public list<Attributes extends object = object>(
    params?: IListTenantsParams & { includeTotalCount?: boolean },
  ): Promise<TenantRead<Attributes>[] | PaginatedResultTenantRead<Attributes>>;
  public async list<Attributes extends object = object>(
    params?: IListTenantsParams & { includeTotalCount?: boolean },
  ): Promise<TenantRead<Attributes>[] | PaginatedResultTenantRead<Attributes>> {
    const { page = 1, perPage = 100, ...options } = { ...params };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const response = (
        await this.tenants.listTenants({
          ...options,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data;
      if (options.includeTotalCount === true) {
        return response as PaginatedResultTenantRead<Attributes>;
      }
      return (Array.isArray(response) ? response : response.data) as TenantRead<Attributes>[];
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Creates a new user and associates it with a tenant, without requiring a role assignment.
   * Uses the control-plane API even when facts proxying or waitForSync is enabled.
   * The acknowledgement does not guarantee that the PDP has synchronized the membership.
   * @param tenantKey - The existing tenant key or ID.
   * @param userData - New user data; role_assignments is optional.
   * @returns The created user, including its tenant membership.
   * @throws {@link PermitApiError} If the user already exists, the tenant is missing,
   * or the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  public async addUser<Attributes extends object = object>(
    tenantKey: string,
    userData: UserCreate,
  ): Promise<UserRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.membership.addUserToTenant({
          ...this.config.apiContext.environmentContext,
          tenantId: this.factsPathKey('addUserToTenant', 'tenantId', tenantKey, false),
          userCreate: userData,
        })
      ).data as UserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a list of users for a given tenant.
   *
   * @param __namedParameters - Tenant key, pagination, and filtering options.
   * @returns A promise that resolves to a PaginatedResultUserRead object containing the list of
   *   tenant users.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async listTenantUsers<Attributes extends object = object>({
    tenantKey,
    page = 1,
    perPage = 100,
    ...params
  }: IListTenantUsers): Promise<PaginatedResultUserRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.tenants.listTenantUsers({
          ...params,
          ...this.config.apiContext.environmentContext,
          tenantId: this.factsPathKey('listTenantUsers', 'tenantId', tenantKey, false),
          page,
          perPage,
        })
      ).data as PaginatedResultUserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a tenant by its key.
   *
   * @param tenantKey The key of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get<Attributes extends object = object>(
    tenantKey: string,
  ): Promise<TenantRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.tenants.getTenant({
          ...this.config.apiContext.environmentContext,
          tenantId: this.factsPathKey('getTenant', 'tenantId', tenantKey),
        })
      ).data as TenantRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a tenant by its key.
   * Alias for the {@link get} method.
   *
   * @param tenantKey The key of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey<Attributes extends object = object>(
    tenantKey: string,
  ): Promise<TenantRead<Attributes>> {
    return await this.get<Attributes>(tenantKey);
  }

  /**
   * Retrieves a tenant by its ID.
   * Alias for the {@link get} method.
   *
   * @param tenantId The ID of the tenant.
   * @returns A promise that resolves to the tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById<Attributes extends object = object>(
    tenantId: string,
  ): Promise<TenantRead<Attributes>> {
    return await this.get<Attributes>(tenantId);
  }

  /**
   * Creates a new tenant.
   *
   * @param tenantData The data for the new tenant.
   * @returns A promise that resolves to the created tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create<Attributes extends object = object>(
    tenantData: TenantCreate,
  ): Promise<TenantRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.tenants.createTenant({
          ...this.config.apiContext.environmentContext,
          tenantCreate: tenantData,
        })
      ).data as TenantRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a tenant.
   *
   * @param tenantKey The key of the tenant.
   * @param tenantData The updated data for the tenant.
   * @returns A promise that resolves to the updated tenant.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update<Attributes extends object = object>(
    tenantKey: string,
    tenantData: TenantUpdate,
  ): Promise<TenantRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.tenants.updateTenant({
          ...this.config.apiContext.environmentContext,
          tenantId: this.factsPathKey('updateTenant', 'tenantId', tenantKey),
          tenantUpdate: tenantData,
        })
      ).data as TenantRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a tenant.
   *
   * @param tenantKey The key of the tenant to delete.
   * @returns A promise that resolves when the tenant is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(tenantKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.tenants.deleteTenant({
        ...this.config.apiContext.environmentContext,
        tenantId: this.factsPathKey('deleteTenant', 'tenantId', tenantKey),
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a user from a given tenant (also removes all roles granted to the user in that tenant).
   *
   * @param tenantKey - The key of the tenant from which the user will be deleted.
   * @param userKey - The key of the user to be deleted.
   * @returns A promise that resolves when the user is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async deleteTenantUser(tenantKey: string, userKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.tenants.deleteTenantUser({
        ...this.config.apiContext.environmentContext,
        tenantId: this.factsPathKey('deleteTenantUser', 'tenantId', tenantKey, false),
        userId: this.factsPathKey('deleteTenantUser', 'userId', userKey),
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc ITenantsApi.bulkCreate} */
  public async bulkCreate(tenants: TenantCreate[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkCreateTenants({
          ...this.config.apiContext.environmentContext,
          tenantCreateBulkOperation: { operations: tenants },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc ITenantsApi.bulkDelete} */
  public async bulkDelete(tenantKeys: string[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkDeleteTenants({
          ...this.config.apiContext.environmentContext,
          tenantDeleteBulkOperation: { idents: tenantKeys },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
