import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  RoleAssignmentsApi as AutogenRoleAssignmentsApi,
  UsersApi as AutogenUsersApi,
  type PaginatedResultUserRead as GeneratedPaginatedResultUserRead,
  type UserRead as GeneratedUserRead,
  type PaginatedResultRoleAssignmentDetailedRead,
  type PaginatedResultRoleAssignmentRead,
  type RoleAssignmentCreate,
  type RoleAssignmentDetailedRead,
  type RoleAssignmentRead,
  type RoleAssignmentRemove,
  type SearchOperator,
  type UserCreate,
  type UserUpdate,
} from '#src/openapi/index';
import { BulkOperationsApi } from '#src/openapi/api/bulk-operations-api';
import { BASE_PATH } from '#src/openapi/base';

import { BaseFactsPermitAPI, type IPagination, type IWaitForSync } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';
import type { ReturnListRoleAssignments } from '#src/api/role-assignments';

export {
  type RoleAssignmentCreate,
  type RoleAssignmentRead,
  type RoleAssignmentRemove,
  SearchOperator,
  type UserCreate,
  type UserUpdate,
} from '#src/openapi/index';

/** A user response with an optional caller-declared attribute shape; no runtime validation. */
export interface UserRead<Attributes extends object = object> extends GeneratedUserRead {
  /** Attribute values in the caller's declared shape, or null when the user has none. */
  attributes?: Attributes | null;
}

/** The full user page with the same attribute shape on each returned user. */
export interface PaginatedResultUserRead<
  Attributes extends object = object,
> extends GeneratedPaginatedResultUserRead {
  data: UserRead<Attributes>[];
}

export interface ICreateOrUpdateUserResult<Attributes extends object = object> {
  /**
   * the created or updated user
   */
  user: UserRead<Attributes>;

  /**
   * Whether the API answered HTTP 201 (created) rather than 200 (replaced). With REST retries
   * enabled, a retried PUT can replay a request the server already applied, so the final attempt
   * reports 200 for a user an earlier attempt created. Treat it as reliable only when nothing
   * retries the PUT: neither the SDK `retry` option nor retry logic in a supplied `axiosInstance`.
   */
  created: boolean;
}

export interface IBaseGetUserRoles {
  /**
   * id or key of the user
   * @type {string}
   */
  readonly user: string;

  /**
   * optional tenant filter, will only return role assignments granted in that tenant (id or key).
   * @type {string}
   */
  readonly tenant?: string;

  /**
   * Whether to return full details about the user, tenant and role
   * @type {boolean}
   * @default false
   */
  readonly detailed?: boolean;

  /**
   * If true, returns the list of role assignments and the total count.
   * @type {boolean}
   * @default false
   */
  readonly includeTotalCount?: boolean;

  /**
   * Page number of the results to fetch, starting at 1.
   * @type {number}
   * @default 1
   */
  readonly page?: number;

  /**
   * The number of results per page (max 1000).
   * @type {number}
   * @default 100
   */
  readonly perPage?: number;
}

export interface IUsersListParams extends IPagination {
  search?: string;
  /**
   * Matches search against user keys, emails and names using the selected operator.
   * The API defaults to `contains` when this option is omitted.
   */
  searchOperator?: SearchOperator;
  role?: string;
  /**
   * Includes resource instance roles in each user's associated tenant details.
   * The API defaults to false; the list result remains the full paginated envelope.
   */
  includeResourceInstanceRoles?: boolean;
}

export interface IUsersApi extends IWaitForSync {
  /**
   * Retrieves a list of users.
   *
   * @param params Filtering and pagination options, @see {@link IUsersListParams}
   * @returns A promise that resolves to a PaginatedResultUserRead object containing the list of
   *   users.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list<Attributes extends object = object>(
    params?: IUsersListParams,
  ): Promise<PaginatedResultUserRead<Attributes>>;

  /**
   * Retrieves a user by its key.
   *
   * @param userKey The key of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  get<Attributes extends object = object>(userKey: string): Promise<UserRead<Attributes>>;

  /**
   * Retrieves a user by its key.
   * Alias for the {@link get} method.
   *
   * @param userKey The key of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  getByKey<Attributes extends object = object>(userKey: string): Promise<UserRead<Attributes>>;

  /**
   * Retrieves a user by its ID.
   * Alias for the {@link get} method.
   *
   * @param userId The ID of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the ID is empty, `.` or `..`, or has a refused character such as `/`.
   */
  getById<Attributes extends object = object>(userId: string): Promise<UserRead<Attributes>>;

  /**
   * Creates a new user.
   *
   * @param userData The data for the new user.
   * @returns A promise that resolves to the created user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create<Attributes extends object = object>(userData: UserCreate): Promise<UserRead<Attributes>>;

  /**
   * Updates a user.
   *
   * @param userKey The key of the user.
   * @param userData The updated data for the user.
   * @returns A promise that resolves to the updated user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  update<Attributes extends object = object>(
    userKey: string,
    userData: UserUpdate,
  ): Promise<UserRead<Attributes>>;

  /**
   * Synchronizes user data by creating or updating a user.
   *
   * `created` reports the status of the final attempt: with REST retries enabled, a replayed PUT
   * can report `false` for a user an earlier attempt created. It is reliable only when nothing
   * retries the PUT: neither the SDK `retry` option nor retry logic in a supplied `axiosInstance`.
   *
   * @param userData - The data of the user to be synchronized.
   * @returns A promise that resolves with the result of the user creation or update operation.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  sync<Attributes extends object = object>(
    userData: UserCreate,
  ): Promise<ICreateOrUpdateUserResult<Attributes>>;

  /**
   * Deletes a user.
   *
   * @param userKey The key of the user to delete.
   * @returns A promise that resolves when the user is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  delete(userKey: string): Promise<void>;

  /**
   * Assigns a role to a user in the scope of a given tenant.
   *
   * @param assignment - The role assignment details.
   * @returns A promise that resolves with the assigned role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  assignRole(assignment: RoleAssignmentCreate): Promise<RoleAssignmentRead>;

  /**
   * Unassigns a role from a user in the scope of a given tenant.
   *
   * @param unassignment - The role unassignment details.
   * @returns A promise that resolves when the role is successfully unassigned from the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  unassignRole(unassignment: RoleAssignmentRemove): Promise<void>;

  /**
   * Retrieves the roles assigned to a user in a given tenant (if the tenant filter is provided)
   * or across all tenants (if the tenant filter in not provided).
   *
   * @param params - The filters for retrieving role assignments.
   * @returns Plain role assignment rows, or detailed rows when `detailed` is true; when
   * `includeTotalCount` is true, the counted page of those rows instead.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getAssignedRoles<T extends IBaseGetUserRoles>(params: T): Promise<ReturnListRoleAssignments<T>>;

  /**
   * Creates users in bulk.
   *
   * @param users The array of users to create.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkUserCreate(users: UserCreate[]): Promise<object>;

  /**
   * Deletes users in bulk.
   *
   * @param userKeys The array of user keys to delete.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkUserDelete(userKeys: string[]): Promise<object>;

  /**
   * Replaces users in bulk.
   *
   * If a user exists, it will be replaced. Otherwise, it will be created.
   *
   * @param users The array of users to replace.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkUserReplace(users: UserCreate[]): Promise<object>;
}

/**
 * The UsersApi class provides methods for interacting with Permit Users.
 */
export class UsersApi extends BaseFactsPermitAPI implements IUsersApi {
  private users: AutogenUsersApi;
  private roleAssignments: AutogenRoleAssignmentsApi;
  private bulkOperationsApi: BulkOperationsApi;

  /**
   * Creates an instance of the UsersApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.users = new AutogenUsersApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
    this.roleAssignments = new AutogenRoleAssignmentsApi(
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
   * Retrieves a list of users.
   *
   * @param params Filtering and pagination options, @see {@link IUsersListParams}
   * @returns A promise that resolves to a PaginatedResultUserRead object containing the list of
   *   users.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list<Attributes extends object = object>(
    params?: IUsersListParams,
  ): Promise<PaginatedResultUserRead<Attributes>> {
    const { page = 1, perPage = 100, ...filters } = { ...params };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.users.listUsers({
          ...filters,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data as PaginatedResultUserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a user by its key.
   *
   * @param userKey The key of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async get<Attributes extends object = object>(
    userKey: string,
  ): Promise<UserRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.users.getUser({
          ...this.config.apiContext.environmentContext,
          userId: this.factsPathKey('getUser', 'userId', userKey),
        })
      ).data as UserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a user by its key.
   * Alias for the {@link get} method.
   *
   * @param userKey The key of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async getByKey<Attributes extends object = object>(
    userKey: string,
  ): Promise<UserRead<Attributes>> {
    return await this.get<Attributes>(userKey);
  }

  /**
   * Retrieves a user by its ID.
   * Alias for the {@link get} method.
   *
   * @param userId The ID of the user.
   * @returns A promise that resolves to the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the ID is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async getById<Attributes extends object = object>(
    userId: string,
  ): Promise<UserRead<Attributes>> {
    return await this.get<Attributes>(userId);
  }

  /**
   * Creates a new user.
   *
   * @param userData The data for the new user.
   * @returns A promise that resolves to the created user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create<Attributes extends object = object>(
    userData: UserCreate,
  ): Promise<UserRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.users.createUser({
          ...this.config.apiContext.environmentContext,
          userCreate: userData,
        })
      ).data as UserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a user.
   *
   * @param userKey The key of the user.
   * @param userData The updated data for the user.
   * @returns A promise that resolves to the updated user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async update<Attributes extends object = object>(
    userKey: string,
    userData: UserUpdate,
  ): Promise<UserRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.users.updateUser({
          ...this.config.apiContext.environmentContext,
          userId: this.factsPathKey('updateUser', 'userId', userKey),
          userUpdate: userData,
        })
      ).data as UserRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Synchronizes user data by creating or updating a user.
   *
   * `created` reports the status of the final attempt: with REST retries enabled, a replayed PUT
   * can report `false` for a user an earlier attempt created. It is reliable only when nothing
   * retries the PUT: neither the SDK `retry` option nor retry logic in a supplied `axiosInstance`.
   *
   * @param userData - The data of the user to be synchronized.
   * @returns A promise that resolves with the result of the user creation or update operation.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async sync<Attributes extends object = object>(
    userData: UserCreate,
  ): Promise<ICreateOrUpdateUserResult<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const response = await this.users.replaceUser({
        ...this.config.apiContext.environmentContext,
        userId: this.factsPathKey('replaceUser', 'userId', userData.key),
        userCreate: userData,
      });
      return {
        user: response.data as UserRead<Attributes>,
        created: response.status === 201,
      };
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a user.
   *
   * @param userKey The key of the user to delete.
   * @returns A promise that resolves when the user is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   * @throws RequiredError If the key is empty, `.` or `..`, or has a refused character such as `/`.
   */
  public async delete(userKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.users.deleteUser({
        ...this.config.apiContext.environmentContext,
        userId: this.factsPathKey('deleteUser', 'userId', userKey),
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Assigns a role to a user in the scope of a given tenant.
   *
   * @param assignment - The role assignment details.
   * @returns A promise that resolves with the assigned role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async assignRole(assignment: RoleAssignmentCreate): Promise<RoleAssignmentRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roleAssignments.assignRole({
          ...this.config.apiContext.environmentContext,
          roleAssignmentCreate: assignment,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Unassigns a role from a user in the scope of a given tenant.
   *
   * @param unassignment - The role unassignment details.
   * @returns A promise that resolves when the role is successfully unassigned from the user.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async unassignRole(unassignment: RoleAssignmentRemove): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.roleAssignments.unassignRole({
        ...this.config.apiContext.environmentContext,
        roleAssignmentRemove: unassignment,
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Creates users in bulk.
   *
   * @param users The array of users to create.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkUserCreate(users: UserCreate[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkCreateUsers({
          ...this.config.apiContext.environmentContext,
          userCreateBulkOperation: {
            operations: users,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes users in bulk.
   *
   * @param userKeys The array of user keys to delete.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkUserDelete(userKeys: string[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkDeleteUsers({
          ...this.config.apiContext.environmentContext,
          userDeleteBulkOperation: {
            idents: userKeys,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Replaces users in bulk.
   *
   * If a user exists, it will be replaced. Otherwise, it will be created.
   *
   * @param users The array of users to replace.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkUserReplace(users: UserCreate[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkReplaceUsers({
          ...this.config.apiContext.environmentContext,
          userReplaceBulkOperation: {
            operations: users,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves the roles assigned to a user in a given tenant (if the tenant filter is provided)
   * or across all tenants (if the tenant filter in not provided).
   *
   * @param params - The filters for retrieving role assignments.
   * @returns Plain role assignment rows, or detailed rows when `detailed` is true; when
   * `includeTotalCount` is true, the counted page of those rows instead.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getAssignedRoles<T extends IBaseGetUserRoles>(
    params: T,
  ): Promise<ReturnListRoleAssignments<T>>;
  public async getAssignedRoles({
    user,
    tenant,
    page = 1,
    perPage = 100,
    detailed = false,
    includeTotalCount = false,
  }: IBaseGetUserRoles): Promise<
    | RoleAssignmentRead[]
    | RoleAssignmentDetailedRead[]
    | PaginatedResultRoleAssignmentRead
    | PaginatedResultRoleAssignmentDetailedRead
  > {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roleAssignments.listRoleAssignments({
          ...this.config.apiContext.environmentContext,
          user: [user],
          ...(tenant !== undefined && { tenant: [tenant] }),
          page,
          perPage,
          detailed,
          includeTotalCount,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
