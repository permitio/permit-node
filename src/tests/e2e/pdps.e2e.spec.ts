import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { createTestClient, describeApiErrors } from '#src/tests/fixtures';

let permit: IPermitClient;
let logger: pino.Logger;

beforeAll(() => {
  ({ permit, logger } = createTestClient());
});

// The API acknowledges a refresh before the PDPs make it, so only its answers are checked.
it('refreshes every PDP configuration of the environment, and one by its ID from getStats', () =>
  describeApiErrors(logger, async () => {
    const { environments, pdps } = permit.api;
    const all = await pdps.refresh({ reason: 'permit-node e2e' });
    expect(all.update_id).toEqual(expect.any(String));

    const { projId, envId } = permit.config.apiContext.environmentContext;
    const { pdp_configs: configurations } = await environments.getStats(projId, envId);
    const [configuration] = configurations;
    assert(configuration !== undefined, 'getStats returned no PDP configuration');
    expect(all.pdp_ids).toContain(configuration.id);

    const one = await pdps.refreshPdp(configuration.id, { reason: 'permit-node e2e, one PDP' });
    expect(one.pdp_ids).toEqual([configuration.id]);
    expect(one.update_id).not.toBe(all.update_id);
  }));
