import { type Logger } from 'pino';

import { type IPermitConfig } from '#src/config';
import {
  ConditionSetsApi as AutogenConditionSetsApi,
  type ConditionSetCreate,
  type ConditionSetRead,
  type ConditionSetUpdate,
  type ConditionSetType,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi, type IPagination } from '#src/api/base';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { PermitApiError } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { ApiContext, PermitContextError } from '#src/api/context';

export {
  type ConditionSetCreate,
  type ConditionSetRead,
  type ConditionSetUpdate,
} from '#src/openapi/index';

/** Filters and pagination for condition-set listing. */
export interface IListConditionSets extends IPagination {
  /** Return only user sets or resource sets; omitted means both kinds. */
  type?: ConditionSetType;
}

export interface IConditionSetsApi {
  /**
   * Retrieves a list of condition sets.
   *
   * @param params - Optional type filter and pagination, @see {@link IListConditionSets}
   * @returns A promise that resolves to an array of condition sets.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(params?: IListConditionSets): Promise<ConditionSetRead[]>;

  /**
   * Retrieves a condition set by its key.
   *
   * @param conditionSetKey The key of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get(conditionSetKey: string): Promise<ConditionSetRead>;

  /**
   * Retrieves a condition set by its key.
   * Alias for the {@link get} method.
   *
   * @param conditionSetKey The key of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey(conditionSetKey: string): Promise<ConditionSetRead>;

  /**
   * Retrieves a condition set by its ID.
   * Alias for the {@link get} method.
   *
   * @param conditionSetId The ID of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById(conditionSetId: string): Promise<ConditionSetRead>;

  /**
   * Creates a new condition set.
   *
   * @param conditionSetData The data for the new condition set.
   * @returns A promise that resolves to the created condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(conditionSetData: ConditionSetCreate): Promise<ConditionSetRead>;

  /**
   * Updates a condition set.
   *
   * @param conditionSetKey The key of the condition set.
   * @param conditionSetData The updated data for the condition set.
   * @returns A promise that resolves to the updated condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update(conditionSetKey: string, conditionSetData: ConditionSetUpdate): Promise<ConditionSetRead>;

  /**
   * Deletes a condition set.
   *
   * @param conditionSetKey The key of the condition set to delete.
   * @returns A promise that resolves when the condition set is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(conditionSetKey: string): Promise<void>;
}

/**
 * The ConditionSetsApi class provides methods for interacting with condition sets using the Permit
 * REST API.
 */
export class ConditionSetsApi extends BasePermitApi implements IConditionSetsApi {
  private conditionSets: AutogenConditionSetsApi;

  /**
   * Creates an instance of the ConditionSetsApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.conditionSets = new AutogenConditionSetsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of condition sets.
   *
   * @param params - Optional type filter and pagination, @see {@link IListConditionSets}
   * @returns A promise that resolves to an array of condition sets.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(params?: IListConditionSets): Promise<ConditionSetRead[]> {
    const { type, page = 1, perPage = 100 } = params ?? {};
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const response = (
        await this.conditionSets.listConditionSets({
          ...this.config.apiContext.environmentContext,
          ...(type !== undefined && { type }),
          page,
          perPage,
        })
      ).data;
      return Array.isArray(response) ? response : response.data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Retrieves a condition set by its key.
   *
   * @param conditionSetKey The key of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get(conditionSetKey: string): Promise<ConditionSetRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.conditionSets.getConditionSet({
          ...this.config.apiContext.environmentContext,
          conditionSetId: conditionSetKey,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Retrieves a condition set by its key.
   * Alias for the {@link get} method.
   *
   * @param conditionSetKey The key of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey(conditionSetKey: string): Promise<ConditionSetRead> {
    return await this.get(conditionSetKey);
  }

  /**
   * Retrieves a condition set by its ID.
   * Alias for the {@link get} method.
   *
   * @param conditionSetId The ID of the condition set.
   * @returns A promise that resolves to the condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById(conditionSetId: string): Promise<ConditionSetRead> {
    return await this.get(conditionSetId);
  }

  /**
   * Creates a new condition set.
   *
   * @param conditionSetData The data for the new condition set.
   * @returns A promise that resolves to the created condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(conditionSetData: ConditionSetCreate): Promise<ConditionSetRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.conditionSets.createConditionSet({
          ...this.config.apiContext.environmentContext,
          conditionSetCreate: conditionSetData,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Updates a condition set.
   *
   * @param conditionSetKey The key of the condition set.
   * @param conditionSetData The updated data for the condition set.
   * @returns A promise that resolves to the updated condition set.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update(
    conditionSetKey: string,
    conditionSetData: ConditionSetUpdate,
  ): Promise<ConditionSetRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.conditionSets.updateConditionSet({
          ...this.config.apiContext.environmentContext,
          conditionSetId: conditionSetKey,
          conditionSetUpdate: conditionSetData,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Deletes a condition set.
   *
   * @param conditionSetKey The key of the condition set to delete.
   * @returns A promise that resolves when the condition set is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(conditionSetKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.conditionSets.deleteConditionSet({
        ...this.config.apiContext.environmentContext,
        conditionSetId: conditionSetKey,
      });
    } catch (err) {
      this.handleApiError(err);
    }
  }
}
