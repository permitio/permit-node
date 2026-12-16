import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  RelationshipTuplesApi as AutogenRelationshipTuplesApi,
  type PaginatedResultRelationshipTupleDetailedRead,
  type RelationshipTupleCreate,
  type RelationshipTupleDelete,
  type RelationshipTupleRead,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import {
  BaseFactsPermitAPI,
  type IPagination,
  type IWaitForSync,
  sdkConfiguration,
} from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export {
  type RelationshipTupleCreate,
  type RelationshipTupleDelete,
  type RelationshipTupleRead,
  type RelationshipTupleDetailedRead,
  type PaginatedResultRelationshipTupleDetailedRead,
} from '#src/openapi/index';

/**
 * Represents the parameters for listing relationship tuples.
 */
export interface IListRelationshipTuples extends IPagination {
  /**
   * optional tenant filter, will only return relationship tuples with this tenant.
   */
  tenant?: string;
  /**
   * optional subject filter, will only return relationship tuples with this subject. It is a
   * resource instance: `type:key`, such as `folder:finance`, or the instance ID.
   */
  subject?: string;

  /**
   * optional relation filter, will only return relationship tuples with this relation.
   */
  relation?: string;

  /**
   * optional object filter, will only return relationship tuples with this object. It is a resource
   * instance: `type:key`, such as `document:budget`, or the instance ID.
   */
  object?: string;
  /**
   * The object type to filter by, accepts resource type id or key
   */
  objectType?: string;
  /**
   * The subject type to filter by, accepts resource type id or key
   */
  subjectType?: string;
}

/**
 * API client for managing relationship tuples.
 */
export interface IRelationshipTuplesApi extends IWaitForSync {
  /**
   * Retrieves a list of relationship tuples based on the specified filters.
   *
   * @param params - The filters and pagination options for listing relationship tuples.
   * @returns A promise that resolves with an array of relationship tuples.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(params: IListRelationshipTuples): Promise<RelationshipTupleRead[]>;

  /**
   * Lists relationship tuples with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  listDetailed(
    params?: IListRelationshipTuples,
  ): Promise<PaginatedResultRelationshipTupleDetailedRead>;

  /**
   * Creates a new relationship tuple, that states that a relationship (of type: relation)
   * exists between two resource instances: the subject and the object.
   *
   * @param tuple - The tuple to create
   * @returns A promise that resolves to the created relationship tuple.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(tuple: RelationshipTupleCreate): Promise<RelationshipTupleRead>;

  /**
   * Removes a relationship tuple.
   *
   * @param tuple - The tuple to delete
   * @returns A promise that resolves when the tuple is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(tuple: RelationshipTupleDelete): Promise<void>;

  /**
   * Creates multiple relationship tuples at once using the provided tuple data.
   * Each tuple object is of type RelationshipTupleCreate and is essentially a tuple of
   * (subject, relation, object, tenant).
   *
   * @param tuples - The relationship tuples to create.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkRelationshipTuples(tuples: RelationshipTupleCreate[]): Promise<object>;

  /**
   * Deletes multiple relationship tuples at once using the provided tuple data.
   * Each tuple object is of type RelationshipTupleDelete and is essentially a tuple of
   * (subject, relation, object).
   *
   * @param tuples - The relationship tuples to delete.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkUnRelationshipTuples(tuples: RelationshipTupleDelete[]): Promise<object>;
}

/**
 * The RelationshipTuplesApi class provides methods for interacting with relationship tuples.
 */
export class RelationshipTuplesApi extends BaseFactsPermitAPI implements IRelationshipTuplesApi {
  private relationshipTuples: AutogenRelationshipTuplesApi;
  private detailedRelationshipTuples: AutogenRelationshipTuplesApi;

  /**
   * Creates an instance of the RelationshipTuplesApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.detailedRelationshipTuples = new AutogenRelationshipTuplesApi(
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
    this.relationshipTuples = new AutogenRelationshipTuplesApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Lists relationship tuples with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  public async listDetailed({
    page = 1,
    perPage = 100,
    ...params
  }: IListRelationshipTuples = {}): Promise<PaginatedResultRelationshipTupleDetailedRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.detailedRelationshipTuples.listRelationshipTuplesDetailed({
          ...params,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a list of relationship tuples based on the specified filters.
   *
   * @param params - The filters and pagination options for listing relationship tuples.
   * @returns A promise that resolves with an array of relationship tuples.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(params: IListRelationshipTuples): Promise<RelationshipTupleRead[]> {
    const { page = 1, perPage = 100, ...filters } = { ...params };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const response = (
        await this.relationshipTuples.listRelationshipTuples({
          ...filters,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data;
      return Array.isArray(response) ? response : response.data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Creates a new relationship tuple, that states that a relationship (of type: relation)
   * exists between two resource instances: the subject and the object.
   *
   * @param tuple - The tuple to create
   * @returns A promise that resolves to the created relationship tuple.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(tuple: RelationshipTupleCreate): Promise<RelationshipTupleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.relationshipTuples.createRelationshipTuple({
          ...this.config.apiContext.environmentContext,
          relationshipTupleCreate: tuple,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Removes a relationship tuple.
   *
   * @param tuple - The tuple to delete
   * @returns A promise that resolves when the tuple is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(tuple: RelationshipTupleDelete): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.relationshipTuples.deleteRelationshipTuple({
        ...this.config.apiContext.environmentContext,
        relationshipTupleDelete: tuple,
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Creates multiple relationship tuples at once using the provided tuple data.
   * Each tuple object is of type RelationshipTupleCreate and is essentially a tuple of
   * (subject, relation, object, tenant).
   *
   * @param tuples - The relationship tuples to create.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkRelationshipTuples(tuples: RelationshipTupleCreate[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.relationshipTuples.bulkCreateRelationshipTuples({
          ...this.config.apiContext.environmentContext,
          relationshipTupleCreateBulkOperation: {
            operations: tuples,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes multiple relationship tuples at once using the provided tuple data.
   * Each tuple object is of type RelationshipTupleDelete and is essentially a tuple of
   * (subject, relation, object).
   *
   * @param tuples - The relationship tuples to delete.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async bulkUnRelationshipTuples(tuples: RelationshipTupleDelete[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.relationshipTuples.bulkDeleteRelationshipTuples({
          ...this.config.apiContext.environmentContext,
          relationshipTupleDeleteBulkOperation: {
            idents: tuples,
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
