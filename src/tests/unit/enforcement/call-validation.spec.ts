import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

import { Permit, PermitConnectionError, PermitError } from '#src/index';
import { type ICheckQuery } from '#src/enforcement/interfaces';
import { startPdp, TEST_TOKEN } from '#src/tests/helpers/pdp-test-server';
import { rejectionOf } from '#src/tests/helpers/rejection';
import { type CheckConfig } from '#src/utils/context';

const operations: [string, (permit: Permit, config: CheckConfig) => Promise<unknown>][] = [
  ['check', (permit, config) => permit.check('user-1', 'read', 'document:one', {}, config)],
  [
    'bulkCheck',
    (permit, config) =>
      permit.bulkCheck([{ user: 'user-1', action: 'read', resource: 'document:one' }], {}, config),
  ],
  [
    'getUserPermissions',
    (permit, config) =>
      permit.getUserPermissions('user-1', undefined, undefined, undefined, config),
  ],
  [
    'getAuthorizedUsers',
    (permit, config) => permit.getAuthorizedUsers('read', 'document', {}, config),
  ],
  ['getUserTenants', (permit, config) => permit.getUserTenants('user-1', {}, config)],
  [
    'filterObjects',
    (permit, config) => permit.filterObjects('user-1', 'read', [{ type: 'document' }], {}, config),
  ],
  ['checkUrl', (permit, config) => permit.checkUrl('user-1', 'GET', 'https://app.test/x', config)],
  ['getLocalRoleAssignments', (permit, config) => permit.getLocalRoleAssignments({}, config)],
];

const replies: Record<string, unknown> = {
  check: { allow: true },
  bulkCheck: { allow: [{ allow: true }] },
  getUserPermissions: {},
  getAuthorizedUsers: { resource: 'document:*', tenant: 'default', users: {} },
  getUserTenants: [],
  filterObjects: { allow: [{ allow: true }] },
  checkUrl: { allow: true },
  getLocalRoleAssignments: [],
};

describe('per-call timeout validation', () => {
  for (const [name, call] of operations) {
    const invalid = [-1, Number.NaN, Number.POSITIVE_INFINITY, '500', 2_147_483_648, 0.5, 1.5];
    for (const timeout of invalid) {
      it(`${name} rejects timeout ${String(timeout)} with PermitError in either error policy`, async () => {
        const pdp = await startPdp({ status: 200, body: {} });
        for (const throwOnError of [true, false]) {
          const permit = new Permit({
            token: TEST_TOKEN,
            pdp: pdp.url,
            retry: false,
            throwOnError,
            log: { level: 'silent' },
          });
          const config = { timeout } as unknown as CheckConfig;
          const error = await rejectionOf(call(permit, config));
          expect(error).toBeInstanceOf(PermitError);
          expect(error).not.toBeInstanceOf(PermitConnectionError);
          expect(error.message).toBe(
            `Permit.${name}() timeout must be whole milliseconds from 0 to 2147483647.`,
          );
          const perCall = await rejectionOf(call(permit, { ...config, throwOnError: false }));
          expect(perCall).toBeInstanceOf(PermitError);
          expect(perCall).not.toBeInstanceOf(PermitConnectionError);
        }
        expect(pdp.requests).toHaveLength(0);
      });
    }
    for (const timeout of [0, 2_147_483_647]) {
      it(`${name} sends its request with timeout ${timeout}`, async () => {
        const pdp = await startPdp({ status: 200, body: replies[name] });
        const permit = new Permit({
          token: TEST_TOKEN,
          pdp: pdp.url,
          retry: false,
          log: { level: 'silent' },
        });
        await call(permit, { timeout });
        expect(pdp.requests).toHaveLength(1);
      });
    }
  }
});

describe('fractional opaAxiosInstance default timeout', () => {
  /**
   * Axios would truncate the 0.5 default to 0. The adapter records each request that reaches it
   * and allows it.
   */
  function fractionalOpaAxios(sent: InternalAxiosRequestConfig[]): AxiosInstance {
    return axios.create({
      timeout: 0.5,
      adapter: async (config) => {
        sent.push(config);
        return { status: 200, statusText: 'OK', headers: {}, config, data: { allow: true } };
      },
    });
  }

  it('fails check() with useOpa before any request, in either error policy', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = new Permit({
      token: TEST_TOKEN,
      opaAxiosInstance: fractionalOpaAxios(sent),
      retry: false,
      log: { level: 'silent' },
    });
    const error = await rejectionOf(
      permit.check('user-1', 'read', 'document:one', {}, { useOpa: true }),
    );
    expect(error).toBeInstanceOf(PermitConnectionError);
    expect(error.message).toContain(
      'Invalid HTTP timeout: expected whole milliseconds from 0 to 2147483647.',
    );
    const denied = await permit.check(
      'user-1',
      'read',
      'document:one',
      {},
      { useOpa: true, throwOnError: false },
    );
    expect(denied).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('sends check() with useOpa when an SDK or per-call timeout replaces it', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = new Permit({
      token: TEST_TOKEN,
      opaAxiosInstance: fractionalOpaAxios(sent),
      timeout: 1000,
      retry: false,
      log: { level: 'silent' },
    });
    expect(await permit.check('user-1', 'read', 'document:one', {}, { useOpa: true })).toBe(true);
    const perCall = { useOpa: true, timeout: 2000 };
    expect(await permit.check('user-1', 'read', 'document:one', {}, perCall)).toBe(true);
    expect(sent.map((config) => config.timeout)).toStrictEqual([1000, 2000]);
  });
});

describe('bulkCheck slot validation', () => {
  for (const slot of [null, 'document:one', 7]) {
    it(`rejects a ${slot === null ? 'null' : typeof slot} slot with PermitError, not a TypeError`, async () => {
      const pdp = await startPdp({ status: 200, body: { allow: [{ allow: true }] } });
      const permit = new Permit({
        token: TEST_TOKEN,
        pdp: pdp.url,
        retry: false,
        log: { level: 'silent' },
      });
      const checks = [
        slot,
        { user: 'user-1', action: 'read', resource: 'document:one' },
      ] as unknown as ICheckQuery[];
      const error = await rejectionOf(permit.bulkCheck(checks));
      expect(error).toBeInstanceOf(PermitError);
      expect(error.message).toBe(
        'permit.bulkCheck() requires a check object at every array position',
      );
      expect(await permit.bulkCheck(checks, {}, { throwOnError: false })).toStrictEqual([
        false,
        false,
      ]);
      expect(pdp.requests).toHaveLength(0);
    });
  }
});
