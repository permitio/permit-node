import { randomUUID } from 'node:crypto';

import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { type PdpDataPath, withPdpData } from '#src/tests/helpers/pdp-data';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `groups_${key}_${RUN_ID}`;

// The first decisions of a test also wait for the new types and roles to reach the PDP.
const POLICY_TIMEOUT_MS = 120_000;
const FACTS_TIMEOUT_MS = 60_000;

const TENANT = unique('tenant');
const TEAM = unique('team');
const DOCUMENT = unique('document');
const PLAN = 'plan';
const GUIDE = 'guide';

const LISTED = unique('listed');
const WRITERS = unique('writers');
const LEADS = unique('leads');
const SUPPORT = unique('support');
const GROUPS = [LISTED, WRITERS, LEADS, SUPPORT];

const LEAVING_WRITER = unique('leaving_writer');
const STAYING_WRITER = unique('staying_writer');
const LEAD = unique('lead');
const SUPPORTER = unique('supporter');
const USERS = [LEAVING_WRITER, STAYING_WRITER, LEAD, SUPPORTER];

const groupIdent = (key: string) => `${TEAM}:${key}`;
const viewerOf = (document: string) => ({
  role: 'viewer',
  resource: DOCUMENT,
  resource_instance: document,
  tenant: TENANT,
});

interface ExpectedRead {
  user: string;
  document: string;
  allowed: boolean;
}

/** What decides the reads: each user's groups, the groups' documents and the nested group. */
function readData(reads: ExpectedRead[]): PdpDataPath[] {
  const users = new Set(reads.map(({ user }) => `user:${user}`));
  const instances = [`${DOCUMENT}:${PLAN}`, `${DOCUMENT}:${GUIDE}`, groupIdent(SUPPORT)];
  return [
    ...[...users].map((user) => ['role_assignments', user]),
    ...instances.map((instance) => ['relationships', instance]),
    ...[DOCUMENT, TEAM].map((type) => ['resource_types', type]),
  ];
}

/** Waits until every user can read exactly the documents they should, and names the others. */
async function expectReads(step: string, timeoutMs: number, reads: ExpectedRead[]): Promise<void> {
  await withPdpData(permit, readData(reads), () =>
    waitFor(
      () =>
        Promise.all(
          reads.map(({ user, document }) =>
            permit.check(user, 'read', { type: DOCUMENT, key: document, tenant: TENANT }),
          ),
        ),
      (results) => results.every((allowed, index) => allowed === reads[index]?.allowed),
      {
        timeoutMs,
        message: step,
        describe: (results) =>
          reads
            .filter(({ allowed }, index) => allowed !== results[index])
            .map(({ user, document, allowed }) => `${user} reads ${document}: expected ${allowed}`)
            .join('; '),
      },
    ),
  );
}

beforeAll(async () => {
  ({ permit, logger } = createTestClient());
  const { api } = permit;
  await describeApiErrors(logger, async () => {
    await api.resources.create({
      key: DOCUMENT,
      name: 'Document',
      actions: { read: {} },
      roles: { viewer: { name: 'Viewer', permissions: ['read'] } },
    });
    await api.resources.create({ key: TEAM, name: 'Team', actions: { read: {} } });
    await api.tenants.create({ key: TENANT, name: TENANT });
    for (const key of [PLAN, GUIDE]) {
      await api.resourceInstances.create({ key, resource: DOCUMENT, tenant: TENANT });
    }
    for (const key of USERS) {
      await api.users.create({ key });
    }
  });
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  const steps: Record<string, () => Promise<unknown>> = {};
  for (const key of GROUPS) {
    steps[`group ${key}`] = () => api.groups.delete(groupIdent(key));
  }
  for (const key of USERS) {
    steps[`user ${key}`] = () => api.users.delete(key);
  }
  steps[`tenant ${TENANT}`] = () => api.tenants.delete(TENANT);
  steps[`resource ${TEAM}`] = () => api.resources.delete(TEAM);
  steps[`resource ${DOCUMENT}`] = () => api.resources.delete(DOCUMENT);
  await cleanUp(steps);
});

/** Creates a group of the test's type whose members can view one document. */
async function createGroup(key: string, document: string): Promise<void> {
  await permit.api.groups.create({
    group_resource_type_key: TEAM,
    group_instance_key: key,
    group_tenant: TENANT,
  });
  await permit.api.groups.assignRole(groupIdent(key), viewerOf(document));
}

it('creates, lists, gets and deletes a group', () =>
  describeApiErrors(logger, async () => {
    const { groups } = permit.api;
    const group = {
      group_resource_type_key: TEAM,
      group_instance_key: LISTED,
      group_tenant: TENANT,
    };

    expect(await groups.create(group)).toMatchObject(group);

    const listed = await waitFor(
      () => groups.list({ resource: TEAM, tenant: TENANT, search: LISTED }),
      (page) => page.total_count === 1,
      { message: 'the created group is not listed' },
    );
    const [found] = listed.data;
    assert(found !== undefined);
    expect(found).toMatchObject(group);
    expect(await groups.get(groupIdent(LISTED))).toEqual(found);
    expect(await groups.get(found.id)).toEqual(found);

    await groups.delete(groupIdent(LISTED));
    await expectNotFound(() => groups.get(groupIdent(LISTED)), `group ${LISTED}`);
  }));

it('gives the role of a group to its members until the user or the role is removed', () =>
  describeApiErrors(logger, async () => {
    const { groups } = permit.api;
    await createGroup(WRITERS, PLAN);
    await groups.assignUser(groupIdent(WRITERS), LEAVING_WRITER, { tenant: TENANT });
    await groups.assignUser(groupIdent(WRITERS), STAYING_WRITER, { tenant: TENANT });
    await expectReads('after assignRole and assignUser', POLICY_TIMEOUT_MS, [
      { user: LEAVING_WRITER, document: PLAN, allowed: true },
      { user: STAYING_WRITER, document: PLAN, allowed: true },
      { user: STAYING_WRITER, document: GUIDE, allowed: false },
    ]);

    await groups.removeUser(groupIdent(WRITERS), LEAVING_WRITER, { tenant: TENANT });
    await expectReads('after removeUser', FACTS_TIMEOUT_MS, [
      { user: LEAVING_WRITER, document: PLAN, allowed: false },
      { user: STAYING_WRITER, document: PLAN, allowed: true },
    ]);

    await groups.removeRole(groupIdent(WRITERS), viewerOf(PLAN));
    await expectReads('after removeRole', FACTS_TIMEOUT_MS, [
      { user: STAYING_WRITER, document: PLAN, allowed: false },
    ]);
  }));

it('assignGroup gives the members of the first group the role of the second, not the reverse', () =>
  describeApiErrors(logger, async () => {
    const { groups } = permit.api;
    await createGroup(LEADS, PLAN);
    await createGroup(SUPPORT, GUIDE);
    await groups.assignUser(groupIdent(LEADS), LEAD, { tenant: TENANT });
    await groups.assignUser(groupIdent(SUPPORT), SUPPORTER, { tenant: TENANT });

    const joined = await groups.assignGroup(groupIdent(LEADS), { group_instance_key: SUPPORT });
    expect(joined.group_instance_key).toBe(LEADS);
    // The first three show that both roles and the nesting have reached the PDP, so the last one
    // is the answer for the reverse direction and not a late update.
    const ownRoles = [
      { user: LEAD, document: PLAN, allowed: true },
      { user: SUPPORTER, document: GUIDE, allowed: true },
      { user: SUPPORTER, document: PLAN, allowed: false },
    ];
    await expectReads('after assignGroup', POLICY_TIMEOUT_MS, [
      { user: LEAD, document: GUIDE, allowed: true },
      ...ownRoles,
    ]);

    await groups.removeGroup(groupIdent(LEADS), { group_instance_key: SUPPORT });
    await expectReads('after removeGroup', FACTS_TIMEOUT_MS, [
      { user: LEAD, document: GUIDE, allowed: false },
      ...ownRoles,
    ]);
  }));
