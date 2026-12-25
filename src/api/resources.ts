import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  ResourcesApi as AutogenResourcesApi,
  ResourcesApiAxiosParamCreator as createResourcesParams,
  type PaginatedResultResourceRead,
  type ResourceCreate,
  type ResourceRead,
  type ResourceReplace,
  type ResourceUpdate,
  type ResponseListResourcesV2SchemaProjIdEnvIdResourcesGet,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';
import { createRequestFunction } from '#src/openapi/common';

import { BasePermitApi, type IPaginationExtended, type ReturnPaginationType } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export {
  type ResourceCreate,
  type ResourceRead,
  type ResourceReplace,
  type ResourceUpdate,
  type PaginatedResultResourceRead,
} from '#src/openapi/index';

/** Filters and pagination for resource listing. */
export interface IListResources extends IPaginationExtended {
  /** Text to find in the resource name or key. */
  search?: string;
  /** Includes the built-in resources, which the API leaves out by default. */
  includeBuiltIn?: boolean;
  /**
   * Values that the resource's own `type_attributes` must have, such as `{ owner: 'John' }`; not
   * the `attributes` it defines for its instances. Every one must match, and an empty object does
   * not filter. A value that is `undefined` or `null` is refused, not left out. The API compares
   * text, so `true` and `'true'` match the same resources. A number is sent as JavaScript writes
   * it: for one that the API writes in another form, such as `2.0` or `0.0000001`, pass a string.
   */
  typeAttributes?: Record<string, string | number | boolean>;
}

export interface IResourcesApi {
  /**
   * Retrieves a list of resources.
   *
   * Accepts optional filters and pagination settings; see {@link IListResources}.
   * @returns Resource rows by default, or the counted page when includeTotalCount is true.
   * @throws TypeError If a value in `typeAttributes` is not a string, a number or a boolean.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(): Promise<ResourceRead[]>;
  list<T extends IListResources>(
    params?: T,
  ): Promise<ReturnPaginationType<T, PaginatedResultResourceRead, ResourceRead[]>>;

  /**
   * Retrieves a resource by its key.
   *
   * @param resourceKey The key of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get(resourceKey: string): Promise<ResourceRead>;

  /**
   * Retrieves a resource by its key.
   * Alias for the {@link get} method.
   *
   * @param resourceKey The key of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey(resourceKey: string): Promise<ResourceRead>;

  /**
   * Retrieves a resource by its ID.
   * Alias for the {@link get} method.
   *
   * @param resourceId The ID of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById(resourceId: string): Promise<ResourceRead>;

  /**
   * Creates a new resource.
   *
   * @param resourceData The data for the new resource.
   * @returns A promise that resolves to the created resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(resourceData: ResourceCreate): Promise<ResourceRead>;

  /**
   * Creates a resource if such a resource does not exists, otherwise completely replaces the
   * resource configuration.
   *
   * @param resourceKey The key of the resource.
   * @param resourceData The updated data for the resource.
   * @returns A promise that resolves to the updated resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  replace(resourceKey: string, resourceData: ResourceReplace): Promise<ResourceRead>;

  /**
   * Updates a resource.
   *
   * @param resourceKey The key of the resource.
   * @param resourceData The updated data for the resource.
   * @returns A promise that resolves to the updated resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update(resourceKey: string, resourceData: ResourceUpdate): Promise<ResourceRead>;

  /**
   * Deletes a resource.
   *
   * @param resourceKey The key of the resource to delete.
   * @returns A promise that resolves when the resource is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(resourceKey: string): Promise<void>;
}

/**
 * The ResourcesApi class provides methods for interacting with Permit Resources.
 */
export class ResourcesApi extends BasePermitApi implements IResourcesApi {
  private resources: AutogenResourcesApi;

  /**
   * Creates an instance of the ResourcesApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.resources = new AutogenResourcesApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of resources.
   *
   * Accepts optional filters and pagination settings; see {@link IListResources}.
   * @returns Resource rows by default, or the counted page when includeTotalCount is true.
   * @throws TypeError If a value in `typeAttributes` is not a string, a number or a boolean.
   *   Nothing is sent.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(): Promise<ResourceRead[]>;
  public async list<T extends IListResources>(
    params?: T,
  ): Promise<ReturnPaginationType<T, PaginatedResultResourceRead, ResourceRead[]>>;
  public async list(
    params?: IListResources,
  ): Promise<ResourceRead[] | PaginatedResultResourceRead> {
    const {
      search,
      includeBuiltIn,
      typeAttributes = {},
      page = 1,
      perPage = 100,
      includeTotalCount,
    } = params ?? {};
    // The generated client has no parameter for this filter: the API takes one for each attribute.
    const attributeParams = new URLSearchParams();
    for (const [name, value] of Object.entries(typeAttributes)) {
      // Leaving out a missing value would list the resources that the caller wanted to exclude.
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        throw new TypeError(
          `Invalid typeAttributes[${JSON.stringify(name)}]: ` +
            'expected a string, a number or a boolean.',
        );
      }
      attributeParams.append(`attr_${name}`, String(value));
    }
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const { projId, envId } = this.config.apiContext.environmentContext;
      const request = await createResourcesParams(this.openapiClientConfig).listResources(
        projId,
        envId,
        includeBuiltIn,
        includeTotalCount,
        page,
        perPage,
        search,
      );
      // The generated URL always has a query, with the page. In Axios's `params` the filter would
      // replace the default ones of the caller's instance.
      if (attributeParams.size > 0) request.url += `&${attributeParams.toString()}`;
      const send = createRequestFunction(
        request,
        this.config.axiosInstance,
        this.config.apiUrl,
        this.openapiClientConfig,
      );
      return (await send<ResponseListResourcesV2SchemaProjIdEnvIdResourcesGet>()).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a resource by its key.
   *
   * @param resourceKey The key of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get(resourceKey: string): Promise<ResourceRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.resources.getResource({
          ...this.config.apiContext.environmentContext,
          resourceId: resourceKey,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a resource by its key.
   * Alias for the {@link get} method.
   *
   * @param resourceKey The key of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey(resourceKey: string): Promise<ResourceRead> {
    return await this.get(resourceKey);
  }

  /**
   * Retrieves a resource by its ID.
   * Alias for the {@link get} method.
   *
   * @param resourceId The ID of the resource.
   * @returns A promise that resolves to the resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById(resourceId: string): Promise<ResourceRead> {
    return await this.get(resourceId);
  }

  /**
   * Creates a new resource.
   *
   * @param resourceData The data for the new resource.
   * @returns A promise that resolves to the created resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(resourceData: ResourceCreate): Promise<ResourceRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.resources.createResource({
          ...this.config.apiContext.environmentContext,
          resourceCreate: resourceData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Creates a resource if such a resource does not exists, otherwise completely replaces the
   * resource configuration.
   *
   * @param resourceKey The key of the resource.
   * @param resourceData The updated data for the resource.
   * @returns A promise that resolves to the updated resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async replace(resourceKey: string, resourceData: ResourceReplace): Promise<ResourceRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.resources.replaceResource({
          ...this.config.apiContext.environmentContext,
          resourceId: resourceKey,
          resourceReplace: resourceData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a resource.
   *
   * @param resourceKey The key of the resource.
   * @param resourceData The updated data for the resource.
   * @returns A promise that resolves to the updated resource.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update(resourceKey: string, resourceData: ResourceUpdate): Promise<ResourceRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.resources.updateResource({
          ...this.config.apiContext.environmentContext,
          resourceId: resourceKey,
          resourceUpdate: resourceData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a resource.
   *
   * @param resourceKey The key of the resource to delete.
   * @returns A promise that resolves when the resource is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(resourceKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      await this.resources.deleteResource({
        ...this.config.apiContext.environmentContext,
        resourceId: resourceKey,
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
