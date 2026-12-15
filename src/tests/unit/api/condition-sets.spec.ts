import { PermitApiError } from '#src/api/base';
import type { ConditionSetCreate, ConditionSetUpdate } from '#src/api/condition-sets';
import { type ConditionSetRenderIssueRead, type Permit, RenderIssueCode } from '#src/index';
import { createMockPermit, type MockTransport } from '#src/tests/helpers/mock-api';

// The mock seeds an environment-level context with these defaults, so every
// condition-sets URL is scoped under `/v2/schema/{proj}/{env}/condition_sets`.
const PROJ = 'proj';
const ENV = 'env';
const COLLECTION = `/v2/schema/${PROJ}/${ENV}/condition_sets`;

describe('ConditionSetsApi (unit)', () => {
  let permit: Permit;
  let rest: MockTransport;

  beforeEach(() => {
    ({ permit, rest } = createMockPermit());
  });

  describe('list', () => {
    it('GETs the env-scoped collection with default pagination', async () => {
      const sets = [{ key: 'us-employees', id: 'set-1' }];
      rest.resolveWith(sets);

      const result = await permit.api.conditionSets.list();

      expect(result).toEqual(sets);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      // page/per_page are serialized into the URL query string (values are strings).
      expect(rest.last?.params).toMatchObject({ page: '1', per_page: '100' });
    });

    it('forwards page and perPage as wire params', async () => {
      rest.resolveWith([]);

      await permit.api.conditionSets.list({ page: 3, perPage: 25 });

      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({ page: '3', per_page: '25' });
    });
  });

  describe('get / getByKey / getById', () => {
    const set = { key: 'us-employees', id: 'set-1' };

    it('GETs a single condition set with the key in the path', async () => {
      rest.resolveWith(set);

      const result = await permit.api.conditionSets.get('us-employees');

      expect(result).toEqual(set);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/us-employees`);
    });

    it('getByKey is an alias for get', async () => {
      rest.resolveWith(set);

      const result = await permit.api.conditionSets.getByKey('us-employees');

      expect(result).toEqual(set);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/us-employees`);
    });

    it('getById is an alias for get', async () => {
      rest.resolveWith(set);

      const result = await permit.api.conditionSets.getById('set-1');

      expect(result).toEqual(set);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/set-1`);
    });

    it.each(Object.values(RenderIssueCode))('returns the render issue %s', async (code) => {
      const issue: ConditionSetRenderIssueRead = {
        code,
        message: 'The policy of the set cannot be generated.',
        since: '2026-01-02T03:04:05Z',
      };
      rest.resolveWith({ ...set, render_issue: issue });

      const result = await permit.api.conditionSets.get('us-employees');

      expectTypeOf(result.render_issue).toEqualTypeOf<
        ConditionSetRenderIssueRead | null | undefined
      >();
      expect(result.render_issue).toEqual(issue);
    });
  });

  describe('create', () => {
    it('POSTs a userset body to the collection', async () => {
      const payload: ConditionSetCreate = {
        key: 'us-employees',
        name: 'US based employees',
        type: 'userset',
        conditions: { allOf: [{ 'user.location': { equals: 'US' } }] },
      };
      const created = { ...payload, id: 'set-1' };
      rest.resolveWith(created);

      const result = await permit.api.conditionSets.create(payload);

      expect(result).toEqual(created);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.data).toEqual(payload);
    });

    it('POSTs a resourceset body to the collection', async () => {
      const payload: ConditionSetCreate = {
        key: 'confidential-docs',
        name: 'Confidential documents',
        type: 'resourceset',
        resource_id: 'document',
        conditions: { allOf: [{ 'resource.classification': { equals: 'secret' } }] },
      };
      const created = { ...payload, id: 'set-2' };
      rest.resolveWith(created);

      const result = await permit.api.conditionSets.create(payload);

      expect(result).toEqual(created);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.data).toEqual(payload);
    });
  });

  describe('update', () => {
    it('PATCHes the condition set body to the keyed path', async () => {
      const body: ConditionSetUpdate = {
        name: 'Renamed set',
        conditions: { allOf: [{ 'user.location': { equals: 'EU' } }] },
      };
      const updated = { key: 'us-employees', name: 'Renamed set' };
      rest.resolveWith(updated);

      const result = await permit.api.conditionSets.update('us-employees', body);

      expect(result).toEqual(updated);
      expect(rest.last?.method).toBe('PATCH');
      expect(rest.last?.path).toBe(`${COLLECTION}/us-employees`);
      expect(rest.last?.data).toEqual(body);
    });
  });

  describe('delete', () => {
    it('DELETEs the keyed path', async () => {
      rest.resolveWith({});

      await permit.api.conditionSets.delete('us-employees');

      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(`${COLLECTION}/us-employees`);
    });
  });

  describe('error mapping', () => {
    it('maps a 404 to PermitApiError carrying the upstream response', async () => {
      rest.rejectWith(404, { message: 'not found' });

      const error = await permit.api.conditionSets.get('missing').catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(404);
    });

    it('maps a 409 conflict on create to PermitApiError', async () => {
      rest.rejectWith(409, { message: 'already exists' });

      const error = await permit.api.conditionSets
        .create({ key: 'us-employees', name: 'US based employees', type: 'userset' })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(409);
    });
  });
});
