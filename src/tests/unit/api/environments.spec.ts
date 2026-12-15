import { PermitApiError } from '#src/api/base';
import { PermitContextError } from '#src/api/context';
import {
  type EnvironmentCopy,
  type EnvironmentCreate,
  type EnvironmentUpdate,
} from '#src/api/environments';
import { Permit } from '#src/index';
import { RequiredError } from '#src/openapi/base';
import { createMockPermit, type MockTransport } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

// Environments live under a project: their paths are
// `/v2/projects/{projectKey}/envs[/{environmentKey}]`. Every method requires an
// organization context and takes the project/environment keys as explicit
// arguments (not from the seeded scope). create and copy need at least a
// project-level key, so the mock is seeded at the organization level.
const PROJECT = 'proj-a';
const ENV = 'env-a';
const COLLECTION = `/v2/projects/${PROJECT}/envs`;
const RESOURCE = `${COLLECTION}/${ENV}`;

describe('EnvironmentsApi (unit)', () => {
  let permit: Permit;
  let rest: MockTransport;

  beforeEach(() => {
    ({ permit, rest } = createMockPermit({ contextLevel: 'organization' }));
  });

  describe('list', () => {
    it('GETs the project-scoped collection with default pagination', async () => {
      const environments = [{ key: ENV, id: 'env-id-1' }];
      rest.resolveWith(environments);

      const result = await permit.api.environments.list({ projectKey: PROJECT });

      expect(result).toEqual(environments);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({ page: '1', per_page: '100' });
    });

    it('forwards page and perPage as wire params', async () => {
      rest.resolveWith([]);

      await permit.api.environments.list({ projectKey: PROJECT, page: 2, perPage: 10 });

      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({ page: '2', per_page: '10' });
    });
  });

  describe('get / getByKey / getById', () => {
    const environment = { key: ENV, id: 'env-id-1' };

    it('GETs a single environment with both keys in the path', async () => {
      rest.resolveWith(environment);

      const result = await permit.api.environments.get(PROJECT, ENV);

      expect(result).toEqual(environment);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(RESOURCE);
    });

    it('getByKey is an alias for get', async () => {
      rest.resolveWith(environment);

      const result = await permit.api.environments.getByKey(PROJECT, ENV);

      expect(result).toEqual(environment);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(RESOURCE);
    });

    it('getById is an alias for get', async () => {
      rest.resolveWith(environment);

      const result = await permit.api.environments.getById(PROJECT, ENV);

      expect(result).toEqual(environment);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(RESOURCE);
    });
  });

  describe('getStats', () => {
    it('GETs the stats sub-path', async () => {
      const stats = { key: ENV, stats: { roles: 2, users: 3 } };
      rest.resolveWith(stats);

      const result = await permit.api.environments.getStats(PROJECT, ENV);

      expect(result).toEqual(stats);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${RESOURCE}/stats`);
    });
  });

  describe('getApiKey', () => {
    it('GETs the api-key path keyed by project and environment', async () => {
      const apiKey = { id: 'key-1', secret: 'permit_key' };
      rest.resolveWith(apiKey);

      const result = await permit.api.environments.getApiKey(PROJECT, ENV);

      expect(result).toEqual(apiKey);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`/v2/api-key/${PROJECT}/${ENV}`);
    });
  });

  describe('create', () => {
    const payload: EnvironmentCreate = {
      key: ENV,
      name: 'Environment A',
    };

    it('POSTs the environment body to the project collection', async () => {
      const created = { ...payload, id: 'env-id-1' };
      rest.resolveWith(created);

      const result = await permit.api.environments.create(PROJECT, payload);

      expect(result).toEqual(created);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.data).toEqual(payload);
    });
  });

  describe('update', () => {
    it('PATCHes the environment body to the keyed path', async () => {
      const body: EnvironmentUpdate = { name: 'Renamed' };
      const updated = { key: ENV, name: 'Renamed' };
      rest.resolveWith(updated);

      const result = await permit.api.environments.update(PROJECT, ENV, body);

      expect(result).toEqual(updated);
      expect(rest.last?.method).toBe('PATCH');
      expect(rest.last?.path).toBe(RESOURCE);
      expect(rest.last?.data).toEqual(body);
    });
  });

  describe('copy', () => {
    it('POSTs the copy params to the copy sub-path', async () => {
      const copyParams: EnvironmentCopy = {
        target_env: { existing: 'env-b' },
        conflict_strategy: 'overwrite',
      };
      const target = { key: 'env-b', id: 'env-id-2' };
      rest.resolveWith(target, 201);

      const result = await permit.api.environments.copy(PROJECT, ENV, copyParams);

      expect(result).toEqual(target);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(`${RESOURCE}/copy`);
      expect(rest.last?.data).toEqual(copyParams);
    });
  });

  describe('delete', () => {
    it('DELETEs the keyed path', async () => {
      rest.resolveWith({});

      await permit.api.environments.delete(PROJECT, ENV);

      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(RESOURCE);
    });

    it("refuses a '..' environment key before any request, not deleting the project", async () => {
      const error = await rejectionOf(permit.api.environments.delete(PROJECT, '..'));

      expect(error).toBeInstanceOf(RequiredError);
      expect(error).toMatchObject({
        field: 'envId',
        message:
          "Invalid envId when calling deleteEnvironment: path segment '..' is not a valid " +
          'identifier.',
      });
      expect(rest.requests).toHaveLength(0);
    });
  });

  describe('access-level preflight', () => {
    // copyAsync and getCopyResult are pinned in src/api/environments-async.test.ts.
    const copyParams: EnvironmentCopy = { target_env: { existing: 'env-b' } };
    const methods: [string, (client: Permit) => Promise<unknown>][] = [
      ['list', (client) => client.api.environments.list({ projectKey: PROJECT })],
      ['get', (client) => client.api.environments.get(PROJECT, ENV)],
      ['getByKey', (client) => client.api.environments.getByKey(PROJECT, ENV)],
      ['getById', (client) => client.api.environments.getById(PROJECT, ENV)],
      ['getStats', (client) => client.api.environments.getStats(PROJECT, ENV)],
      ['getApiKey', (client) => client.api.environments.getApiKey(PROJECT, ENV)],
      ['create', (client) => client.api.environments.create(PROJECT, { key: ENV, name: 'A' })],
      ['update', (client) => client.api.environments.update(PROJECT, ENV, { name: 'B' })],
      ['copy', (client) => client.api.environments.copy(PROJECT, ENV, copyParams)],
      ['delete', (client) => client.api.environments.delete(PROJECT, ENV)],
    ];

    it.each([
      ['project', []],
      ['environment', ['create', 'copy']],
    ] as const)('%s-level keys send every request except %j', async (contextLevel, expected) => {
      const weaker = createMockPermit({ contextLevel });
      const rejected: string[] = [];
      for (const [name, call] of methods) {
        weaker.rest.resolveWith({});
        const sent = await call(weaker.permit).then(
          () => true,
          (caught: unknown) => {
            expect(caught, name).toBeInstanceOf(PermitContextError);
            return false;
          },
        );
        if (!sent) rejected.push(name);
        expect(weaker.rest.requests, name).toHaveLength(sent ? 1 : 0);
        // A rejected call leaves its reply queued, which would fail the unused-reply check.
        weaker.rest.reset();
      }
      expect(rejected).toEqual(expected);
    });
  });

  describe('error mapping', () => {
    it('maps a 404 to PermitApiError carrying the upstream response', async () => {
      rest.rejectWith(404, { message: 'not found' });

      const error = await permit.api.environments.get(PROJECT, 'missing').catch((err) => err);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(404);
    });

    it('maps a 409 conflict on create to PermitApiError', async () => {
      rest.rejectWith(409, { message: 'already exists' });

      const error = await permit.api.environments
        .create(PROJECT, { key: ENV, name: 'Environment A' })
        .catch((err) => err);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(409);
    });
  });
});
