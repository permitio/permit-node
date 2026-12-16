import { randomUUID } from 'node:crypto';

import type pino from 'pino';

import type { ElementsUserInviteCreate, IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `invites_${key}_${RUN_ID}`;

const TENANT = unique('tenant');
const ROLE = unique('role');
const DELETED_EMAIL = `${unique('deleted')}@example.com`;
const APPROVED_EMAIL = `${unique('approved')}@example.com`;

// An invite is named only by the ID that the API gives it.
const createdInviteIds: string[] = [];
let target: Pick<ElementsUserInviteCreate, 'role_id' | 'tenant_id' | 'resource_instance_id'>;

beforeAll(async () => {
  ({ permit, logger } = createTestClient());
  await describeApiErrors(logger, async () => {
    const tenant = await permit.api.tenants.create({ key: TENANT, name: TENANT });
    const role = await permit.api.roles.create({ key: ROLE, name: 'Role' });
    target = { role_id: role.id, tenant_id: tenant.id, resource_instance_id: null };
  });
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  const steps: Record<string, () => Promise<unknown>> = {};
  for (const id of createdInviteIds) {
    steps[`user invite ${id}`] = () => api.userInvites.delete(id);
  }
  steps[`user ${APPROVED_EMAIL}`] = () => api.users.delete(APPROVED_EMAIL);
  steps[`role ${ROLE}`] = () => api.roles.delete(ROLE);
  steps[`tenant ${TENANT}`] = () => api.tenants.delete(TENANT);
  await cleanUp(steps);
});

async function createInvite(email: string) {
  const invite: ElementsUserInviteCreate = {
    ...target,
    key: email,
    email,
    status: 'pending',
    first_name: 'Ada',
    last_name: null,
  };
  const created = await permit.api.userInvites.create(invite);
  createdInviteIds.push(created.id);
  expect(created).toMatchObject(invite);
  return created;
}

it('creates, gets, lists and deletes an invite', () =>
  describeApiErrors(logger, async () => {
    const { userInvites } = permit.api;
    const created = await createInvite(DELETED_EMAIL);

    expect(await userInvites.get(created.id)).toEqual(created);
    const page = await waitFor(
      () => userInvites.list({ search: DELETED_EMAIL }),
      ({ total_count }) => total_count === 1,
      { message: 'the created invite is not listed' },
    );
    expect(page.data).toEqual([created]);

    await userInvites.delete(created.id);
    await expectNotFound(() => userInvites.get(created.id), `the invite of ${DELETED_EMAIL}`);
  }));

it('approve creates the invited user with the role of the invite', () =>
  describeApiErrors(logger, async () => {
    const { userInvites } = permit.api;
    const { id } = await createInvite(APPROVED_EMAIL);

    const user = await userInvites.approve(id, {
      email: APPROVED_EMAIL,
      key: APPROVED_EMAIL,
      attributes: { department: 'research' },
    });
    expect(user).toMatchObject({
      key: APPROVED_EMAIL,
      email: APPROVED_EMAIL,
      attributes: { department: 'research' },
    });
    expect(await userInvites.get(id)).toMatchObject({ status: 'approved' });
    const assignments = await waitFor(
      () => permit.api.roleAssignments.list({ user: APPROVED_EMAIL }),
      (list) => list.length > 0,
      { message: 'the approved user has no role' },
    );
    expect(assignments).toMatchObject([{ user: APPROVED_EMAIL, role: ROLE, tenant: TENANT }]);
  }));
