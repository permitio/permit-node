import { type Logger } from 'pino';

import { type IPermitConfig } from '#src/config';
import {
  type APIKeyRead,
  APIKeysApi as AutogenAPIKeysApi,
  EnvironmentsApi as AutogenEnvironmentsApi,
  type EnvironmentCopy,
  type EnvironmentCreate,
  type EnvironmentRead,
  type EnvironmentStats,
  type EnvironmentUpdate,
  type TaskResultEnvironmentRead,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi, type IPagination } from '#src/api/base';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { PermitApiError } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { ApiContext, PermitContextError } from '#src/api/context';

export {
  type APIKeyRead,
  type EnvironmentCopy,
  type EnvironmentCreate,
  type EnvironmentRead,
  type EnvironmentStats,
  type EnvironmentUpdate,
  type ErrorDetails,
  type TaskResultEnvironmentRead,
  TaskStatus,
} from '#src/openapi/index';

export interface IListEnvironments extends IPagination {
  /**
   * only environments under the project with this key will be listed.
   */
  projectKey: string;
}

export interface IEnvironmentsApi {
  /**
   * Retrieves a list of environments.
   *
   * @param params - the filters and pagination options, @see {@link IListEnvironments}
   * @returns A promise that resolves to an array of EnvironmentRead objects representing the listed
   *   environments.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(params: IListEnvironments): Promise<EnvironmentRead[]>;

  /**
   * Gets an environment by project key and environment key.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get(projectKey: string, environmentKey: string): Promise<EnvironmentRead>;

  /**
   * Gets an environment by project key and environment key.
   * Alias for the {@link get} method.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey(projectKey: string, environmentKey: string): Promise<EnvironmentRead>;

  /**
   * Gets an environment by project ID and environment ID.
   * Alias for the {@link get} method.
   *
   * @param projectId - The project ID.
   * @param environmentId - The environment ID.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById(projectId: string, environmentId: string): Promise<EnvironmentRead>;

  /**
   * Retrieves statistics and metadata for an environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentStats object representing the statistics
   *   data.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getStats(projectKey: string, environmentKey: string): Promise<EnvironmentStats>;

  /**
   * Retrieves the API key that grants access for an environment (and only the requested
   * environment). Must be requested with an organization-level api key.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an APIKeyRead object containing the API key and its
   *   metadata.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getApiKey(projectKey: string, environmentKey: string): Promise<APIKeyRead>;

  /**
   * Creates a new environment.
   *
   * @param projectKey - The project key.
   * @param environmentData - The data for creating the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the created
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(projectKey: string, environmentData: EnvironmentCreate): Promise<EnvironmentRead>;

  /**
   * Updates an existing environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @param environmentData - The data for updating the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the updated
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update(
    projectKey: string,
    environmentKey: string,
    environmentData: EnvironmentUpdate,
  ): Promise<EnvironmentRead>;

  /**
   * Clones data (creates a copy) from a source specified environment into a different target
   * environment in the same project. The target environment can be a new environment or an existing
   * environment. For existing environments, the user must specify a conflict strategy - meaning
   * what the system should do in case a copied object conflicts with an existing object (with the
   * same key) in the target environment. The system can overwrite all the conflicting objects, or
   * fail (and cancel the copy) when encountering the first conflict.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @param copyParams - The parameters for copying the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the copied
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  copy(
    projectKey: string,
    environmentKey: string,
    copyParams: EnvironmentCopy,
  ): Promise<EnvironmentRead>;

  /**
   * Submits a background copy from the explicit source environment in the same project.
   * The SDK requires a project or organization API key and does not replay submission or poll.
   *
   * @param projectKey - The source project key or ID.
   * @param environmentKey - The source environment key or ID, not the target environment.
   * @param copyParams - Complete target, conflict strategy and optional copy scope.
   * @param wait - Optional finite server wait in seconds, from 0 through 60, including fractions.
   * @returns The complete task response; processing, failure and cancelled statuses remain data.
   * @throws {@link PermitApiError} If serialization, HTTP or transport fails.
   * @throws {@link PermitContextError} If organization context or API key scope is insufficient.
   * @throws RangeError If wait is outside its supported range or is not a finite number.
   */
  copyAsync(
    projectKey: string,
    environmentKey: string,
    copyParams: EnvironmentCopy,
    wait?: number,
  ): Promise<TaskResultEnvironmentRead>;

  /**
   * Reads one acknowledged copy task using its explicit source project and environment.
   * The SDK returns once, including a processing response; it does not poll or cancel the task.
   *
   * @param projectKey - The source project key or ID.
   * @param environmentKey - The source environment key or ID.
   * @param taskId - The acknowledged task ID.
   * @param wait - Optional finite server wait in seconds, from 0 through 60, including fractions.
   * @returns The complete task response, preserving nullable result and error data.
   * @throws {@link PermitApiError} If the API rejects the request or transport fails.
   * @throws {@link PermitContextError} If organization context or API key scope is insufficient.
   * @throws RangeError If wait is outside its supported range or is not a finite number.
   */
  getCopyResult(
    projectKey: string,
    environmentKey: string,
    taskId: string,
    wait?: number,
  ): Promise<TaskResultEnvironmentRead>;

  /**
   * Deletes an environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves when the environment is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(projectKey: string, environmentKey: string): Promise<void>;
}

/**
 * The EnvironmentsApi class provides methods for interacting with Permit Environments.
 */
export class EnvironmentsApi extends BasePermitApi implements IEnvironmentsApi {
  private environments: AutogenEnvironmentsApi;
  private apiKeys: AutogenAPIKeysApi;

  /**
   * Creates an instance of the EnvironmentsApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.environments = new AutogenEnvironmentsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
    this.apiKeys = new AutogenAPIKeysApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of environments.
   *
   * @param params - the filters and pagination options, @see {@link IListEnvironments}
   * @returns A promise that resolves to an array of EnvironmentRead objects representing the listed
   *   environments.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(params: IListEnvironments): Promise<EnvironmentRead[]> {
    const { projectKey, page = 1, perPage = 100 } = params;
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.listEnvironments({
          projId: projectKey,
          page,
          perPage,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Gets an environment by project key and environment key.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get(projectKey: string, environmentKey: string): Promise<EnvironmentRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.getEnvironment({
          projId: projectKey,
          envId: environmentKey,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Gets an environment by project key and environment key.
   * Alias for the {@link get} method.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey(projectKey: string, environmentKey: string): Promise<EnvironmentRead> {
    return await this.get(projectKey, environmentKey);
  }

  /**
   * Gets an environment by project ID and environment ID.
   * Alias for the {@link get} method.
   *
   * @param projectId - The project ID.
   * @param environmentId - The environment ID.
   * @returns A promise that resolves to an EnvironmentRead object representing the retrieved
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById(projectId: string, environmentId: string): Promise<EnvironmentRead> {
    return await this.get(projectId, environmentId);
  }

  /**
   * Retrieves statistics and metadata for an environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an EnvironmentStats object representing the statistics
   *   data.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getStats(projectKey: string, environmentKey: string): Promise<EnvironmentStats> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.statsEnvironments({
          projId: projectKey,
          envId: environmentKey,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Retrieves the API key that grants access for an environment (and only the requested
   * environment). Must be requested with an organization-level api key.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves to an APIKeyRead object containing the API key and its
   *   metadata.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getApiKey(projectKey: string, environmentKey: string): Promise<APIKeyRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.apiKeys.getEnvironmentApiKey({
          projId: projectKey,
          envId: environmentKey,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Creates a new environment.
   *
   * @param projectKey - The project key.
   * @param environmentData - The data for creating the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the created
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(
    projectKey: string,
    environmentData: EnvironmentCreate,
  ): Promise<EnvironmentRead> {
    await this.ensureAccessLevel(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.createEnvironment({
          projId: projectKey,
          environmentCreate: environmentData,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Updates an existing environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @param environmentData - The data for updating the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the updated
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update(
    projectKey: string,
    environmentKey: string,
    environmentData: EnvironmentUpdate,
  ): Promise<EnvironmentRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.updateEnvironment({
          projId: projectKey,
          envId: environmentKey,
          environmentUpdate: environmentData,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Clones data (creates a copy) from a source specified environment into a different target
   * environment in the same project. The target environment can be a new environment or an existing
   * environment. For existing environments, the user must specify a conflict strategy - meaning
   * what the system should do in case a copied object conflicts with an existing object (with the
   * same key) in the target environment. The system can overwrite all the conflicting objects, or
   * fail (and cancel the copy) when encountering the first conflict.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @param copyParams - The parameters for copying the environment.
   * @returns A promise that resolves to an EnvironmentRead object representing the copied
   *   environment.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async copy(
    projectKey: string,
    environmentKey: string,
    copyParams: EnvironmentCopy,
  ): Promise<EnvironmentRead> {
    await this.ensureAccessLevel(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.copyEnvironment({
          projId: projectKey,
          envId: environmentKey,
          environmentCopy: copyParams,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /** {@inheritDoc IEnvironmentsApi.copyAsync} */
  public async copyAsync(
    projectKey: string,
    environmentKey: string,
    copyParams: EnvironmentCopy,
    wait?: number,
  ): Promise<TaskResultEnvironmentRead> {
    this.validateCopyWait(wait);
    let body: EnvironmentCopy;
    try {
      body = structuredClone(copyParams);
      JSON.stringify(body);
    } catch (cause) {
      this.handleApiError(
        new Error('Cannot serialize environment copy body. Supply JSON-compatible fields.', {
          cause,
        }),
      );
    }
    await this.ensureAccessLevel(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.copyEnvironmentAsync({
          projId: projectKey,
          envId: environmentKey,
          environmentCopy: body,
          ...(wait === undefined ? {} : { wait }),
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /** {@inheritDoc IEnvironmentsApi.getCopyResult} */
  public async getCopyResult(
    projectKey: string,
    environmentKey: string,
    taskId: string,
    wait?: number,
  ): Promise<TaskResultEnvironmentRead> {
    this.validateCopyWait(wait);
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.environments.getCopyEnvironmentAsyncResult({
          projId: projectKey,
          envId: environmentKey,
          taskId,
          ...(wait === undefined ? {} : { wait }),
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  private validateCopyWait(wait: number | undefined): void {
    if (
      wait !== undefined &&
      (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > 60)
    ) {
      throw new RangeError(
        'Environment copy wait must be a finite number from 0 through 60 seconds.',
      );
    }
  }

  /**
   * Deletes an environment.
   *
   * @param projectKey - The project key.
   * @param environmentKey - The environment key.
   * @returns A promise that resolves when the environment is successfully deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(projectKey: string, environmentKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      await this.environments.deleteEnvironment({
        projId: projectKey,
        envId: environmentKey,
      });
    } catch (err) {
      this.handleApiError(err);
    }
  }
}
