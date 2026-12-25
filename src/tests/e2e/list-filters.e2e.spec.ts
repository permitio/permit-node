import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so a list that is filtered by one of them holds only the entities
// created here.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `filters_${key}_${RUN_ID}`;

const EAST = unique('east');
const WEST = unique('west');
const NORTH = unique('north');
const FOLDER = unique('folder');
const DOCUMENT = unique('document');
const READER = unique('reader');
const WRITER = unique('writer');
const OWNER = unique('owner');
const ADA = unique('ada');
const BEN = unique('ben');
const CLEO = unique('cleo');
const USER_SET = unique('user_set');

const FOLDER_IDENT = `${FOLDER}:docs`;
const README_IDENT = `${DOCUMENT}:readme`;
const PARENT = { subject: FOLDER_IDENT, relation: 'parent', object: README_IDENT, tenant: EAST };

// One assignment for every user, role and tenant, so a filter that loses one of two values finds
// one assignment fewer. Ada's second one is on a resource instance.
const ASSIGNMENTS = [
  { user: ADA, role: READER, tenant: EAST },
  { user: BEN, role: WRITER, tenant: WEST },
  { user: CLEO, role: OWNER, tenant: NORTH },
  { user: ADA, role: 'viewer', tenant: EAST, resource_instance: README_IDENT },
];

beforeAll(async () => {
  ({ permit, logger } = createTestClient());
  const { api } = permit;
  await describeApiErrors(logger, async () => {
    for (const key of [EAST, WEST, NORTH]) {
      await api.tenants.create({ key, name: key, attributes: { tier: 'gold' } });
    }
    await api.resources.create({
      key: FOLDER,
      name: 'Folder',
      actions: { read: {} },
      type_attributes: { owner: ADA, tier: 2 },
    });
    await api.resources.create({
      key: DOCUMENT,
      name: 'Document',
      actions: { read: {} },
      roles: { viewer: { name: 'Viewer', permissions: ['read'] } },
      relations: { parent: FOLDER },
    });
    for (const key of [READER, WRITER, OWNER]) {
      await api.roles.create({ key, name: key });
    }
    await api.conditionSets.create({
      key: USER_SET,
      name: USER_SET,
      type: 'userset',
      conditions: { allOf: [{ 'user.email': { equals: 'ada@example.com' } }] },
    });
    for (const key of [ADA, BEN, CLEO]) {
      await api.users.create({ key, first_name: 'Test' });
    }
    await api.resourceInstances.create({ key: 'docs', resource: FOLDER, tenant: EAST });
    for (const key of ['readme', 'readme-old', 'notes', 'todo']) {
      await api.resourceInstances.create({
        key,
        resource: DOCUMENT,
        tenant: EAST,
        attributes: { draft: true },
      });
    }
    await api.relationshipTuples.create(PARENT);
    for (const assignment of ASSIGNMENTS) {
      await api.roleAssignments.assign(assignment);
    }
  });
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  const steps: Record<string, () => Promise<unknown>> = {};
  // Deleting the users removes their role assignments, and deleting the resources removes their
  // instances and relationship tuples.
  for (const key of [ADA, BEN, CLEO]) {
    steps[`user ${key}`] = () => api.users.delete(key);
  }
  for (const key of [DOCUMENT, FOLDER]) {
    steps[`resource ${key}`] = () => api.resources.delete(key);
  }
  for (const key of [READER, WRITER, OWNER]) {
    steps[`role ${key}`] = () => api.roles.delete(key);
  }
  steps[`condition set ${USER_SET}`] = () => api.conditionSets.delete(USER_SET);
  for (const key of [EAST, WEST, NORTH]) {
    steps[`tenant ${key}`] = () => api.tenants.delete(key);
  }
  await cleanUp(steps);
});

/** Waits until `list` returns exactly the expected names, in any order, and nothing else. */
async function expectListed(
  filter: string,
  list: () => Promise<string[]>,
  expected: string[],
): Promise<void> {
  const sorted = expected.toSorted();
  await waitFor(
    async () => (await list()).toSorted(),
    (names) => isDeepStrictEqual(names, sorted),
    { message: `the list filtered by ${filter} is not ${JSON.stringify(sorted)}` },
  );
}

it.each([
  { filter: 'two users', params: { user: [ADA, BEN] }, expected: [READER, 'viewer', WRITER] },
  { filter: 'two roles', params: { role: [READER, WRITER] }, expected: [READER, WRITER] },
  {
    filter: 'two tenants',
    params: { tenant: [EAST, WEST] },
    expected: [READER, 'viewer', WRITER],
  },
  { filter: 'a resource', params: { resource: DOCUMENT }, expected: ['viewer'] },
])('roleAssignments.list filters by $filter', ({ filter, params, expected }) =>
  describeApiErrors(logger, () =>
    expectListed(
      filter,
      async () => (await permit.api.roleAssignments.list(params)).map(({ role }) => role),
      expected,
    ),
  ),
);

it('roleAssignments.listDetailed returns the user, role, tenant and resource instance', () =>
  describeApiErrors(logger, async () => {
    const page = await waitFor(
      () => permit.api.roleAssignments.listDetailed({ user: [ADA], tenant: EAST }),
      ({ total_count }) => total_count === 2,
      { message: 'Ada does not have two role assignments' },
    );
    for (const assignment of page.data) {
      expect(assignment.user).toMatchObject({ key: ADA, first_name: 'Test' });
      expect(assignment.tenant).toMatchObject({ key: EAST, attributes: { tier: 'gold' } });
    }
    const onTenant = page.data.find(({ role }) => role.key === READER);
    const onInstance = page.data.find(({ role }) => role.key === 'viewer');
    expect(onTenant?.resource_instance ?? null).toBeNull();
    expect(onInstance?.resource_instance).toMatchObject({ key: 'readme', resource: DOCUMENT });
  }));

it('resourceInstances.list finds several parts of keys, in upper or lower case', () =>
  describeApiErrors(logger, () =>
    expectListed(
      'READ and notes',
      async () => {
        const instances = await permit.api.resourceInstances.list({
          resource: DOCUMENT,
          search: ['READ', 'notes'],
        });
        return instances.map(({ key }) => key);
      },
      ['readme', 'readme-old', 'notes'],
    ),
  ));

it('resourceInstances.listDetailed finds whole keys and returns the relationships', () =>
  describeApiErrors(logger, async () => {
    const page = await waitFor(
      () =>
        permit.api.resourceInstances.listDetailed({
          resource: DOCUMENT,
          search: ['readme', 'notes'],
        }),
      ({ total_count }) => total_count === 2,
      { message: 'the search for readme and notes does not find two instances' },
    );
    expect(page.data.map(({ key }) => key).toSorted()).toEqual(['notes', 'readme']);
    const { subject, relation, object } = PARENT;
    expect(page.data.find(({ key }) => key === 'readme')).toMatchObject({
      attributes: { draft: true },
      relationships: [{ subject, relation, object }],
    });
  }));

it('relationshipTuples.listDetailed returns the instances, the relation and the tenant', () =>
  describeApiErrors(logger, async () => {
    const page = await waitFor(
      () => permit.api.relationshipTuples.listDetailed({ subject: FOLDER_IDENT, tenant: EAST }),
      ({ total_count }) => total_count === 1,
      { message: 'the folder is not the subject of one relationship tuple' },
    );
    expect(page.data[0]).toMatchObject({
      ...PARENT,
      subject_details: { key: 'docs', resource: FOLDER },
      relation_details: { key: 'parent' },
      object_details: { key: 'readme', resource: DOCUMENT, attributes: { draft: true } },
      tenant_details: { key: EAST, attributes: { tier: 'gold' } },
    });
  }));

// Each text is the end of one key, so the lists also show that the search matches part of a key.
it.each([
  {
    method: 'roles.list',
    list: (search: string) => permit.api.roles.list({ search }),
    expected: READER,
  },
  {
    method: 'resources.list',
    list: (search: string) => permit.api.resources.list({ search }),
    expected: FOLDER,
  },
  {
    method: 'conditionSets.list',
    list: (search: string) => permit.api.conditionSets.list({ search }),
    expected: USER_SET,
  },
])('$method finds part of a key', ({ list, expected }) => {
  const search = expected.replace('filters_', '');
  return describeApiErrors(logger, () =>
    expectListed(search, async () => (await list(search)).map(({ key }) => key), [expected]),
  );
});

it('resources.list returns the built-in resources only with includeBuiltIn', () =>
  describeApiErrors(logger, async () => {
    const { resources } = permit.api;
    const search = '__user';
    const withBuiltIn = await resources.list({ search, includeBuiltIn: true });
    expect(withBuiltIn.map(({ key }) => key)).toContain('__user');
    const withoutBuiltIn = await resources.list({ search });
    expect(withoutBuiltIn.map(({ key }) => key)).not.toContain('__user');
  }));

it.each([
  { filter: 'type attributes that both match', tier: 2, expected: [FOLDER] },
  { filter: 'type attributes of which one does not match', tier: 3, expected: [] },
])('resources.list filters by $filter', ({ filter, tier, expected }) =>
  describeApiErrors(logger, () =>
    expectListed(
      filter,
      async () => {
        const found = await permit.api.resources.list({ typeAttributes: { owner: ADA, tier } });
        return found.map(({ key }) => key);
      },
      expected,
    ),
  ),
);

it('tenants.listTenantUsers returns the instance roles with includeResourceInstanceRoles', () =>
  describeApiErrors(logger, async () => {
    const page = await waitFor(
      () =>
        permit.api.tenants.listTenantUsers({
          tenantKey: EAST,
          search: ADA,
          includeResourceInstanceRoles: true,
        }),
      ({ total_count }) => total_count === 1,
      { message: 'Ada is not listed in the tenant' },
    );
    expect(page.data[0]?.associated_tenants).toMatchObject([
      {
        tenant: EAST,
        roles: [READER],
        resource_instance_roles: [{ resource: DOCUMENT, role: 'viewer' }],
      },
    ]);
  }));
