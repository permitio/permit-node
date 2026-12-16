import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `membership_${key}_${RUN_ID}`;

const FIRST_TENANT = unique('first');
const SECOND_TENANT = unique('second');
const ROLE = unique('role');
const MEMBER = unique('member');

beforeAll(() => {
  ({ permit, logger } = createTestClient());
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  await cleanUp({
    [`user ${MEMBER}`]: () => api.users.delete(MEMBER),
    [`role ${ROLE}`]: () => api.roles.delete(ROLE),
    [`tenant ${FIRST_TENANT}`]: () => api.tenants.delete(FIRST_TENANT),
    [`tenant ${SECOND_TENANT}`]: () => api.tenants.delete(SECOND_TENANT),
  });
});

it('adds a user to a tenant without a role and removes them from one tenant at a time', () =>
  describeApiErrors(logger, async () => {
    const { roleAssignments, roles, tenants, users } = permit.api;
    for (const key of [FIRST_TENANT, SECOND_TENANT]) {
      await tenants.create({ key, name: key });
    }
    await roles.create({ key: ROLE, name: 'Role' });
    const expectMembers = (step: string, tenantKey: string, expected: string[]) =>
      waitFor(
        async () => {
          const { data } = await tenants.listTenantUsers({ tenantKey });
          return data.map(({ key }) => key);
        },
        (keys) => isDeepStrictEqual(keys, expected),
        {
          message: `${step}, expected the users of ${tenantKey} to be ${JSON.stringify(expected)}`,
        },
      );

    const profile = {
      key: MEMBER,
      email: `${MEMBER}@example.com`,
      first_name: 'Ada',
      attributes: { department: 'research' },
    };
    const added = await tenants.addUser(FIRST_TENANT, profile);
    expect(added).toMatchObject({
      ...profile,
      associated_tenants: [{ tenant: FIRST_TENANT, roles: [] }],
    });
    await expectMembers('after addUser', FIRST_TENANT, [MEMBER]);

    // The role keeps the user when they leave the first tenant: the API deletes a user who is in no
    // tenant anymore.
    await roleAssignments.assign({ user: MEMBER, role: ROLE, tenant: SECOND_TENANT });
    await tenants.deleteTenantUser(FIRST_TENANT, MEMBER);
    await expectMembers('after leaving the first tenant', FIRST_TENANT, []);
    await expectMembers('after leaving the first tenant', SECOND_TENANT, [MEMBER]);

    await tenants.deleteTenantUser(SECOND_TENANT, MEMBER);
    await expectMembers('after leaving the second tenant', SECOND_TENANT, []);
    await expectNotFound(() => users.get(MEMBER), `user ${MEMBER}`);
  }));
