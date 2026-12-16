import {
  AuthMechanism,
  type IPermitClient,
  type IResource,
  MappingRuleHttpMethod,
  type TenantDetails,
} from '#src/index';
import { cleanUp, createTestClient, expectNotFound } from '#src/tests/fixtures';
import { withPdpData } from '#src/tests/helpers/pdp-data';
import { waitFor } from '#src/tests/helpers/wait-for';

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results. No underscore: the resource's key is also the host name of its URLs.
const RUN_ID = `${process.pid}-${Date.now()}`;
const unique = (key: string) => `pdp-queries-${key}-${RUN_ID}`;
const DOCUMENT = unique('document');
const ROLE = unique('role');
const READER = unique('reader');
// A user with no role in any tenant.
const OUTSIDER = unique('outsider');
// The reader has the role, which grants `read` alone, in the first two tenants and not the third.
const TENANT = unique('tenant-1');
const SECOND_TENANT = unique('tenant-2');
const OTHER_TENANT = unique('tenant-3');
const PROXY_CONFIG = unique('proxy');
const BASE_URL = `https://${DOCUMENT}.example.com`;

const TENANT_ATTRIBUTES = { region: 'eu' };
const READER_TENANTS: TenantDetails[] = [
  { key: TENANT, attributes: TENANT_ATTRIBUTES },
  { key: SECOND_TENANT, attributes: {} },
];

// Each test waits for the first allowed answer of the method it is about, since the PDP applies
// the writes of beforeAll in its own time and one answer can be ahead of another. Waiting cannot
// turn a denied answer into an allowed one, so those are asked for once, after it.
const PROPAGATION_TIMEOUT_MS = 120_000;

let permit: IPermitClient;

beforeAll(async () => {
  ({ permit } = createTestClient());
  const { api } = permit;
  await api.resources.create({
    key: DOCUMENT,
    name: DOCUMENT,
    actions: { read: {}, delete: {} },
  });
  await api.roles.create({ key: ROLE, name: ROLE, permissions: [`${DOCUMENT}:read`] });
  await api.tenants.create({ key: TENANT, name: TENANT, attributes: TENANT_ATTRIBUTES });
  await api.tenants.create({ key: SECOND_TENANT, name: SECOND_TENANT });
  await api.tenants.create({ key: OTHER_TENANT, name: OTHER_TENANT });
  await api.users.create({
    key: READER,
    role_assignments: [
      { role: ROLE, tenant: TENANT },
      { role: ROLE, tenant: SECOND_TENANT },
    ],
  });
  await api.users.create({ key: OUTSIDER });
  const url = `${BASE_URL}/documents/{id}`;
  await api.proxyConfigs.create({
    key: PROXY_CONFIG,
    name: PROXY_CONFIG,
    // The PDP only reads the mapping rules, so the secret is never sent anywhere.
    secret: 'unused',
    auth_mechanism: AuthMechanism.Bearer,
    mapping_rules: [
      { url, http_method: MappingRuleHttpMethod.Get, resource: DOCUMENT, action: 'read' },
      { url, http_method: MappingRuleHttpMethod.Delete, resource: DOCUMENT, action: 'delete' },
    ],
  });
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  // Deleting a user removes its role assignments.
  await cleanUp({
    [`proxy config ${PROXY_CONFIG}`]: () => api.proxyConfigs.delete(PROXY_CONFIG),
    [`user ${READER}`]: () => api.users.delete(READER),
    [`user ${OUTSIDER}`]: () => api.users.delete(OUTSIDER),
    [`tenant ${TENANT}`]: () => api.tenants.delete(TENANT),
    [`tenant ${SECOND_TENANT}`]: () => api.tenants.delete(SECOND_TENANT),
    [`tenant ${OTHER_TENANT}`]: () => api.tenants.delete(OTHER_TENANT),
    [`role ${ROLE}`]: () => api.roles.delete(ROLE),
    [`resource ${DOCUMENT}`]: () => api.resources.delete(DOCUMENT),
  });
  await expectNotFound(() => api.proxyConfigs.get(PROXY_CONFIG), `proxy config ${PROXY_CONFIG}`);
  await expectNotFound(() => api.users.get(READER), `user ${READER}`);
  await expectNotFound(() => api.users.get(OUTSIDER), `user ${OUTSIDER}`);
  await expectNotFound(() => api.tenants.get(TENANT), `tenant ${TENANT}`);
  await expectNotFound(() => api.tenants.get(SECOND_TENANT), `tenant ${SECOND_TENANT}`);
  await expectNotFound(() => api.tenants.get(OTHER_TENANT), `tenant ${OTHER_TENANT}`);
  await expectNotFound(() => api.roles.get(ROLE), `role ${ROLE}`);
  await expectNotFound(() => api.resources.get(DOCUMENT), `resource ${DOCUMENT}`);
});

/**
 * Repeats `query` until `accept` takes its answer. A wait that ends without one fails with the
 * last answer and with what the PDP holds about the reader, the role, the first tenant and URLs.
 */
function settled<T>(
  message: string,
  query: () => Promise<T>,
  accept: (answer: T) => boolean,
): Promise<T> {
  const held = [
    ['users', READER],
    ['role_assignments', `user:${READER}`],
    ['role_permissions', '__tenant', ROLE],
    ['tenants', TENANT],
    ['mapping_rules'],
  ];
  return withPdpData(permit, held, () =>
    waitFor(query, accept, { timeoutMs: PROPAGATION_TIMEOUT_MS, message }),
  );
}

const documentIn = (tenant: string, key?: string): IResource => ({
  type: DOCUMENT,
  tenant,
  ...(key !== undefined && { key }),
});

const byKey = (tenants: TenantDetails[]) => tenants.toSorted((a, b) => a.key.localeCompare(b.key));

/** Whether both tenants are in the answer, and the attributes of the first one reached the PDP. */
const hasReaderTenants = (tenants: TenantDetails[]) =>
  READER_TENANTS.every(({ key, attributes }) =>
    tenants.some(
      (tenant) =>
        tenant.key === key &&
        Object.entries(attributes).every(([name, value]) => tenant.attributes[name] === value),
    ),
  );

it('checkAllTenants lists the tenants where the user may take the action', async () => {
  const allowed = await settled(
    'checkAllTenants did not list both tenants of the reader',
    () => permit.checkAllTenants(READER, 'read', DOCUMENT),
    hasReaderTenants,
  );
  expect(byKey(allowed)).toEqual(READER_TENANTS);

  expect(await permit.checkAllTenants(READER, 'delete', DOCUMENT)).toEqual([]);
  expect(await permit.checkAllTenants(OUTSIDER, 'read', DOCUMENT)).toEqual([]);
});

it('getUserTenants lists the tenants where the user has a role', async () => {
  const tenants = await settled(
    'getUserTenants did not list both tenants of the reader',
    () => permit.getUserTenants(READER),
    hasReaderTenants,
  );
  expect(byKey(tenants)).toEqual(READER_TENANTS);

  expect(await permit.getUserTenants(OUTSIDER)).toEqual([]);
});

it('getAuthorizedUsers names the users who may take the action, and why', async () => {
  const authorized = await settled(
    'getAuthorizedUsers did not list the reader',
    () => permit.getAuthorizedUsers('read', documentIn(TENANT)),
    ({ users }) => Object.hasOwn(users, READER),
  );
  expect(authorized).toEqual({
    resource: `${DOCUMENT}:*`,
    tenant: TENANT,
    users: {
      [READER]: [{ user: READER, role: ROLE, tenant: TENANT, resource: `__tenant:${TENANT}` }],
    },
  });

  const mayDelete = await permit.getAuthorizedUsers('delete', documentIn(TENANT));
  expect(mayDelete.users).toEqual({});
  const mayReadElsewhere = await permit.getAuthorizedUsers('read', documentIn(OTHER_TENANT));
  expect(mayReadElsewhere.users).toEqual({});
});

it('filterObjects keeps the objects that the user may act on, in order', async () => {
  const first = documentIn(TENANT, 'first');
  const elsewhere = documentIn(OTHER_TENANT, 'elsewhere');
  const last = documentIn(SECOND_TENANT, 'last');
  const objects = [first, elsewhere, last];
  const kept = await settled(
    'filterObjects did not keep the documents in both tenants of the reader',
    () => permit.filterObjects(READER, 'read', objects),
    (allowed) => allowed.includes(first) && allowed.includes(last),
  );
  expect(kept).toEqual([first, last]);

  expect(await permit.filterObjects(READER, 'delete', objects)).toEqual([]);
  expect(await permit.filterObjects(OUTSIDER, 'read', objects)).toEqual([]);
});

it('checkUrl decides on the resource and action of the mapping rule for the URL', async () => {
  const url = `${BASE_URL}/documents/42`;
  await settled(
    'checkUrl did not allow the reader to GET a document',
    () => permit.checkUrl(READER, 'GET', url, { tenant: TENANT }),
    (allowed) => allowed,
  );

  const denied = {
    'an action the role does not grant': () =>
      permit.checkUrl(READER, 'DELETE', url, { tenant: TENANT }),
    'a tenant without the role': () =>
      permit.checkUrl(READER, 'GET', url, { tenant: OTHER_TENANT }),
    'a user without a role': () => permit.checkUrl(OUTSIDER, 'GET', url, { tenant: TENANT }),
    'a method without a rule': () => permit.checkUrl(READER, 'POST', url, { tenant: TENANT }),
    'a path without a rule': () =>
      permit.checkUrl(READER, 'GET', `${BASE_URL}/folders/42`, { tenant: TENANT }),
  };
  for (const [reason, check] of Object.entries(denied)) {
    expect(await check(), reason).toBe(false);
  }
});

it('getLocalRoleAssignments lists the role assignments that the PDP holds', async () => {
  const assignmentIn = (tenant: string) =>
    expect.objectContaining({ user: READER, role: ROLE, tenant });
  const assignments = await settled(
    'getLocalRoleAssignments did not list both assignments of the reader',
    () => permit.getLocalRoleAssignments({ user: READER }),
    (rows) => [TENANT, SECOND_TENANT].every((key) => rows.some(({ tenant }) => tenant === key)),
  );
  expect(assignments.toSorted((a, b) => a.tenant.localeCompare(b.tenant))).toEqual([
    assignmentIn(TENANT),
    assignmentIn(SECOND_TENANT),
  ]);

  expect(await permit.getLocalRoleAssignments({ user: READER, tenant: TENANT })).toEqual([
    assignmentIn(TENANT),
  ]);
  expect(await permit.getLocalRoleAssignments({ user: READER, tenant: OTHER_TENANT })).toEqual([]);
  expect(await permit.getLocalRoleAssignments({ user: OUTSIDER })).toEqual([]);
});
