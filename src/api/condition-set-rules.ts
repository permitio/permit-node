import { type Logger } from 'pino';

import { type IPermitConfig } from '#src/config';
import {
  ConditionSetRulesApi as AutogenConditionSetRulesApi,
  type ConditionSetRuleCreate,
  type ConditionSetRuleRead,
  type ConditionSetRuleRemove,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi, type IPagination } from '#src/api/base';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { PermitApiError } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';
// oxlint-disable-next-line no-unused-vars -- Type imports resolve public TSDoc error/context links.
import type { ApiContext, PermitContextError } from '#src/api/context';

export {
  type ConditionSetRuleCreate,
  type ConditionSetRuleRead,
  type ConditionSetRuleRemove,
} from '#src/openapi/index';

export interface IListConditionSetRules extends IPagination {
  /**
   * the key of the userset, if used only rules matching that userset will be fetched.
   */
  userSetKey?: string;
  /**
   * The action key or ID used to filter rule permissions, for example `write`.
   * Rule create/read permissions use `resource:action`; this GET filter uses the action.
   */
  permissionKey?: string;
  /**
   * the key of the resourceset, if used only rules matching that resourceset will be fetched.
   */
  resourceSetKey?: string;
}

/**
 * Lists, creates and deletes condition set rules, which grant a user set a permission on a
 * resource set, through the Permit REST API.
 */
export interface IConditionSetRulesApi {
  /**
   * Retrieves a list of condition set rules based on the specified parameters.
   *
   * @param params - parameters for filtering and pagination, @see {@link IListConditionSetRules}
   * @returns A promise that resolves to an array of condition set rules.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  list(params?: IListConditionSetRules): Promise<ConditionSetRuleRead[]>;

  /**
   * Creates a new condition set rule.
   *
   * @param rule - The condition set rule to create.
   * @returns A promise that resolves to the created condition set rule.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  create(rule: ConditionSetRuleCreate): Promise<ConditionSetRuleRead>;

  /**
   * Deletes a condition set rule.
   *
   * @param rule - The condition set rule to delete.
   * @returns A promise that resolves when the condition set rule is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  delete(rule: ConditionSetRuleRemove): Promise<void>;
}

export class ConditionSetRulesApi extends BasePermitApi implements IConditionSetRulesApi {
  private setRules: AutogenConditionSetRulesApi;

  /**
   * Creates an instance of the ConditionSetRulesApi.
   * @param config - The configuration object for the Permit SDK.
   * @param logger - The logger instance for logging.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.setRules = new AutogenConditionSetRulesApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Retrieves a list of condition set rules based on the specified parameters.
   *
   * @param params - parameters for filtering and pagination, @see {@link IListConditionSetRules}
   * @returns A promise that resolves to an array of condition set rules.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async list(params?: IListConditionSetRules): Promise<ConditionSetRuleRead[]> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    const { userSetKey, permissionKey, resourceSetKey, page = 1, perPage = 100 } = params ?? {};
    try {
      return (
        await this.setRules.listSetPermissions({
          ...this.config.apiContext.environmentContext,
          ...(userSetKey !== undefined && { userSet: userSetKey }),
          ...(permissionKey !== undefined && { permission: permissionKey }),
          ...(resourceSetKey !== undefined && { resourceSet: resourceSetKey }),
          page,
          perPage,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Creates a new condition set rule.
   *
   * @param rule - The condition set rule to create.
   * @returns A promise that resolves to the created condition set rule.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async create(rule: ConditionSetRuleCreate): Promise<ConditionSetRuleRead> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      const created = (
        await this.setRules.assignSetPermissions({
          ...this.config.apiContext.environmentContext,
          conditionSetRuleCreate: rule,
        })
      ).data[0];
      if (created === undefined) {
        throw new Error(
          'Creating a condition set rule returned no rule; inspect the API response.',
        );
      }
      return created;
    } catch (err) {
      this.handleApiError(err);
    }
  }

  /**
   * Deletes a condition set rule.
   *
   * @param rule - The condition set rule to delete.
   * @returns A promise that resolves when the condition set rule is deleted.
   * @throws {@link PermitApiError} If the API returns an error HTTP status code.
   * @throws {@link PermitContextError} If the configured {@link ApiContext} does not match the
   *   required endpoint context.
   */
  public async delete(rule: ConditionSetRuleRemove): Promise<void> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.setRules.unassignSetPermissions({
          ...this.config.apiContext.environmentContext,
          conditionSetRuleRemove: rule,
        })
      ).data;
    } catch (err) {
      this.handleApiError(err);
    }
  }
}
