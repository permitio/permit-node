import { PermitApiError } from '#src/api/base';
import type { ResourceInstanceCreate, ResourceInstanceUpdate } from '#src/api/resource-instances';
import type { Permit } from '#src/index';
import { RequiredError } from '#src/openapi/base';
import {
  createMockPermit,
  MOCK_API_ORIGIN,
  MOCK_PDP_ORIGIN,
  type MockTransport,
} from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

// The mock seeds an environment-level context with these defaults, so every
// resource-instance URL is scoped under `/v2/facts/{proj}/{env}/resource_instances`.
// Resource instances is a facts module, hence the `/v2/facts` prefix.
const PROJ = 'proj';
const ENV = 'env';
const COLLECTION = `/v2/facts/${PROJ}/${ENV}/resource_instances`;

describe('ResourceInstancesApi (unit)', () => {
  let permit: Permit;
  let rest: MockTransport;

  beforeEach(() => {
    ({ permit, rest } = createMockPermit());
  });

  describe('list', () => {
    it('GETs the env-scoped collection with default pagination', async () => {
      const response = [{ key: 'inst-1', resource: 'document' }];
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.list();

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      // Pagination defaults to page 1 of 100, like listDetailed(); the tenant/resource
      // filters are absent when the caller omits them.
      expect(rest.last?.params).toEqual({ page: '1', per_page: '100' });
    });

    it('forwards the tenant and resource filters plus pagination as wire params', async () => {
      rest.resolveWith([]);

      await permit.api.resourceInstances.list({
        tenant: 't1',
        resource: 'document',
        page: 2,
        perPage: 5,
      });

      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({
        tenant: 't1',
        resource: 'document',
        page: '2',
        per_page: '5',
      });
    });
  });

  describe('get / getByKey / getById', () => {
    it('GETs a single resource instance with the key in the path', async () => {
      const response = { key: 'inst-1' };
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.get('inst-1');

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/inst-1`);
    });

    it('getByKey is an alias for get', async () => {
      const response = { key: 'inst-1' };
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.getByKey('inst-1');

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/inst-1`);
    });

    it('getById is an alias for get', async () => {
      const response = { key: 'instance-id' };
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.getById('instance-id');

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/instance-id`);
    });
  });

  describe('create', () => {
    const payload: ResourceInstanceCreate = {
      key: 'inst-1',
      resource: 'document',
      tenant: 't1',
      attributes: { private: true },
    };

    it('POSTs the resource-instance body to the collection', async () => {
      const response = { ...payload, id: 'inst-id-1' };
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.create(payload);

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.data).toEqual(payload);
    });
  });

  describe('update', () => {
    it('PATCHes the resource-instance body to the keyed path', async () => {
      const body: ResourceInstanceUpdate = { attributes: { private: false } };
      const response = { key: 'inst-1' };
      rest.resolveWith(response);

      const result = await permit.api.resourceInstances.update('inst-1', body);

      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('PATCH');
      expect(rest.last?.path).toBe(`${COLLECTION}/inst-1`);
      expect(rest.last?.data).toEqual(body);
    });
  });

  describe('delete', () => {
    it('DELETEs the keyed path', async () => {
      rest.resolveWith({});

      await permit.api.resourceInstances.delete('inst-1');

      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(`${COLLECTION}/inst-1`);
    });
  });

  describe('waitForSync', () => {
    it('returns the same instance and dispatches to the REST host when proxy is off', async () => {
      const instances = permit.api.resourceInstances;

      expect(instances.waitForSync(10)).toBe(instances);

      rest.resolveWith([]);
      await instances.list();
      expect(rest.last?.origin).toBe(MOCK_API_ORIGIN);
      expect(rest.last?.path).toBe(COLLECTION);
    });

    it('returns a distinct clone that dispatches to the PDP host when proxy is on', async () => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });
      const instances = proxied.permit.api.resourceInstances;

      const synced = instances.waitForSync(10);
      expect(synced).not.toBe(instances);

      proxied.rest.resolveWith([]);
      await synced.list();
      expect(proxied.rest.last?.origin).toBe(MOCK_PDP_ORIGIN);
      expect(proxied.rest.last?.path).toBe(COLLECTION);
    });
  });

  describe('proxyFactsViaPdp', () => {
    it('routes the request through the PDP host while still using the rest transport', async () => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });
      const response = [{ key: 'inst-1', resource: 'document' }];
      proxied.rest.resolveWith(response);

      const result = await proxied.permit.api.resourceInstances.list();

      expect(result).toEqual(response);
      expect(proxied.rest.last?.method).toBe('GET');
      expect(proxied.rest.last?.origin).toBe(MOCK_PDP_ORIGIN);
      expect(proxied.rest.last?.path).toBe(COLLECTION);
    });

    const keyedCalls: [string, (client: Permit, key: string) => Promise<unknown>][] = [
      ['getResourceInstance', (client, key) => client.api.resourceInstances.get(key)],
      ['updateResourceInstance', (client, key) => client.api.resourceInstances.update(key, {})],
      ['deleteResourceInstance', (client, key) => client.api.resourceInstances.delete(key)],
    ];

    it.each(keyedCalls)('%s refuses these instance keys through the PDP', async (name, call) => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });

      for (const [key, reason] of [
        ['document:readme\n', "contain '?', '#', '%2F', a tab or a line break"],
        ['document:readme;', "end in its only ';' or start with '.;' or '..;'"],
        ['..;', "end in its only ';' or start with '.;' or '..;'"],
      ] as const) {
        const error = await rejectionOf(call(proxied.permit, key));

        expect(error).toBeInstanceOf(RequiredError);
        expect(error).toMatchObject({
          field: 'instanceId',
          message:
            `Invalid instanceId when calling ${name}: a key sent through the PDP must not ` +
            `${reason}.`,
        });
      }
      expect(proxied.rest.requests).toHaveLength(0);
    });

    it.each(keyedCalls)('%s sends these instance keys', async (_name, call) => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });
      for (const [target, key, sent] of [
        [proxied, 'document:a;b', 'document%3Aa%3Bb'],
        [{ permit, rest }, 'document:readme\n', 'document%3Areadme%0A'],
        [{ permit, rest }, 'document:readme;', 'document%3Areadme%3B'],
      ] as const) {
        target.rest.resolveWith({});
        await call(target.permit, key);
        expect(target.rest.last?.path).toBe(`${COLLECTION}/${sent}`);
      }
    });
  });

  describe('error mapping', () => {
    it('maps a 404 to PermitApiError carrying the upstream response', async () => {
      rest.rejectWith(404, { message: 'not found' });

      const error = await permit.api.resourceInstances.get('missing').catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(404);
    });

    it('maps a 409 conflict on create to PermitApiError', async () => {
      rest.rejectWith(409, { message: 'already exists' });

      const error = await permit.api.resourceInstances
        .create({ key: 'inst-1', resource: 'document', tenant: 'default' })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(409);
    });
  });
});
