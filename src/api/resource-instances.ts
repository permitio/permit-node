import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  ResourceInstancesApi as AutogenResourceInstancesApi,
  BulkOperationsApi,
  type PaginatedResultResourceInstanceDetailedRead as GeneratedDetailedPage,
  type ResourceInstanceDetailedRead as GeneratedResourceInstanceDetailedRead,
  type ResourceInstanceRead as GeneratedResourceInstanceRead,
  type ResourceInstanceCreate,
  type ResourceInstanceUpdate,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import {
  BaseFactsPermitAPI,
  type IPagination,
  type IWaitForSync,
  sdkConfiguration,
} from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export { type ResourceInstanceCreate, type ResourceInstanceUpdate } from '#src/openapi/index';

/** An instance response with an optional caller-declared attribute shape; no runtime validation. */
export interface ResourceInstanceRead<
  Attributes extends object = object,
> extends GeneratedResourceInstanceRead {
  /** Attribute values in the caller's declared shape, or null when the instance has none. */
  attributes?: Attributes | null;
}

/** A detailed instance retains its required relationships and caller-declared attributes. */
export interface ResourceInstanceDetailedRead<
  Attributes extends object = object,
> extends GeneratedResourceInstanceDetailedRead {
  /** Attribute values in the caller's declared shape, or null when the instance has none. */
  attributes?: Attributes | null;
}

/** The full detailed page with the same attribute shape on each returned instance. */
export interface PaginatedResultResourceInstanceDetailedRead<
  Attributes extends object = object,
> extends GeneratedDetailedPage {
  data: ResourceInstanceDetailedRead<Attributes>[];
}

export interface IListResourceInstanceParams extends IPagination {
  tenant?: string;
  resource?: string;
  /**
   * Instance keys without the resource type, such as `readme`, or instance IDs; at most 25. A key
   * also matches every instance whose key contains it, in upper or lower case. To match whole keys
   * only, use `listDetailed()`. An empty list does not filter.
   */
  search?: readonly string[];
}

/** Filters for the dedicated resource-instance detailed list. */
export interface IListResourceInstanceDetailedParams extends IListResourceInstanceParams {
  /**
   * Exact resource instance keys, without the resource type, or IDs to match; each value is sent as
   * a repeated `search` parameter (at most 100 per request).
   */
  search?: string[];
}

export interface IResourceInstancesApi extends IWaitForSync {
  /**
   * Retrieves a list of resource instances.
   *
   * With `proxyFactsViaPdp` on, a PDP older than 0.9.17 forwards only the last value of `search`.
   *
   * @param params Filtering and pagination options, @see {@link IListResourceInstanceParams}
   * @returns A promise that resolves to an array of resource instances.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list<Attributes extends object = object>(
    params?: IListResourceInstanceParams,
  ): Promise<ResourceInstanceRead<Attributes>[]>;

  /**
   * Lists resource instances with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  listDetailed<Attributes extends object = object>(
    params?: IListResourceInstanceDetailedParams,
  ): Promise<PaginatedResultResourceInstanceDetailedRead<Attributes>>;

  /**
   * Retrieves a instance by its key.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get<Attributes extends object = object>(
    instanceKey: string,
  ): Promise<ResourceInstanceRead<Attributes>>;

  /**
   * Retrieves a instance by its key.
   * Alias for the {@link get} method.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey<Attributes extends object = object>(
    instanceKey: string,
  ): Promise<ResourceInstanceRead<Attributes>>;

  /**
   * Retrieves a resource instance by its ID.
   * Alias for the {@link get} method.
   *
   * @param instanceId The ID of the resource instance.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById<Attributes extends object = object>(
    instanceId: string,
  ): Promise<ResourceInstanceRead<Attributes>>;

  /**
   * Creates a new instance.
   *
   * @param instanceData The data for the new resource instance.
   * @returns A promise that resolves to the created resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create<Attributes extends object = object>(
    instanceData: ResourceInstanceCreate,
  ): Promise<ResourceInstanceRead<Attributes>>;

  /**
   * Updates a instance.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @param instanceData The updated data for the resource instance.
   * @returns A promise that resolves to the updated resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update<Attributes extends object = object>(
    instanceKey: string,
    instanceData: ResourceInstanceUpdate,
  ): Promise<ResourceInstanceRead<Attributes>>;

  /**
   * Deletes a instance.
   *
   * @param instanceKey The resource instance to delete: `type:key`, such as `document:readme`, or
   *   its ID.
   * @returns A promise that resolves when the resource instance is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(instanceKey: string): Promise<void>;

  /**
   * Creates or replaces resource instances in bulk.
   *
   * When an instance with the same `resource` and `key` exists, its attributes are replaced: those
   * that you leave out are removed, and without `attributes` all of them are. It keeps its tenant,
   * also when `tenant` names another one: to move it, delete it and create it again.
   *
   * With `proxyFactsViaPdp` on, the request goes through the PDP, which forwards it without waiting
   * for the change, so `waitForSync()` has no effect on it.
   *
   * @param instances The resource instances to create or replace.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API rejects the request, such as one with an empty array.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkReplace(instances: ResourceInstanceCreate[]): Promise<object>;

  /**
   * Deletes resource instances in bulk.
   *
   * With `proxyFactsViaPdp` on, the request goes through the PDP, which forwards it without waiting
   * for the change, so `waitForSync()` has no effect on it.
   *
   * @param instances The instances to delete, each as `type:key`, such as `document:readme`.
   * @returns The response object. Its fields are unspecified by the current API schema.
   * @throws {@link PermitApiError} If the API rejects the request, such as one with an empty array.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  bulkDelete(instances: string[]): Promise<object>;
}

/**
 * The ResourceInstancesApi class provides methods for interacting with Permit ResourceInstances.
 */
export class ResourceInstancesApi extends BaseFactsPermitAPI implements IResourceInstancesApi {
  private instances: AutogenResourceInstancesApi;
  private detailedInstances: AutogenResourceInstancesApi;
  private readonly bulkOperationsApi: BulkOperationsApi;

  /**
   * Creates an instance of the ResourceInstancesApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.detailedInstances = new AutogenResourceInstancesApi(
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
    this.instances = new AutogenResourceInstancesApi(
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
   * Lists resource instances with nested details through the dedicated endpoint.
   * Uses the control plane even when facts proxying or waitForSync is enabled.
   * @param params - Filters and pagination. Pages start at 1; perPage defaults to 100.
   * @returns The complete detailed envelope, including data, total_count, and optional page_count.
   * @throws {@link PermitApiError} If the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  public async listDetailed<Attributes extends object = object>(
    params: IListResourceInstanceDetailedParams = {},
  ): Promise<PaginatedResultResourceInstanceDetailedRead<Attributes>> {
    const { page = 1, perPage = 100, search, ...rest } = params;
    const filters = { ...rest, ...(search && { search: [search].flat() }) };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.detailedInstances.listResourceInstancesDetailed({
          ...filters,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data as PaginatedResultResourceInstanceDetailedRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a list of resource instances.
   *
   * With `proxyFactsViaPdp` on, a PDP older than 0.9.17 forwards only the last value of `search`.
   *
   * @param params Filtering and pagination options, @see {@link IListResourceInstanceParams}
   * @returns A promise that resolves to an array of resource instances.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list<Attributes extends object = object>(
    params?: IListResourceInstanceParams,
  ): Promise<ResourceInstanceRead<Attributes>[]> {
    const { page = 1, perPage = 100, search, ...rest } = { ...params };
    const filters = { ...rest, ...(search && { search: [search].flat() }) };
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const response = (
        await this.instances.listResourceInstances({
          ...filters,
          ...this.config.apiContext.environmentContext,
          page,
          perPage,
        })
      ).data;
      return (
        Array.isArray(response) ? response : response.data
      ) as ResourceInstanceRead<Attributes>[];
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a instance by its key.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get<Attributes extends object = object>(
    instanceKey: string,
  ): Promise<ResourceInstanceRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.instances.getResourceInstance({
          ...this.config.apiContext.environmentContext,
          instanceId: this.factsPathKey('getResourceInstance', 'instanceId', instanceKey),
        })
      ).data as ResourceInstanceRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a instance by its key.
   * Alias for the {@link get} method.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey<Attributes extends object = object>(
    instanceKey: string,
  ): Promise<ResourceInstanceRead<Attributes>> {
    return await this.get<Attributes>(instanceKey);
  }

  /**
   * Retrieves a instance by its ID.
   * Alias for the {@link get} method.
   *
   * @param instanceId The ID of the resource instance.
   * @returns A promise that resolves to the resource instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById<Attributes extends object = object>(
    instanceId: string,
  ): Promise<ResourceInstanceRead<Attributes>> {
    return await this.get<Attributes>(instanceId);
  }

  /**
   * Creates a new instance.
   *
   * @param instanceData The data for the new instance.
   * @returns A promise that resolves to the created instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create<Attributes extends object = object>(
    instanceData: ResourceInstanceCreate,
  ): Promise<ResourceInstanceRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.instances.createResourceInstance({
          ...this.config.apiContext.environmentContext,
          resourceInstanceCreate: instanceData,
        })
      ).data as ResourceInstanceRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a instance.
   *
   * @param instanceKey The resource instance: `type:key`, such as `document:readme`, or its ID.
   * @param instanceData The updated data for the resource instance.
   * @returns A promise that resolves to the updated instance.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update<Attributes extends object = object>(
    instanceKey: string,
    instanceData: ResourceInstanceUpdate,
  ): Promise<ResourceInstanceRead<Attributes>> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.instances.updateResourceInstance({
          ...this.config.apiContext.environmentContext,
          instanceId: this.factsPathKey('updateResourceInstance', 'instanceId', instanceKey),
          resourceInstanceUpdate: instanceData,
        })
      ).data as ResourceInstanceRead<Attributes>;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a instance.
   *
   * @param instanceKey The resource instance to delete: `type:key`, such as `document:readme`, or
   *   its ID.
   * @returns A promise that resolves when the resource instance is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(instanceKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.instances.deleteResourceInstance({
        ...this.config.apiContext.environmentContext,
        instanceId: this.factsPathKey('deleteResourceInstance', 'instanceId', instanceKey),
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IResourceInstancesApi.bulkReplace} */
  public async bulkReplace(instances: ResourceInstanceCreate[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkReplaceResourceInstances({
          ...this.config.apiContext.environmentContext,
          resourceInstanceCreateBulkOperation: { operations: instances },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IResourceInstancesApi.bulkDelete} */
  public async bulkDelete(instances: string[]): Promise<object> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.bulkOperationsApi.bulkDeleteResourceInstances({
          ...this.config.apiContext.environmentContext,
          resourceInstanceDeleteBulkOperation: { idents: instances },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
