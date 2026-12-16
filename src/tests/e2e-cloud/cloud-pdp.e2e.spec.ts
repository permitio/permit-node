import type { ICheckQuery, IPermitClient, IResource, TenantPermissions } from '#src/index';
import { cleanUp, createTestClient, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

const CLOUD_PDP_URL = 'https://cloudpdp.api.permit.io';

// Keys unique to this run, so entities left by an earlier run can't change the results.
const RUN_ID = `${process.pid}-${Date.now()}`;
const unique = (key: string) => `cloud-pdp-${key}-${RUN_ID}`;
const DOCUMENT = unique('document');
const ROLE = unique('role');
const READER = unique('reader');
// The reader has the role, which grants `read` alone, in the first tenant and not the second.
const TENANT = unique('tenant-1');
const OTHER_TENANT = unique('tenant-2');
// Never created: the cloud PDP has no data about this user.
const STRANGER = unique('stranger');

// Each test waits for the first allowed answer of the method it is about, since the cloud PDP
// applies the writes of beforeAll in its own time. Waiting cannot turn a denied answer into an
// allowed one, so those are asked for once, after it.
const PROPAGATION_TIMEOUT_MS = 120_000;

let permit: IPermitClient;

beforeAll(async () => {
  ({ permit } = createTestClient());
  expect(permit.config.pdp, 'set CLOUD_PDP=true and leave PDP_URL unset').toBe(CLOUD_PDP_URL);
  const { api } = permit;
  await api.resources.create({
    key: DOCUMENT,
    name: DOCUMENT,
    actions: { read: {}, delete: {} },
  });
  await api.roles.create({ key: ROLE, name: ROLE, permissions: [`${DOCUMENT}:read`] });
  await api.tenants.create({ key: TENANT, name: TENANT });
  await api.tenants.create({ key: OTHER_TENANT, name: OTHER_TENANT });
  await api.users.create({ key: READER, role_assignments: [{ role: ROLE, tenant: TENANT }] });
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  // Deleting the user removes its role assignment.
  await cleanUp({
    [`user ${READER}`]: () => api.users.delete(READER),
    [`tenant ${TENANT}`]: () => api.tenants.delete(TENANT),
    [`tenant ${OTHER_TENANT}`]: () => api.tenants.delete(OTHER_TENANT),
    [`role ${ROLE}`]: () => api.roles.delete(ROLE),
    [`resource ${DOCUMENT}`]: () => api.resources.delete(DOCUMENT),
  });
  await expectNotFound(() => api.users.get(READER), `user ${READER}`);
  await expectNotFound(() => api.tenants.get(TENANT), `tenant ${TENANT}`);
  await expectNotFound(() => api.tenants.get(OTHER_TENANT), `tenant ${OTHER_TENANT}`);
  await expectNotFound(() => api.roles.get(ROLE), `role ${ROLE}`);
  await expectNotFound(() => api.resources.get(DOCUMENT), `resource ${DOCUMENT}`);
});

/** Repeats `query` until `accept` takes its answer, or fails with the last one. */
const settled = <T>(
  message: string,
  query: () => Promise<T>,
  accept: (answer: T) => boolean,
): Promise<T> => waitFor(query, accept, { timeoutMs: PROPAGATION_TIMEOUT_MS, message });

const documentIn = (tenant: string, key?: string): IResource => ({
  type: DOCUMENT,
  tenant,
  ...(key !== undefined && { key }),
});

const byReader = (action: string, resource: IResource): ICheckQuery => ({
  user: READER,
  action,
  resource,
});

it('check allows what the role grants in its tenant, and nothing else', async () => {
  await settled(
    'check did not allow the reader to read in their tenant',
    () => permit.check(READER, 'read', documentIn(TENANT)),
    (allowed) => allowed,
  );

  expect(await permit.check(READER, 'delete', documentIn(TENANT))).toBe(false);
  expect(await permit.check(READER, 'read', documentIn(OTHER_TENANT))).toBe(false);
  expect(await permit.check(STRANGER, 'read', documentIn(TENANT))).toBe(false);
});

it('bulkCheck answers each check in order', async () => {
  const decisions = await settled(
    'bulkCheck did not allow the first and the last check',
    () =>
      permit.bulkCheck([
        byReader('read', documentIn(TENANT)),
        byReader('delete', documentIn(TENANT)),
        byReader('read', documentIn(OTHER_TENANT)),
        byReader('read', documentIn(TENANT, 'one')),
      ]),
    (answers) => answers[0] === true && answers.at(-1) === true,
  );
  expect(decisions).toEqual([true, false, false, true]);
});

it('getUserPermissions lists the tenant where the user has a role, and no other', async () => {
  const key = `__tenant:${TENANT}`;
  const permissions = await settled(
    'getUserPermissions did not list the role and its permission in the tenant of the reader',
    () => permit.getUserPermissions(READER, [TENANT, OTHER_TENANT]),
    (answer) =>
      answer[key]?.roles?.includes(ROLE) === true &&
      answer[key].permissions.includes(`${DOCUMENT}:read`),
  );
  expect(Object.keys(permissions)).toEqual([key]);
  const entry: TenantPermissions | undefined = permissions[key];
  expect(entry?.permissions).toEqual([`${DOCUMENT}:read`]);
  expect(entry?.tenant?.key).toBe(TENANT);

  expect(await permit.getUserPermissions(STRANGER, [TENANT, OTHER_TENANT])).toEqual({});
});

it('getAuthorizedUsers names the users who may take the action, and why', async () => {
  const authorized = await settled(
    'getAuthorizedUsers did not list the reader',
    () => permit.getAuthorizedUsers('read', documentIn(TENANT)),
    ({ users }) => Object.hasOwn(users, READER),
  );
  expect(Object.keys(authorized.users)).toEqual([READER]);
  expect(authorized.users[READER]).toEqual([
    expect.objectContaining({ user: READER, tenant: TENANT }),
  ]);
  // The cloud PDP names a tenant role `__tenant#<role>`, where the container PDP names it `<role>`.
  expect([ROLE, `__tenant#${ROLE}`]).toContain(authorized.users[READER]?.[0]?.role);

  const mayDelete = await permit.getAuthorizedUsers('delete', documentIn(TENANT));
  expect(mayDelete.users).toEqual({});
  const mayReadElsewhere = await permit.getAuthorizedUsers('read', documentIn(OTHER_TENANT));
  expect(mayReadElsewhere.users).toEqual({});
});

it('getUserTenants lists the tenants where the user has a role', async () => {
  const tenants = await settled(
    'getUserTenants did not list the tenant of the reader',
    () => permit.getUserTenants(READER),
    (answer) => answer.some(({ key }) => key === TENANT),
  );
  expect(tenants.map(({ key }) => key)).toEqual([TENANT]);

  expect(await permit.getUserTenants(STRANGER)).toEqual([]);
});
