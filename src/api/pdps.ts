import type { Logger } from 'pino';

import type { IPermitConfig } from '#src/config';
import {
  PolicyDecisionPointsApi as AutogenPolicyDecisionPointsApi,
  type PDPDataRefreshResponse,
} from '#src/openapi/index';
import { BASE_PATH } from '#src/openapi/base';

import { BasePermitApi } from '#src/api/base';
import { ApiContextLevel, ApiKeyLevel } from '#src/api/context';

export { type PDPDataRefreshResponse } from '#src/openapi/index';

/** Environment-wide refresh accepts a reason; shard targeting is a per-PDP operation. */
export interface IEnvironmentPdpDataRefreshRequest {
  /** Human-readable reason for the refresh. */
  reason?: string;
}

/** Options of a data refresh of one PDP configuration. */
export interface IPdpDataRefreshOptions {
  /** Human-readable reason for the refresh, at most 512 characters. */
  reason?: string;
  /** The one shard of a sharded PDP to refresh, from 0. Without it, all shards are refreshed. */
  shardId?: number;
}

/** Requests PDP data refreshes through the control plane. */
export interface IPdpsApi {
  /**
   * Requests a data refresh for all PDP configurations in the selected environment.
   * Requires an API key with write access to those configurations.
   * @param request - An optional human-readable reason. Environment refresh does not accept a
   *   shard.
   * @returns The update ID and targeted PDP IDs. This acknowledges the request, not completion.
   * @throws {@link PermitApiError} If no PDP configurations exist or the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  refresh(request?: IEnvironmentPdpDataRefreshRequest): Promise<PDPDataRefreshResponse>;

  /**
   * Requests a data refresh for one PDP configuration in the selected environment.
   * Requires an API key with write access to that configuration.
   * @param pdpId - The ID of the PDP configuration. `permit.api.environments.getStats()` returns
   *   the configurations of an environment in `pdp_configs`, each with its `id`; {@link refresh}
   *   returns the IDs it targeted in `pdp_ids`.
   * @param options - An optional human-readable reason, and the shard to refresh.
   * @returns The update ID and the targeted PDP ID. This acknowledges the request, not completion.
   * @throws {@link PermitApiError} If the environment has no such PDP configuration or the API
   *   rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  refreshPdp(pdpId: string, options?: IPdpDataRefreshOptions): Promise<PDPDataRefreshResponse>;
}

/** Control-plane client for PDP data refreshes. */
export class PdpsApi extends BasePermitApi implements IPdpsApi {
  private pdps: AutogenPolicyDecisionPointsApi;

  /**
   * Creates a PDP management client.
   * @param config - The SDK configuration and selected API context.
   * @param logger - The SDK logger.
   */
  constructor(config: IPermitConfig, logger: Logger) {
    super(config, logger);
    this.pdps = new AutogenPolicyDecisionPointsApi(
      this.openapiClientConfig,
      BASE_PATH,
      this.config.axiosInstance,
    );
  }

  /**
   * Requests a data refresh for all PDP configurations in the selected environment.
   * Requires an API key with write access to those configurations.
   * @param request - An optional human-readable reason. Environment refresh does not accept a
   *   shard.
   * @returns The update ID and targeted PDP IDs. This acknowledges the request, not completion.
   * @throws {@link PermitApiError} If no PDP configurations exist or the API rejects the request.
   * @throws {@link PermitContextError} If the environment context or API key is insufficient.
   */
  public async refresh(
    request?: IEnvironmentPdpDataRefreshRequest,
  ): Promise<PDPDataRefreshResponse> {
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.pdps.refreshEnvironmentPdpData({
          ...this.config.apiContext.environmentContext,
          ...(request !== undefined && { pDPDataRefreshRequest: request }),
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }

  /** {@inheritDoc IPdpsApi.refreshPdp} */
  public async refreshPdp(
    pdpId: string,
    options: IPdpDataRefreshOptions = {},
  ): Promise<PDPDataRefreshResponse> {
    const { reason, shardId } = options;
    await this.ensureAccessLevel(ApiKeyLevel.ENVIRONMENT_LEVEL_API_KEY);
    await this.ensureContext(ApiContextLevel.ENVIRONMENT);
    try {
      return (
        await this.pdps.refreshPdpData({
          ...this.config.apiContext.environmentContext,
          pdpId,
          pDPDataRefreshRequest: {
            ...(reason !== undefined && { reason }),
            ...(shardId !== undefined && { shard_id: shardId }),
          },
        })
      ).data;
    } catch (error) {
      this.handleApiError(error);
    }
  }
}
