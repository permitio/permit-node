import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  ProjectsApi as AutogenProjectsApi,
  type ProjectCreate,
  type ProjectRead,
  type ProjectUpdate,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi, type IPagination } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export { type ProjectCreate, type ProjectRead, type ProjectUpdate } from '#src/openapi/index';

export interface IProjectsApi {
  /**
   * Retrieves a list of projects.
   *
   * @param pagination The pagination options, @see {@link IPagination}
   * @returns A promise that resolves to an array of projects.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(pagination?: IPagination): Promise<ProjectRead[]>;

  /**
   * Retrieves a project by its key.
   *
   * @param projectKey The key of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  get(projectKey: string): Promise<ProjectRead>;

  /**
   * Retrieves a project by its key.
   * Alias for the {@link get} method.
   *
   * @param projectKey The key of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getByKey(projectKey: string): Promise<ProjectRead>;

  /**
   * Retrieves a project by its ID.
   * Alias for the {@link get} method.
   *
   * @param projectId The ID of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  getById(projectId: string): Promise<ProjectRead>;

  /**
   * Creates a new project.
   *
   * @param projectData The data for the new project.
   * @returns A promise that resolves to the created project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(projectData: ProjectCreate): Promise<ProjectRead>;

  /**
   * Updates a project.
   *
   * @param projectKey The key of the project.
   * @param projectData The updated data for the project.
   * @returns A promise that resolves to the updated project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  update(projectKey: string, projectData: ProjectUpdate): Promise<ProjectRead>;

  /**
   * Deletes a project.
   *
   * @param projectKey The key of the project to delete.
   * @returns A promise that resolves when the project is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(projectKey: string): Promise<void>;
}

/**
 * The ProjectsApi class provides methods for interacting with Permit Projects.
 */
export class ProjectsApi extends BasePermitApi implements IProjectsApi {
  private projects: AutogenProjectsApi;

  /**
   * Creates an instance of the ProjectsApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.projects = new AutogenProjectsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of projects.
   *
   * @param pagination The pagination options, @see {@link IPagination}
   * @returns A promise that resolves to an array of projects.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(pagination?: IPagination): Promise<ProjectRead[]> {
    const { page = 1, perPage = 100 } = pagination ?? {};
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.projects.listProjects({
          page,
          perPage,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a project by its key.
   *
   * @param projectKey The key of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async get(projectKey: string): Promise<ProjectRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.projects.getProject({
          projId: projectKey,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Retrieves a project by its key.
   * Alias for the {@link get} method.
   *
   * @param projectKey The key of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getByKey(projectKey: string): Promise<ProjectRead> {
    return await this.get(projectKey);
  }

  /**
   * Retrieves a project by its ID.
   * Alias for the {@link get} method.
   *
   * @param projectId The ID of the project.
   * @returns A promise that resolves to the project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async getById(projectId: string): Promise<ProjectRead> {
    return await this.get(projectId);
  }

  /**
   * Creates a new project.
   *
   * @param projectData The data for the new project.
   * @returns A promise that resolves to the created project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(projectData: ProjectCreate): Promise<ProjectRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ORGANIZATION_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.projects.createProject({
          projectCreate: projectData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Updates a project.
   *
   * @param projectKey The key of the project.
   * @param projectData The updated data for the project.
   * @returns A promise that resolves to the updated project.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async update(projectKey: string, projectData: ProjectUpdate): Promise<ProjectRead> {
    await this.ensureAccessLevel(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      return (
        await this.projects.updateProject({
          projId: projectKey,
          projectUpdate: projectData,
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /**
   * Deletes a project.
   *
   * @param projectKey The key of the project to delete.
   * @returns A promise that resolves when the project is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(projectKey: string): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.PROJECT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ORGANIZATION);
    try {
      await this.projects.deleteProject({
        projId: projectKey,
      });
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
