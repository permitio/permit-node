import { PermitApiError } from '#src/api/base';
import { PermitContextError } from '#src/api/context';
import type { ProjectCreate, ProjectUpdate } from '#src/api/projects';
import type { Permit } from '#src/index';
import { createMockPermit, type MockTransport } from '#src/tests/helpers/mock-api';

// Projects are an organization-scoped resource: their paths carry no
// `{proj}/{env}` schema segment, just `/v2/projects[/{key}]`. The mock is seeded
// with an organization-level key because create needs one; update and delete
// need at least a project-level key, and the reads accept any key.
const COLLECTION = '/v2/projects';

describe('ProjectsApi (unit)', () => {
  let permit: Permit;
  let rest: MockTransport;

  beforeEach(() => {
    ({ permit, rest } = createMockPermit({ contextLevel: 'organization' }));
  });

  describe('list', () => {
    it('GETs the projects collection with default pagination', async () => {
      const projects = [{ key: 'proj-a', id: 'proj-id-1' }];
      rest.resolveWith(projects);

      const result = await permit.api.projects.list();

      expect(result).toEqual(projects);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({ page: '1', per_page: '100' });
    });

    it('forwards page and perPage as wire params', async () => {
      rest.resolveWith([]);

      await permit.api.projects.list({ page: 3, perPage: 25 });

      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.params).toMatchObject({ page: '3', per_page: '25' });
    });
  });

  describe('get / getByKey / getById', () => {
    const project = { key: 'proj-a', id: 'proj-id-1' };

    it('GETs a single project with the key in the path', async () => {
      rest.resolveWith(project);

      const result = await permit.api.projects.get('proj-a');

      expect(result).toEqual(project);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/proj-a`);
    });

    it('getByKey is an alias for get', async () => {
      rest.resolveWith(project);

      const result = await permit.api.projects.getByKey('proj-a');

      expect(result).toEqual(project);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/proj-a`);
    });

    it('getById is an alias for get', async () => {
      rest.resolveWith(project);

      const result = await permit.api.projects.getById('proj-1');

      expect(result).toEqual(project);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${COLLECTION}/proj-1`);
    });
  });

  describe('create', () => {
    const payload: ProjectCreate = {
      key: 'proj-a',
      name: 'Project A',
    };

    it('POSTs the project body to the collection', async () => {
      const created = { ...payload, id: 'proj-id-1' };
      rest.resolveWith(created);

      const result = await permit.api.projects.create(payload);

      expect(result).toEqual(created);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(COLLECTION);
      expect(rest.last?.data).toEqual(payload);
    });
  });

  describe('update', () => {
    it('PATCHes the project body to the keyed path', async () => {
      const body: ProjectUpdate = { name: 'Renamed' };
      const updated = { key: 'proj-a', name: 'Renamed' };
      rest.resolveWith(updated);

      const result = await permit.api.projects.update('proj-a', body);

      expect(result).toEqual(updated);
      expect(rest.last?.method).toBe('PATCH');
      expect(rest.last?.path).toBe(`${COLLECTION}/proj-a`);
      expect(rest.last?.data).toEqual(body);
    });
  });

  describe('delete', () => {
    it('DELETEs the keyed path', async () => {
      rest.resolveWith({});

      await permit.api.projects.delete('proj-a');

      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(`${COLLECTION}/proj-a`);
    });
  });

  describe('access-level preflight', () => {
    const methods: [string, (client: Permit) => Promise<unknown>][] = [
      ['list', (client) => client.api.projects.list()],
      ['get', (client) => client.api.projects.get('proj-a')],
      ['getByKey', (client) => client.api.projects.getByKey('proj-a')],
      ['getById', (client) => client.api.projects.getById('proj-1')],
      ['create', (client) => client.api.projects.create({ key: 'proj-a', name: 'Project A' })],
      ['update', (client) => client.api.projects.update('proj-a', { name: 'Renamed' })],
      ['delete', (client) => client.api.projects.delete('proj-a')],
    ];

    it.each([
      ['project', ['create']],
      ['environment', ['create', 'update', 'delete']],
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

      const error = await permit.api.projects.get('missing').catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(404);
    });

    it('maps a 409 conflict on create to PermitApiError', async () => {
      rest.rejectWith(409, { message: 'already exists' });

      const error = await permit.api.projects
        .create({ key: 'proj-a', name: 'Project A' })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(409);
    });
  });
});
