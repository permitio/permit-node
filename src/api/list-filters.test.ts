import { expect, test } from 'vitest';

import type { IPermitApi } from '#src/api/api-client';
import { createMockPermit, MOCK_API_ORIGIN, MOCK_PDP_ORIGIN } from '#src/tests/helpers/mock-api';

interface ListCall {
  name: string;
  path: string;
  /** The facts lists go through the PDP when proxyFactsViaPdp is on. */
  proxied: boolean;
  filtered: (api: IPermitApi) => Promise<unknown>;
  query: [string, string][];
  unfiltered: (api: IPermitApi) => Promise<unknown>;
}

const lists: ListCall[] = [
  {
    name: 'roleAssignments.list',
    path: '/v2/facts/proj/env/role_assignments',
    proxied: true,
    filtered: (api) =>
      api.roleAssignments.list({
        user: ['alice & co', 'bob'],
        role: ['viewer', 'editor'],
        tenant: ['east', 'west'],
        resource: 'document',
      }),
    query: [
      ['user', 'alice & co'],
      ['user', 'bob'],
      ['role', 'viewer'],
      ['role', 'editor'],
      ['tenant', 'east'],
      ['tenant', 'west'],
      ['resource', 'document'],
    ],
    unfiltered: (api) => api.roleAssignments.list({}),
  },
  {
    name: 'roleAssignments.listDetailed',
    path: '/v2/facts/proj/env/role_assignments/detailed',
    proxied: false,
    filtered: (api) =>
      api.roleAssignments.listDetailed({
        user: ['alice & co', 'bob'],
        role: ['viewer', 'editor'],
        tenant: ['east', 'west'],
        resource: 'document',
      }),
    query: [
      ['user', 'alice & co'],
      ['user', 'bob'],
      ['role', 'viewer'],
      ['role', 'editor'],
      ['tenant', 'east'],
      ['tenant', 'west'],
      ['resource', 'document'],
    ],
    unfiltered: (api) => api.roleAssignments.listDetailed(),
  },
  {
    name: 'resourceInstances.list',
    path: '/v2/facts/proj/env/resource_instances',
    proxied: true,
    filtered: (api) => api.resourceInstances.list({ search: ['budget & plan', 'readme'] }),
    query: [
      ['search', 'budget & plan'],
      ['search', 'readme'],
    ],
    unfiltered: (api) => api.resourceInstances.list(),
  },
  {
    name: 'tenants.listTenantUsers',
    path: '/v2/facts/proj/env/tenants/east/users',
    proxied: true,
    filtered: (api) =>
      api.tenants.listTenantUsers({ tenantKey: 'east', includeResourceInstanceRoles: true }),
    query: [['include_resource_instance_roles', 'true']],
    unfiltered: (api) => api.tenants.listTenantUsers({ tenantKey: 'east' }),
  },
  {
    name: 'roles.list',
    path: '/v2/schema/proj/env/roles',
    proxied: false,
    filtered: (api) => api.roles.list({ search: 'admin & owner' }),
    query: [['search', 'admin & owner']],
    unfiltered: (api) => api.roles.list(),
  },
  {
    name: 'resources.list',
    path: '/v2/schema/proj/env/resources',
    proxied: false,
    filtered: (api) => api.resources.list({ search: 'doc & file', includeBuiltIn: true }),
    query: [
      ['search', 'doc & file'],
      ['include_built_in', 'true'],
    ],
    unfiltered: (api) => api.resources.list(),
  },
  {
    name: 'conditionSets.list',
    path: '/v2/schema/proj/env/condition_sets',
    proxied: false,
    filtered: (api) => api.conditionSets.list({ search: 'us & eu' }),
    query: [['search', 'us & eu']],
    unfiltered: (api) => api.conditionSets.list(),
  },
];

const rows = [{ key: 'one' }];
const defaults: [string, string][] = [
  ['page', '1'],
  ['per_page', '100'],
];

function sentQuery(url: string | undefined): [string, string][] {
  return [...new URL(url ?? '', 'http://missing.invalid').searchParams].toSorted();
}

test.each(lists.flatMap((list) => [false, true].map((proxy) => ({ ...list, proxy }))))(
  '$name sends every value of its filters once (proxyFactsViaPdp=$proxy)',
  async ({ path, proxied, filtered, query, proxy }) => {
    const { permit, rest } = createMockPermit({ proxyFactsViaPdp: proxy });
    rest.resolveWith(rows);

    expect(await filtered(permit.api)).toStrictEqual(rows);

    expect(rest.requests).toHaveLength(1);
    expect(rest.last).toMatchObject({
      method: 'GET',
      origin: proxy && proxied ? MOCK_PDP_ORIGIN : MOCK_API_ORIGIN,
      path,
    });
    expect(sentQuery(rest.last?.url)).toStrictEqual([...query, ...defaults].toSorted());
  },
);

test.each(lists)('$name sends only pagination without filters', async ({ unfiltered }) => {
  const { permit, rest } = createMockPermit();
  rest.resolveWith(rows);

  await unfiltered(permit.api);

  expect(sentQuery(rest.last?.url)).toStrictEqual(defaults);
});

test.each(lists)('$name rejects when the API refuses a filter', async ({ filtered }) => {
  const { permit, rest } = createMockPermit();
  for (const status of [404, 422]) {
    rest.rejectWith(status, { message: 'filter rejected' });
    await expect(filtered(permit.api), `HTTP ${status}`).rejects.toMatchObject({
      name: 'PermitApiError',
      status,
    });
  }
});

test('an empty list of filter values does not filter', async () => {
  const { permit, rest } = createMockPermit();
  const empty = { user: [], role: [], tenant: [] };
  for (const call of [
    () => permit.api.roleAssignments.list(empty),
    () => permit.api.roleAssignments.listDetailed(empty),
    () => permit.api.resourceInstances.list({ search: [] }),
  ]) {
    rest.resolveWith(rows);
    await call();
    expect(sentQuery(rest.last?.url)).toStrictEqual(defaults);
  }
});

test.each<{
  name: string;
  path: string;
  filters: string[];
  list: (api: IPermitApi, values: string[]) => Promise<unknown>;
}>([
  {
    name: 'roleAssignments.list',
    path: '/v2/facts/proj/env/role_assignments',
    filters: ['user', 'role', 'tenant'],
    list: (api, values) => api.roleAssignments.list({ user: values, role: values, tenant: values }),
  },
  {
    name: 'roleAssignments.listDetailed',
    path: '/v2/facts/proj/env/role_assignments/detailed',
    filters: ['user', 'role', 'tenant'],
    list: (api, values) =>
      api.roleAssignments.listDetailed({ user: values, role: values, tenant: values }),
  },
  {
    name: 'resourceInstances.list',
    path: '/v2/facts/proj/env/resource_instances',
    filters: ['search'],
    list: (api, values) => api.resourceInstances.list({ search: values }),
  },
  {
    name: 'resourceInstances.listDetailed',
    path: '/v2/facts/proj/env/resource_instances/detailed',
    filters: ['search'],
    list: (api, values) => api.resourceInstances.listDetailed({ search: values }),
  },
])('$name sends the filter values it was called with', async ({ path, filters, list }) => {
  const { permit, rest } = createMockPermit();
  rest.resolveWith(rows);
  const values = ['one', 'two'];

  const pending = list(permit.api, values);
  values.splice(0, values.length, 'changed');
  await pending;

  expect(rest.last?.path).toBe(path);
  expect(sentQuery(rest.last?.url)).toStrictEqual(
    [
      ...filters.flatMap((name): [string, string][] => [
        [name, 'one'],
        [name, 'two'],
      ]),
      ...defaults,
    ].toSorted(),
  );
});

test('false and empty filter values are sent', async () => {
  const { permit, rest } = createMockPermit();
  rest.resolveWith(rows);
  await permit.api.resources.list({ search: '', includeBuiltIn: false });
  expect(rest.last?.params).toMatchObject({ search: '', include_built_in: 'false' });

  rest.resolveWith(rows);
  await permit.api.roles.list({ search: '' });
  expect(rest.last?.params).toMatchObject({ search: '' });

  rest.resolveWith(rows);
  await permit.api.conditionSets.list({ search: '' });
  expect(rest.last?.params).toMatchObject({ search: '' });

  rest.resolveWith(rows);
  await permit.api.roleAssignments.list({ user: '', role: '', tenant: '', resource: '' });
  expect(rest.last?.params).toMatchObject({ user: '', role: '', tenant: '', resource: '' });

  rest.resolveWith(rows);
  await permit.api.tenants.listTenantUsers({
    tenantKey: 'east',
    includeResourceInstanceRoles: false,
  });
  expect(rest.last?.params).toMatchObject({ include_resource_instance_roles: 'false' });
});
