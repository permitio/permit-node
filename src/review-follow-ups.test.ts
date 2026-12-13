import { readFileSync } from 'node:fs';

import { afterEach, expect, test, vi } from 'vitest';

import { ConfigFactory } from '#src/config';
import { Permit } from '#src/index';
import { createMockPermit } from '#src/tests/helpers/mock-api';
import { SDK_VERSION } from '#src/version';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('a nested option left undefined keeps its default, as a top-level one does', () => {
  // As `log: { level: process.env.PERMIT_LOG_LEVEL }` gives with the variable unset.
  const config = ConfigFactory.build({
    token: 'test-token',
    log: { level: undefined, json: undefined },
    multiTenancy: { defaultTenant: undefined, useDefaultTenantIfEmpty: undefined },
  });
  const defaults = ConfigFactory.build({ token: 'test-token' });
  expect(config.log).toEqual(defaults.log);
  expect(config.multiTenancy).toEqual(defaults.multiTenancy);
  expect(() =>
    ConfigFactory.build({ token: 'test-token', log: { level: null as unknown as string } }),
  ).toThrow('Invalid log.level');
});

test('a client can be created from the environment alone, without an options object', () => {
  vi.stubEnv('PERMIT_API_KEY', 'environment-key');
  expect(new Permit().config.token).toBe('environment-key');
});

test('the SDK version header carries the package version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(SDK_VERSION).toBe(version);
});

test('resource relations list accepts a raw array as well as a paginated envelope', async () => {
  const { permit, rest } = createMockPermit();
  const rows = [{ key: 'owner' }];
  rest.resolveWith(rows);
  expect(await permit.api.resourceRelations.list({ resourceKey: 'document' })).toEqual(rows);
});
