import axios from 'axios';
import pino from 'pino';
import { expect, test } from 'vitest';

import type { IPermitApi } from '#src/api/api-client';
import { type IListResources, ResourcesApi } from '#src/api/resources';
import { Permit } from '#src/index';
import { startApi } from '#src/tests/helpers/api-test-server';
import { createMockPermit, MOCK_API_ORIGIN, MOCK_PDP_ORIGIN } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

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
    filtered: (api) =>
      api.resources.list({
        search: 'doc & file',
        includeBuiltIn: true,
        typeAttributes: { owner: 'Ada & Bob', tier: 2 },
      }),
    query: [
      ['search', 'doc & file'],
      ['include_built_in', 'true'],
      ['attr_owner', 'Ada & Bob'],
      ['attr_tier', '2'],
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
  await permit.api.resources.list({
    search: '',
    includeBuiltIn: false,
    typeAttributes: { owner: '', shared: false, tier: 0 },
  });
  expect(rest.last?.params).toMatchObject({
    search: '',
    include_built_in: 'false',
    attr_owner: '',
    attr_shared: 'false',
    attr_tier: '0',
  });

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

/** Starts a REST API, and a client whose Axios instance has a default param of its own. */
async function start() {
  const api = await startApi();
  const permit = new Permit({
    token: 'test-token',
    apiUrl: api.url,
    axiosInstance: axios.create({ proxy: false, params: { gateway_key: 'g-1' } }),
    log: { level: 'silent' },
  });
  permit.config.apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  return { api, permit };
}

test('resources.list sends type attributes exactly, beside the other parameters', async () => {
  const { api, permit } = await start();
  const page = { data: rows, total_count: 1, page_count: 1 };
  api.enqueue(
    {
      method: 'GET',
      path: '/v2/schema/proj/env/resources',
      query: [
        ['include_built_in', 'false'],
        ['include_total_count', 'true'],
        ['page', '2'],
        ['per_page', '3'],
        ['search', 'doc'],
        ['attr_Cost center ', ' a+b=50%2F? #é '],
        ['attr_部門[]', "it's/ok"],
        ['attr_x&page', 'y&per_page=9'],
        ['attr_page', '9'],
        ['attr_search', 'false'],
        ['gateway_key', 'g-1'],
      ],
    },
    { body: page },
  );

  const listed = await permit.api.resources.list({
    typeAttributes: {
      'Cost center ': ' a+b=50%2F? #é ',
      '部門[]': "it's/ok",
      'x&page': 'y&per_page=9',
      page: 9,
      search: false,
    },
    search: 'doc',
    includeBuiltIn: false,
    page: 2,
    perPage: 3,
    includeTotalCount: true,
  });

  expect(listed).toStrictEqual(page);
});

test('resources.list sends the filters and the page it was called with', async () => {
  const { permit, rest } = createMockPermit();
  rest.resolveWith(rows);
  const typeAttributes: Record<string, string> = { owner: 'Ada' };
  const params: IListResources = { typeAttributes, search: 'doc', includeBuiltIn: true };

  const pending = permit.api.resources.list(params);
  Object.assign(typeAttributes, { owner: 'changed', added: 'later' });
  Object.assign(params, {
    search: 'changed',
    includeBuiltIn: false,
    includeTotalCount: true,
    page: 9,
    perPage: 9,
  });
  await pending;

  expect(rest.last?.params).toStrictEqual({
    attr_owner: 'Ada',
    include_built_in: 'true',
    page: '1',
    per_page: '100',
    search: 'doc',
  });
});

test.each<{ name: string; typeAttributes: unknown }>([
  { name: 'no type attributes', typeAttributes: undefined },
  { name: 'an empty object', typeAttributes: {} },
])('resources.list does not filter by $name', async ({ typeAttributes }) => {
  const { permit, rest } = createMockPermit();
  rest.resolveWith(rows);
  await permit.api.resources.list({ typeAttributes } as IListResources);
  const path = '/v2/schema/proj/env/resources?page=1&per_page=100';
  expect(rest.last?.url).toBe(`${MOCK_API_ORIGIN}${path}`);
  expect(rest.last?.headers.get('Authorization')).toBe('Bearer test-token');
});

test('resources.list refuses a type attribute without a value before any request', async () => {
  const api = await startApi();
  const permit = new Permit({ token: 'test-token', apiUrl: api.url, log: { level: 'silent' } });
  for (const owner of [undefined, null, ['Ada'], { name: 'Ada' }]) {
    const params = { typeAttributes: { tier: 2, owner } } as unknown as IListResources;
    const error = await rejectionOf(permit.api.resources.list(params));
    expect(error, JSON.stringify(owner)).toStrictEqual(
      new TypeError('Invalid typeAttributes["owner"]: expected a string, a number or a boolean.'),
    );
  }
  expect(api.requests).toStrictEqual([]);
});

// A class that is built directly sends its requests with the caller's Axios instance as it is.
test('ResourcesApi sends type attributes beside the params of its Axios instance', async () => {
  const { api, permit } = await start();
  permit.config.axiosInstance.interceptors.request.use((config) => {
    config.params = { ...config.params, signature: 's-1' };
    return config;
  });
  const resources = new ResourcesApi(permit.config, pino({ level: 'silent' }));
  api.enqueue(
    {
      method: 'GET',
      path: '/v2/schema/proj/env/resources',
      query: [...defaults, ['attr_owner', 'Ada'], ['gateway_key', 'g-1'], ['signature', 's-1']],
    },
    { body: rows },
  );

  expect(await resources.list({ typeAttributes: { owner: 'Ada' } })).toStrictEqual(rows);
});

test('ResourcesApi without an apiUrl lists at the baseURL of its Axios instance', async () => {
  const { api, permit } = await start();
  const axiosInstance = axios.create({ baseURL: api.url, proxy: false });
  const config = { ...permit.config, apiUrl: '', axiosInstance };
  const resources = new ResourcesApi(config, pino({ level: 'silent' }));
  api.enqueue(
    { method: 'GET', path: '/v2/schema/proj/env/resources', query: defaults },
    { body: rows },
  );

  expect(await resources.list()).toStrictEqual(rows);
});
