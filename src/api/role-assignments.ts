import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  RoleAssignmentsApi as AutogenRoleAssignmentsApi,
  type BulkRoleAssignmentReport,
  type BulkRoleUnAssignmentReport,
  type MissingUserPolicy,
  type PaginatedResultRoleAssignmentDetailedRead,
  type PaginatedResultRoleAssignmentRead,
  type RoleAssignmentCreate,
  type RoleAssignmentDetailedRead,
  type RoleAssignmentRead,
  type RoleAssignmentRemove,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import {
  BaseFactsPermitAPI,
  type IPaginationExtended,
  type IWaitForSync,
  type ReturnPaginationType,
  sdkConfiguration,
} from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export {
  type BulkRoleAssignmentReport,
  type BulkRoleUnAssignmentReport,
  MissingUserPolicy,
  type PaginatedResultRoleAssignmentDetailedRead,
  type PaginatedResultRoleAssignmentRead,
  type RoleAssignmentCreate,
  type RoleAssignmentRead,
  type RoleAssignmentDetailedRead,
  type RoleAssignmentRemove,
} from '#src/openapi/index';

/**
 * Represents the parameters for listing role assignments, with one user, role and tenant. To filter
 * by several of them, use {@link IFilterRoleAssignments}.
 */
export interface IBaseListRoleAssignments extends IPaginationExtended {
  /**
   * optional user filter, will only return role assignments granted to this user.
   */
  user?: string;

  /**
   * optional role filter, will only return role assignments granting this role.
   */
  role?: string;

  /**
   * optional tenant filter, will only return role assignments granted in that tenant.
   */
  tenant?: string;

  /**
   * optional resource type filter, by key or ID, will only return (resource) role assignments
   * granted on instances of that type.
   */
  resource?: string;

  /**
   * optional resource instance filter, will only return (resource) role assignments granted on that
   * resource instance. It is `type:key`, such as `document:readme`, or the instance ID.
   */
  resourceInstance?: string;

  /**
   * optional detailed flag, will return detailed role assignments.
   */
  detailed?: boolean;
}

export type IListRoleAssignments = IBaseListRoleAssignments;

/** Filters for the dedicated detailed endpoint, which always includes total counts. */
export type IListRoleAssignmentsDetailed = Omit<
  IBaseListRoleAssignments,
  'detailed' | 'includeTotalCount'
>;

/**
 * The filters of {@link IListRoleAssignments}, where `user`, `role` and `tenant` each take one
 * value or a list. A list matches any of its values. It has at most 100 values, and an empty list
 * does not filter.
 */
export interface IFilterRoleAssignments extends Omit<
  IBaseListRoleAssignments,
  'user' | 'role' | 'tenant'
> {
  /**
   * optional user filter, will only return role assignments granted to this user or these users.
   */
  user?: string | readonly string[];

  /**
   * optional role filter, will only return role assignments granting this role or these roles.
   */
  role?: string | readonly string[];

  /**
   * optional tenant filter, will only return role assignments granted in that tenant or those
   * tenants. Pass a single tenant together with `resourceInstance`: the API looks for the instance
   * in the last tenant only.
   */
  tenant?: string | readonly string[];
}

/** The filters of {@link IFilterRoleAssignments} that the dedicated detailed endpoint takes. */
export type IFilterRoleAssignmentsDetailed = Omit<
  IFilterRoleAssignments,
  'detailed' | 'includeTotalCount'
>;

/**
 * The roleAssignments.list() and users.getAssignedRoles() result for the detail and count flags.
 * A literal `true` selects the detailed rows or the counted page; a runtime or optional boolean
 * gives the union of both shapes.
 */
export type ReturnListRoleAssignments<T extends IFilterRoleAssignments> = T extends unknown
  ? ('detailed' extends keyof T ? T['detailed'] : false) extends infer Detailed
    ? Detailed extends true
      ? ReturnPaginationType<
          T,
          PaginatedResultRoleAssignmentDetailedRead,
          RoleAssignmentDetailedRead[]
        >
      : ReturnPaginationType<T, PaginatedResultRoleAssignmentRead, RoleAssignmentRead[]>
    : never
  : never;

/** Options of a bulk role assignment. */
export interface IBulkAssignOptions {
  /**
   * What to do with an assignment whose user does not exist: `fail` rejects the whole request,
   * `ignore` skips that assignment, and `create` creates the user. The API defaults to `fail`.
   */
  missingUserPolicy?: MissingUserPolicy;
}

/**
 * API client for managing role assignments.
 */
export interface IRoleAssignmentsApi extends IWaitForSync {
  /**
   * Retrieves a list of role assignments based on the specified filters.
   *
   * With `proxyFactsViaPdp` on, a PDP older than 0.9.17 forwards only the last value of a list:
   * `user: ['alice', 'bob']` lists only bob's assignments.
   *
   * @param params - The filters and pagination options for listing role assignments.
   * @returns Plain role assignment rows, or detailed rows when `detailed` is true; when
   * `includeTotalCount` is true, the counted page of those rows instead.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list<T extends IFilterRoleAssignments>(params: T): Promise<ReturnListRoleAssignments<T>>;
  // For code that uses the types of 3.0.0. `Parameters` reads the last overload, and an object of
  // this type can leave `params` untyped only while both overloads have the same type parameter.
  list<T extends IFilterRoleAssignments>(
    // oxlint-disable-next-line typescript/unified-signatures -- one signature refuses 3.0.0 classes
    params: T & IListRoleAssignments,
  ): Promise<ReturnListRoleAssignments<T>>;

  /**
   * Lists role assignments with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  listDetailed(
    params?: IFilterRoleAssignmentsDetailed,
  ): Promise<PaginatedResultRoleAssignmentDetailedRead>;

  /**
   * Assigns a role to a user in the scope of a given tenant.
   *
   * @param assignment - The role assignment details.
   * @returns A promise that resolves with the assigned role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  assign(assignment: RoleAssignmentCreate): Promise<RoleAssignmentRead>;

  /**
   * Unassigns a role from a user in the scope of a given tenant.
   *
   * @param unassignment - The role unassignment details.
   * @returns A promise that resolves when the role is successfully unassigned.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  unassign(unassignment: RoleAssignmentRemove): Promise<void>;

  /**
   * Assigns multiple roles in bulk using the provided role assignments data.
   * Each role assignment is a tuple of (user, role, tenant).
   *
   * @param assignments - The role assignments to be performed in bulk.
   * @param options - What to do with users that do not exist, @see {@link IBulkAssignOptions}
   * @returns A promise that resolves with the bulk assignment report.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkAssign(
    assignments: RoleAssignmentCreate[],
    options?: IBulkAssignOptions,
  ): Promise<BulkRoleAssignmentReport>;

  /**
   * Removes multiple role assignments in bulk using the provided unassignment data.
   * Each role to unassign is a tuple of (user, role, tenant).
   *
   * @param unassignments - The role unassignments to be performed in bulk.
   * @returns A promise that resolves with the bulk unassignment report.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkUnassign(unassignments: RoleAssignmentRemove[]): Promise<BulkRoleUnAssignmentReport>;
}

/**
 * The RoleAssignmentsApi class provides methods for interacting with Role Assignments.
 */
export class RoleAssignmentsApi extends BaseFactsPermitAPI implements IRoleAssignmentsApi {
  private roleAssignments: AutogenRoleAssignmentsApi;
  private detailedRoleAssignments: AutogenRoleAssignmentsApi;

  /**
   * Creates an instance of the RoleAssignmentsApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.detailedRoleAssignments = new AutogenRoleAssignmentsApi(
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
    this.roleAssignments = new AutogenRoleAssignmentsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Lists role assignments with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  public async listDetailed({
    user,
    tenant,
    role,
    resource,
    resourceInstance,
    page = 1,
    perPage = 100,
  }: IFilterRoleAssignmentsDetailed = {}): Promise<PaginatedResultRoleAssignmentDetailedRead> {
    const filters = {
      ...(user !== undefined && { user: [user].flat() }),
      ...(tenant !== undefined && { tenant: [tenant].flat() }),
      ...(role !== undefined && { role: [role].flat() }),
      ...(resource !== undefined && { resource }),
      ...(resourceInstance !== undefined && { resourceInstance }),
    };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.detailedRoleAssignments.listRoleAssignmentsDetailed({
          ...this.config.apiContext.environmentContext,
          ...filters,
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a list of role assignments based on the specified filters.
   *
   * With `proxyFactsViaPdp` on, a PDP older than 0.9.17 forwards only the last value of a list:
   * `user: ['alice', 'bob']` lists only bob's assignments.
   *
   * @param params - The filters and pagination options for listing role assignments.
   * @returns Plain role assignment rows, or detailed rows when `detailed` is true; when
   * `includeTotalCount` is true, the counted page of those rows instead.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list<T extends IFilterRoleAssignments>(
    params: T,
  ): Promise<ReturnListRoleAssignments<T>>;
  public async list<T extends IFilterRoleAssignments>(
    // oxlint-disable-next-line typescript/unified-signatures -- as in IRoleAssignmentsApi
    params: T & IListRoleAssignments,
  ): Promise<ReturnListRoleAssignments<T>>;
  public async list(
    params: IFilterRoleAssignments,
  ): Promise<
    | RoleAssignmentRead[]
    | RoleAssignmentDetailedRead[]
    | PaginatedResultRoleAssignmentRead
    | PaginatedResultRoleAssignmentDetailedRead
  > {
    const {
      user,
      tenant,
      role,
      resource,
      resourceInstance,
      page = 1,
      perPage = 100,
      detailed,
      includeTotalCount,
    } = params;
    const filters = {
      ...(user !== undefined && { user: [user].flat() }),
      ...(tenant !== undefined && { tenant: [tenant].flat() }),
      ...(role !== undefined && { role: [role].flat() }),
      ...(resource !== undefined && { resource }),
      ...(resourceInstance !== undefined && { resourceInstance }),
    };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roleAssignments.listRoleAssignments({
          ...this.config.apiContext.environmentContext,
          ...filters,
          ...(detailed !== undefined && { detailed }),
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
   * Assigns a role to a user in the scope of a given tenant.
   *
   * @param assignment - The role assignment details.
   * @returns A promise that resolves with the assigned role.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async assign(assignment: RoleAssignmentCreate): Promise<RoleAssignmentRead> {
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
   * @returns A promise that resolves when the role is successfully unassigned.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async unassign(unassignment: RoleAssignmentRemove): Promise<void> {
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
   * Assigns multiple roles in bulk using the provided role assignments data.
   * Each role assignment is a tuple of (user, role, tenant).
   *
   * @param assignments - The role assignments to be performed in bulk.
   * @param options - What to do with users that do not exist, @see {@link IBulkAssignOptions}
   * @returns A promise that resolves with the bulk assignment report.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkAssign(
    assignments: RoleAssignmentCreate[],
    { missingUserPolicy }: IBulkAssignOptions = {},
  ): Promise<BulkRoleAssignmentReport> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roleAssignments.bulkAssignRole({
          ...this.config.apiContext.environmentContext,
          roleAssignmentCreate: assignments,
          ...(missingUserPolicy !== undefined && { missingUserPolicy }),
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Removes multiple role assignments in bulk using the provided unassignment data.
   * Each role to unassign is a tuple of (user, role, tenant).
   *
   * @param unassignments - The role unassignments to be performed in bulk.
   * @returns A promise that resolves with the bulk unassignment report.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkUnassign(
    unassignments: RoleAssignmentRemove[],
  ): Promise<BulkRoleUnAssignmentReport> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.roleAssignments.bulkUnassignRole({
          ...this.config.apiContext.environmentContext,
          roleAssignmentRemove: unassignments,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
