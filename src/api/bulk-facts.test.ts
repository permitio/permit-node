import { expect, test } from 'vitest';

import { PermitContextError } from '#src/api/context';
import type { IPermitApi } from '#src/api/api-client';
import type { ResourceInstanceCreate } from '#src/api/resource-instances';
import type { TenantCreate } from '#src/api/tenants';
import { createMockPermit, MOCK_API_ORIGIN, MOCK_PDP_ORIGIN } from '#src/tests/helpers/mock-api';

const tenants: TenantCreate[] = [
  { key: 'east', name: 'East', attributes: { region: null } },
  { key: 'west', name: 'West' },
];
const instances: ResourceInstanceCreate[] = [
  { resource: 'document', key: 'budget', tenant: 'east', attributes: { private: true } },
  { resource: 'document', key: 'readme', tenant: 'west' },
];

interface BulkCall {
  name: string;
  method: string;
  route: string;
  body: object;
  run: (api: Pick<IPermitApi, 'resourceInstances' | 'tenants'>) => Promise<object>;
}

const calls: BulkCall[] = [
  {
    name: 'tenants.bulkCreate',
    method: 'POST',
    route: 'bulk/tenants',
    body: { operations: tenants },
    run: (api) => api.tenants.bulkCreate(tenants),
  },
  {
    name: 'tenants.bulkDelete',
    method: 'DELETE',
    route: 'bulk/tenants',
    body: { idents: ['east', 'west'] },
    run: (api) => api.tenants.bulkDelete(['east', 'west']),
  },
  {
    name: 'resourceInstances.bulkReplace',
    method: 'PUT',
    route: 'bulk/resource_instances',
    body: { operations: instances },
    run: (api) => api.resourceInstances.bulkReplace(instances),
  },
  {
    name: 'resourceInstances.bulkDelete',
    method: 'DELETE',
    route: 'bulk/resource_instances',
    body: { idents: ['document:budget', 'document:readme'] },
    run: (api) => api.resourceInstances.bulkDelete(['document:budget', 'document:readme']),
  },
];

const routing = [
  { proxyFactsViaPdp: false, origin: MOCK_API_ORIGIN },
  { proxyFactsViaPdp: true, origin: MOCK_PDP_ORIGIN },
];

test.each(calls.flatMap((call) => routing.map((route) => ({ ...call, ...route }))))(
  '$name sends one $method to $origin (proxyFactsViaPdp=$proxyFactsViaPdp)',
  async ({ method, route, body, run, proxyFactsViaPdp, origin }) => {
    const { permit, rest } = createMockPermit({
      proxyFactsViaPdp,
      project: 'project | east',
      environment: 'environment east',
    });
    rest.resolveWith({});

    expect(await run(permit.api)).toStrictEqual({});

    expect(rest.requests).toHaveLength(1);
    expect(rest.last).toMatchObject({
      method,
      origin,
      path: `/v2/facts/project%20%7C%20east/environment%20east/${route}`,
      params: {},
    });
    expect(rest.last?.data).toStrictEqual(body);
    expect(rest.last?.headers.get('Content-Type')).toBe('application/json');
    expect(rest.last?.headers.get('Authorization')).toBe('Bearer test-token');
  },
);

test.each(calls)(
  '$name sends the same request on a waitForSync clone',
  async ({ method, route, body, run }) => {
    const { permit, rest } = createMockPermit({ proxyFactsViaPdp: true });
    rest.resolveWith({});

    await run({
      tenants: permit.api.tenants.waitForSync(5),
      resourceInstances: permit.api.resourceInstances.waitForSync(5),
    });

    expect(rest.requests).toHaveLength(1);
    expect(rest.last).toMatchObject({
      method,
      origin: MOCK_PDP_ORIGIN,
      path: `/v2/facts/proj/env/${route}`,
    });
    expect(rest.last?.data).toStrictEqual(body);
  },
);

test.each(calls)('$name returns the fields of a later API unchanged', async ({ run }) => {
  const { permit, rest } = createMockPermit();
  const result = { future_field: ['kept'] };
  rest.resolveWith(result);

  expect(await run(permit.api)).toStrictEqual(result);
});

test.each(calls)('$name rejects each failed status without a retry', async ({ run }) => {
  const { permit, rest } = createMockPermit();
  const statuses = [400, 403, 404, 409, 422];
  for (const status of statuses) {
    rest.rejectWith(status, { message: 'bulk request rejected' });
    await expect(run(permit.api), `HTTP ${status}`).rejects.toMatchObject({
      name: 'PermitApiError',
      status,
      message: 'bulk request rejected',
    });
  }
  expect(rest.requests).toHaveLength(statuses.length);
});

test.each(calls)('$name requires environment context before dispatch', async ({ run }) => {
  const { permit, rest } = createMockPermit({ contextLevel: 'project' });

  const rejected = run(permit.api);
  await expect(rejected).rejects.toBeInstanceOf(PermitContextError);
  await expect(rejected).rejects.toThrow('requires an API context of ENVIRONMENT');

  expect(rest.requests).toHaveLength(0);
});
