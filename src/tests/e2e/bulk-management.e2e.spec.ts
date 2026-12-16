import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `bulkmgmt_${key}_${RUN_ID}`;

// The tenants share a prefix, so searching for it lists exactly those tenants.
const TENANT_PREFIX = unique('tenant');
const DELETED_TENANT = `${TENANT_PREFIX}_1`;
const KEPT_TENANT = `${TENANT_PREFIX}_2`;
const OTHER_TENANT = unique('other');
const DOCUMENT = unique('document');
const READER = unique('reader');
const WRITER = unique('writer');
const ASSIGNED = unique('assigned');
const UNASSIGNED_USER = unique('user_1');
const ASSIGNED_USER = unique('user_2');

const TIMEOUT_MS = 60_000;

beforeAll(() => {
  ({ permit, logger } = createTestClient());
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  const steps: Record<string, () => Promise<unknown>> = {};
  for (const key of [UNASSIGNED_USER, ASSIGNED_USER]) {
    steps[`user ${key}`] = () => api.users.delete(key);
  }
  for (const key of [READER, WRITER, ASSIGNED]) {
    steps[`role ${key}`] = () => api.roles.delete(key);
  }
  for (const key of [DELETED_TENANT, KEPT_TENANT, OTHER_TENANT]) {
    steps[`tenant ${key}`] = () => api.tenants.delete(key);
  }
  // Deleting the resource removes its instances.
  steps[`resource ${DOCUMENT}`] = () => api.resources.delete(DOCUMENT);
  await cleanUp(steps);
});

it('tenants.bulkCreate creates every tenant and bulkDelete deletes only the ones it names', () =>
  describeApiErrors(logger, async () => {
    const { tenants } = permit.api;
    const attributes = { tier: 'gold' };
    await tenants.bulkCreate([
      { key: DELETED_TENANT, name: 'Deleted tenant' },
      { key: KEPT_TENANT, name: 'Kept tenant', attributes },
    ]);
    const created = await waitFor(
      () => tenants.list({ search: TENANT_PREFIX }),
      (list) => list.length === 2,
      { timeoutMs: TIMEOUT_MS, message: 'the bulk-created tenants are not both listed' },
    );
    expect(created.find(({ key }) => key === DELETED_TENANT)).toMatchObject({
      name: 'Deleted tenant',
    });
    expect(created.find(({ key }) => key === KEPT_TENANT)).toMatchObject({
      name: 'Kept tenant',
      attributes,
    });

    await tenants.bulkDelete([DELETED_TENANT]);
    const left = await waitFor(
      () => tenants.list({ search: TENANT_PREFIX }),
      (list) => list.length < 2,
      { timeoutMs: TIMEOUT_MS, message: 'the bulk-deleted tenant is still listed' },
    );
    expect(left.map(({ key }) => key)).toEqual([KEPT_TENANT]);
  }));

it('resourceInstances.bulkReplace replaces the attributes alone, bulkDelete the instances', () =>
  describeApiErrors(logger, async () => {
    const { resources, resourceInstances, tenants } = permit.api;
    await resources.create({ key: DOCUMENT, name: 'Document', actions: { read: {} } });
    await tenants.create({ key: OTHER_TENANT, name: 'Other tenant' });
    const plan = { key: 'plan', resource: DOCUMENT, tenant: 'default' };
    const guide = { key: 'guide', resource: DOCUMENT, tenant: 'default' };
    const readAttributes = async () => {
      const instances = await resourceInstances.list({ resource: DOCUMENT });
      return Object.fromEntries(instances.map(({ key, attributes }) => [key, attributes ?? {}]));
    };
    const expectAttributes = (step: string, expected: Record<string, object>) =>
      waitFor(readAttributes, (stored) => isDeepStrictEqual(stored, expected), {
        timeoutMs: TIMEOUT_MS,
        message: `${step}, expected ${JSON.stringify(expected)}`,
      });

    await resourceInstances.bulkReplace([
      { ...plan, attributes: { stage: 'draft', owner: 'maya' } },
      { ...guide, attributes: { stage: 'draft' } },
    ]);
    await expectAttributes('after the first bulkReplace', {
      plan: { stage: 'draft', owner: 'maya' },
      guide: { stage: 'draft' },
    });

    // An existing instance keeps its tenant, whatever tenant the item names.
    await resourceInstances.bulkReplace([
      { ...plan, tenant: OTHER_TENANT, attributes: { stage: 'final' } },
      guide,
    ]);
    await expectAttributes('after the second bulkReplace', { plan: { stage: 'final' }, guide: {} });
    expect(await resourceInstances.get(`${DOCUMENT}:plan`)).toMatchObject({ tenant: 'default' });

    await resourceInstances.bulkDelete([`${DOCUMENT}:plan`]);
    await expectAttributes('after bulkDelete', { guide: {} });
  }));

it('roles.bulkCreateOrReplace creates the new roles and replaces the existing ones', () =>
  describeApiErrors(logger, async () => {
    const { roles } = permit.api;
    const created = await roles.bulkCreateOrReplace([
      { key: READER, name: 'Reader', description: 'Reads' },
      { key: WRITER, name: 'Writer' },
    ]);
    expect(created.created.toSorted()).toEqual([READER, WRITER].toSorted());
    expect(created.updated).toEqual([]);

    const replaced = await roles.bulkCreateOrReplace([
      { key: READER, name: 'Renamed reader', description: 'Reads everything' },
      { key: WRITER, name: 'Renamed writer' },
    ]);
    expect(replaced.created).toEqual([]);
    expect(replaced.updated.toSorted()).toEqual([READER, WRITER].toSorted());
    expect(await roles.get(READER)).toMatchObject({
      name: 'Renamed reader',
      description: 'Reads everything',
    });
    expect(await roles.get(WRITER)).toMatchObject({ name: 'Renamed writer' });
  }));

it('roleAssignments.bulkAssign assigns every role and bulkUnassign removes only its own', () =>
  describeApiErrors(logger, async () => {
    const { roles, roleAssignments, users } = permit.api;
    await roles.create({ key: ASSIGNED, name: 'Assigned' });
    const assignments = [UNASSIGNED_USER, ASSIGNED_USER].map((user) => ({
      user,
      role: ASSIGNED,
      tenant: 'default',
    }));
    for (const { user } of assignments) {
      await users.create({ key: user });
    }
    const listUsers = async () => {
      const listed = await roleAssignments.list({ role: ASSIGNED });
      return listed.map(({ user }) => user).toSorted();
    };
    const expectUsers = (step: string, expected: string[]) =>
      waitFor(listUsers, (listed) => isDeepStrictEqual(listed, expected.toSorted()), {
        timeoutMs: TIMEOUT_MS,
        message: `${step}, expected the role to be assigned to ${expected.join(', ')}`,
      });

    expect(await roleAssignments.bulkAssign(assignments)).toEqual({ assignments_created: 2 });
    await expectUsers('after bulkAssign', [UNASSIGNED_USER, ASSIGNED_USER]);

    expect(await roleAssignments.bulkUnassign(assignments.slice(0, 1))).toEqual({
      assignments_removed: 1,
    });
    await expectUsers('after bulkUnassign', [ASSIGNED_USER]);
  }));
