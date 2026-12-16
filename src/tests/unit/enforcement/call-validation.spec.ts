import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

import { Permit, PermitConnectionError, PermitError } from '#src/index';
import type { ICheckQuery } from '#src/enforcement/interfaces';
import { assertPdpRequest, startPdp, TEST_TOKEN } from '#src/tests/helpers/pdp-test-server';
import { rejectionOf } from '#src/tests/helpers/rejection';
import type { CheckConfig } from '#src/utils/context';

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
    const invalid = [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '500',
      null,
      2_147_483_648,
      0.5,
      1.5,
    ];
    for (const timeout of invalid) {
      it(`${name} rejects timeout ${String(timeout)} with PermitError in both modes`, async () => {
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
    // The reply is slower than the SDK timeout, so the call succeeds only if the request is sent
    // with the per-call boundary: 0 turns the timeout off and 2147483647 outlasts the reply.
    for (const timeout of [0, 2_147_483_647]) {
      it(`${name} sends timeout ${timeout} in place of the SDK timeout`, async () => {
        const pdp = await startPdp({ status: 200, body: replies[name], delayMs: 100 });
        const permit = new Permit({
          token: TEST_TOKEN,
          pdp: pdp.url,
          timeout: 20,
          retry: false,
          throwOnError: true,
          log: { level: 'silent' },
        });
        await call(permit, { timeout });
        expect(pdp.requests).toHaveLength(1);
      });
    }
  }
});

/**
 * Axios would truncate the 0.5 default to 0. The adapter records each request that reaches it
 * and allows it.
 */
function fractionalAxios(sent: InternalAxiosRequestConfig[]): AxiosInstance {
  return axios.create({
    timeout: 0.5,
    adapter: async (config) => {
      sent.push(config);
      return { status: 200, statusText: 'OK', headers: {}, config, data: { allow: true } };
    },
  });
}

describe('pdpAxiosInstance', () => {
  for (const [name, call] of operations) {
    it(`serves ${name}, and its default timeout yields to the SDK and per-call ones`, async () => {
      const sent: InternalAxiosRequestConfig[] = [];
      const pdpAxiosInstance = axios.create({
        timeout: 700,
        adapter: async (config) => {
          sent.push(config);
          return { status: 200, statusText: 'OK', headers: {}, config, data: replies[name] };
        },
      });
      const options = { token: TEST_TOKEN, pdpAxiosInstance, log: { level: 'silent' } };
      await call(new Permit(options), {});
      await call(new Permit({ ...options, timeout: 1000 }), {});
      await call(new Permit({ ...options, timeout: 1000 }), { timeout: 2000 });
      await call(new Permit(options), { timeout: 0 });
      expect(sent.map((config) => config.timeout)).toStrictEqual([700, 1000, 2000, 0]);
      expect(pdpAxiosInstance.defaults.timeout).toBe(700);
    });
  }

  it('fails a call before any request when its default timeout is fractional', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = new Permit({
      token: TEST_TOKEN,
      pdpAxiosInstance: fractionalAxios(sent),
      log: { level: 'silent' },
    });
    const error = await rejectionOf(permit.check('user-1', 'read', 'document:one'));
    expect(error).toBeInstanceOf(PermitConnectionError);
    expect(error.message).toContain(
      'Invalid HTTP timeout: expected whole milliseconds from 0 to 2147483647.',
    );
    expect(sent).toHaveLength(0);
  });
});

describe('fractional opaAxiosInstance default timeout', () => {
  it('fails check() with useOpa before any request, in either error policy', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = new Permit({
      token: TEST_TOKEN,
      opaAxiosInstance: fractionalAxios(sent),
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
      opaAxiosInstance: fractionalAxios(sent),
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
  const read = { user: 'user-1', action: 'read', resource: 'document:one' };
  const noUser = '(it used to reach the PDP as a check with no user)';
  const slots: [string, unknown][] = [
    ['a null slot (it used to throw TypeError)', null],
    [`a string slot ${noUser}`, 'document:one'],
    [`a number slot ${noUser}`, 7],
    [`an empty object slot ${noUser}`, {}],
    [`an array slot ${noUser}`, []],
    ['a slot without a user', { action: 'read', resource: 'document:one' }],
    ['a slot with a null user', { ...read, user: null }],
    ['a slot with an array user', { ...read, user: ['user-1'] }],
    ['a slot without an action', { user: 'user-1', resource: 'document:one' }],
    ['a slot with a numeric action', { ...read, action: 7 }],
    ['a slot without a resource', { user: 'user-1', action: 'read' }],
    ['a slot with a null resource', { ...read, resource: null }],
    ['a slot with an array resource', { ...read, resource: ['document'] }],
  ];
  for (const [label, slot] of slots) {
    it(`rejects ${label} with PermitError before any request`, async () => {
      // Two allows: a slot that reached the PDP would come back allowed, not denied.
      const pdp = await startPdp({
        status: 200,
        body: { allow: [{ allow: true }, { allow: true }] },
      });
      const permit = new Permit({
        token: TEST_TOKEN,
        pdp: pdp.url,
        retry: false,
        log: { level: 'silent' },
      });
      const checks = [slot, read] as unknown as ICheckQuery[];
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

  const notArrays: [string, unknown][] = [
    ['null (it used to throw TypeError in both modes)', null],
    ['undefined', undefined],
    ['a string (it used to be checked one character at a time)', 'document:one'],
    ['a Set (it used to reach the PDP)', new Set([read])],
  ];
  for (const [label, checks] of notArrays) {
    it(`rejects ${label} in place of the checks array in both modes`, async () => {
      const pdp = await startPdp({ status: 200, body: { allow: [{ allow: true }] } });
      for (const throwOnError of [true, false]) {
        const permit = new Permit({
          token: TEST_TOKEN,
          pdp: pdp.url,
          retry: false,
          throwOnError,
          log: { level: 'silent' },
        });
        const error = await rejectionOf(permit.bulkCheck(checks as ICheckQuery[]));
        expect(error).toBeInstanceOf(PermitError);
        expect(error.message).toBe('permit.bulkCheck() requires an array of checks');
      }
      expect(pdp.requests).toHaveLength(0);
    });
  }

  it('sends user and resource objects as well as their string forms', async () => {
    const pdp = await startPdp({
      status: 200,
      body: { allow: [{ allow: true }, { allow: false }] },
    });
    const permit = new Permit({
      token: TEST_TOKEN,
      pdp: pdp.url,
      retry: false,
      log: { level: 'silent' },
    });
    const user = { key: 'user-2', attributes: { team: 'blue' } };
    const objects = { user, action: 'read', resource: { type: 'document', key: 'two' } };
    expect(await permit.bulkCheck([read, objects])).toStrictEqual([true, false]);
    assertPdpRequest(pdp.requests[0], {
      path: '/allowed/bulk',
      body: [
        {
          user: { key: 'user-1' },
          action: 'read',
          resource: { type: 'document', key: 'one', tenant: 'default' },
          context: {},
        },
        {
          user,
          action: 'read',
          resource: { type: 'document', key: 'two', tenant: 'default' },
          context: {},
        },
      ],
    });
  });
});
