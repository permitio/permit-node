import { PermitApiError } from '#src/api/base';
import type {
  RoleAssignmentCreate,
  RoleAssignmentRemove,
  UserCreate,
  UserUpdate,
} from '#src/api/users';
import type { Permit } from '#src/index';
import { RequiredError } from '#src/openapi/base';
import { createMockPermit, MOCK_PDP_ORIGIN, type MockTransport } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

// The mock seeds an environment-level context with these defaults, so every
// users URL is scoped under `/v2/facts/{proj}/{env}/users`.
const PROJ = 'proj';
const ENV = 'env';
const USERS = `/v2/facts/${PROJ}/${ENV}/users`;
const ROLE_ASSIGNMENTS = `/v2/facts/${PROJ}/${ENV}/role_assignments`;
const BULK_USERS = `/v2/facts/${PROJ}/${ENV}/bulk/users`;

describe('UsersApi (unit)', () => {
  let permit: Permit;
  let rest: MockTransport;

  beforeEach(() => {
    ({ permit, rest } = createMockPermit());
  });

  describe('list', () => {
    it('GETs the env-scoped collection with default pagination', async () => {
      const response = { data: [{ key: 'bob', id: 'user-1' }], total_count: 1, page_count: 1 };
      rest.resolveWith(response);

      const result = await permit.api.users.list();

      // users.list always returns the paginated envelope.
      expect(result).toEqual(response);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(USERS);
      // Like the other grouped list methods and
      // resourceInstances/relationshipTuples.listDetailed(), users.list defaults to page 1 of 100
      // rather than the API's own smaller page size; omitted filters are absent.
      expect(rest.last?.params).toEqual({ page: '1', per_page: '100' });
    });

    it('forwards search, role and pagination as wire params', async () => {
      rest.resolveWith({ data: [], total_count: 0, page_count: 0 });

      await permit.api.users.list({ search: 'bob', role: 'admin', page: 2, perPage: 5 });

      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(USERS);
      expect(rest.last?.params).toMatchObject({
        search: 'bob',
        role: 'admin',
        page: '2',
        per_page: '5',
      });
    });

    it.each(['startswith', 'endswith', 'contains'] as const)(
      'preserves %s search and both resource-role flag values',
      async (searchOperator) => {
        for (const includeResourceInstanceRoles of [true, false]) {
          rest.reset();
          const response = {
            data: [
              {
                key: 'bob &/é',
                associated_tenants: [
                  {
                    tenant: 'east',
                    roles: [],
                    status: 'active',
                    resource_instance_roles: includeResourceInstanceRoles
                      ? [{ resource: 'document', resource_instance: 'report', role: 'owner' }]
                      : [],
                  },
                ],
              },
            ],
            total_count: 9,
            page_count: 1,
          };
          rest.resolveWith(response);
          const params = Object.freeze({
            search: 'bob &/é',
            searchOperator,
            role: '',
            includeResourceInstanceRoles,
            page: 2,
            perPage: 5,
          });
          const before = { ...params };

          expect(await permit.api.users.list(params)).toEqual(response);
          expect(params).toEqual(before);
          expect(rest.requests).toHaveLength(1);
          expect(rest.last?.method).toBe('GET');
          expect(rest.last?.path).toBe(USERS);
          expect(rest.last?.params).toEqual({
            search: 'bob &/é',
            search_operator: searchOperator,
            role: '',
            include_resource_instance_roles: String(includeResourceInstanceRoles),
            page: '2',
            per_page: '5',
          });
        }
      },
    );

    it('propagates list filter validation errors through the public error', async () => {
      rest.rejectWith(422, { detail: 'invalid filter' });
      await expect(
        permit.api.users.list({
          searchOperator: 'contains',
          includeResourceInstanceRoles: false,
        }),
      ).rejects.toMatchObject({ name: 'PermitApiError', status: 422 });
      expect(rest.requests).toHaveLength(1);
      expect(rest.last?.params).toEqual({
        search_operator: 'contains',
        include_resource_instance_roles: 'false',
        page: '1',
        per_page: '100',
      });
    });
  });

  describe('get / getByKey / getById', () => {
    const user = { key: 'bob', id: 'user-1' };

    it('GETs a single user with the key in the path', async () => {
      rest.resolveWith(user);

      const result = await permit.api.users.get('bob');

      expect(result).toEqual(user);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${USERS}/bob`);
    });

    it('getByKey is an alias for get', async () => {
      rest.resolveWith(user);

      const result = await permit.api.users.getByKey('bob');

      expect(result).toEqual(user);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${USERS}/bob`);
    });

    it('getById is an alias for get', async () => {
      rest.resolveWith(user);

      const result = await permit.api.users.getById('user-1');

      expect(result).toEqual(user);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(`${USERS}/user-1`);
    });

    it('percent-encodes | and : once in the path of an identity-provider user key', async () => {
      rest.resolveWith({ key: 'auth0|org:bob' });

      await permit.api.users.get('auth0|org:bob');

      expect(rest.last?.path).toBe(`${USERS}/auth0%7Corg%3Abob`);
    });
  });

  describe('create', () => {
    const payload: UserCreate = {
      key: 'bob',
      email: 'bob@example.com',
      first_name: 'Bob',
    };

    it('POSTs the user body to the collection', async () => {
      const created = { ...payload, id: 'user-1' };
      rest.resolveWith(created, 201);

      const result = await permit.api.users.create(payload);

      expect(result).toEqual(created);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(USERS);
      expect(rest.last?.data).toEqual(payload);
    });
  });

  describe('update', () => {
    it('PATCHes the user body to the keyed path', async () => {
      const body: UserUpdate = { first_name: 'Robert' };
      const updated = { key: 'bob', first_name: 'Robert' };
      rest.resolveWith(updated);

      const result = await permit.api.users.update('bob', body);

      expect(result).toEqual(updated);
      expect(rest.last?.method).toBe('PATCH');
      expect(rest.last?.path).toBe(`${USERS}/bob`);
      expect(rest.last?.data).toEqual(body);
    });
  });

  describe('sync', () => {
    const payload: UserCreate = { key: 'bob', email: 'bob@example.com' };
    const synced = { ...payload, id: 'user-1' };

    it('PUTs the user body to the keyed path', async () => {
      rest.resolveWith(synced, 200);

      await permit.api.users.sync(payload);

      expect(rest.last?.method).toBe('PUT');
      expect(rest.last?.path).toBe(`${USERS}/bob`);
      expect(rest.last?.data).toEqual(payload);
    });

    it('reports created=true when the API responds 201', async () => {
      rest.resolveWith(synced, 201);

      const result = await permit.api.users.sync(payload);

      expect(result).toEqual({ user: synced, created: true });
    });

    it('reports created=false when the API responds 200', async () => {
      rest.resolveWith(synced, 200);

      const result = await permit.api.users.sync(payload);

      expect(result).toEqual({ user: synced, created: false });
    });
  });

  describe('delete', () => {
    it('DELETEs the keyed path', async () => {
      rest.resolveWith({});

      await permit.api.users.delete('bob');

      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(`${USERS}/bob`);
    });
  });

  describe('assignRole / unassignRole', () => {
    it('POSTs the assignment to the role_assignments path', async () => {
      const assignment: RoleAssignmentCreate = { user: 'bob', role: 'admin', tenant: 'acme' };
      const assigned = { ...assignment, id: 'ra-1' };
      rest.resolveWith(assigned);

      const result = await permit.api.users.assignRole(assignment);

      expect(result).toEqual(assigned);
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.data).toEqual(assignment);
    });

    it('DELETEs the removal from the role_assignments path', async () => {
      const removal: RoleAssignmentRemove = { user: 'bob', role: 'admin', tenant: 'acme' };
      rest.resolveWith({});

      const result = await permit.api.users.unassignRole(removal);

      expect(result).toBeUndefined();
      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.data).toEqual(removal);
    });
  });

  describe('getAssignedRoles', () => {
    it('GETs role_assignments with default detailed/total-count/pagination flags', async () => {
      const assignments = [{ user: 'bob', role: 'admin', tenant: 'acme', id: 'ra-1' }];
      rest.resolveWith(assignments);

      const result = await permit.api.users.getAssignedRoles({ user: 'bob' });

      expect(result).toEqual(assignments);
      expect(rest.last?.method).toBe('GET');
      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.params).toMatchObject({
        user: 'bob',
        detailed: 'false',
        include_total_count: 'false',
        page: '1',
        per_page: '100',
      });
      expect(rest.last?.params).not.toHaveProperty('tenant');
    });

    it('forwards the tenant filter', async () => {
      rest.resolveWith([]);

      await permit.api.users.getAssignedRoles({ user: 'bob', tenant: 'acme' });

      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.params).toMatchObject({ user: 'bob', tenant: 'acme' });
    });

    it('forwards detailed=true', async () => {
      rest.resolveWith([]);

      await permit.api.users.getAssignedRoles({ user: 'bob', detailed: true });

      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.params).toMatchObject({ user: 'bob', detailed: 'true' });
    });

    it('forwards includeTotalCount and explicit pagination', async () => {
      const page = {
        data: [{ user: 'bob', role: 'admin', tenant: 'acme', id: 'ra-1' }],
        total_count: 1,
        page_count: 1,
      };
      rest.resolveWith(page);

      const result = await permit.api.users.getAssignedRoles({
        user: 'bob',
        includeTotalCount: true,
        page: 3,
        perPage: 20,
      });

      // With includeTotalCount the paginated envelope is returned as is.
      expect(result).toEqual(page);
      expect(rest.last?.path).toBe(ROLE_ASSIGNMENTS);
      expect(rest.last?.params).toMatchObject({
        user: 'bob',
        include_total_count: 'true',
        page: '3',
        per_page: '20',
      });
    });
  });

  describe('bulk operations', () => {
    const users: UserCreate[] = [
      { key: 'bob', email: 'bob@example.com' },
      { key: 'alice', email: 'alice@example.com' },
    ];

    it('POSTs bulkUserCreate with an operations envelope', async () => {
      rest.resolveWith({});

      const result = await permit.api.users.bulkUserCreate(users);

      expect(result).toStrictEqual({});
      expect(rest.last?.method).toBe('POST');
      expect(rest.last?.path).toBe(BULK_USERS);
      expect(rest.last?.data).toEqual({ operations: users });
    });

    it('PUTs bulkUserReplace with an operations envelope', async () => {
      rest.resolveWith({});

      const result = await permit.api.users.bulkUserReplace(users);

      expect(result).toStrictEqual({});
      expect(rest.last?.method).toBe('PUT');
      expect(rest.last?.path).toBe(BULK_USERS);
      expect(rest.last?.data).toEqual({ operations: users });
    });

    it('DELETEs bulkUserDelete with an idents envelope', async () => {
      rest.resolveWith({});

      const result = await permit.api.users.bulkUserDelete(['bob', 'alice']);

      expect(result).toStrictEqual({});
      expect(rest.last?.method).toBe('DELETE');
      expect(rest.last?.path).toBe(BULK_USERS);
      expect(rest.last?.data).toEqual({ idents: ['bob', 'alice'] });
    });
  });

  describe('waitForSync', () => {
    it('returns the same instance and ignores the call when proxyFactsViaPdp is off', () => {
      const synced = permit.api.users.waitForSync(10);

      expect(synced).toBe(permit.api.users);
    });

    it('returns a clone that dispatches to the PDP host when proxyFactsViaPdp is on', async () => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });

      const synced = proxied.permit.api.users.waitForSync(10);
      expect(synced).not.toBe(proxied.permit.api.users);

      proxied.rest.resolveWith({ data: [], total_count: 0, page_count: 0 });
      await synced.list();

      expect(proxied.rest.last?.method).toBe('GET');
      expect(proxied.rest.last?.origin).toBe(MOCK_PDP_ORIGIN);
      expect(proxied.rest.last?.path).toBe(USERS);
    });
  });

  describe('proxyFactsViaPdp', () => {
    it('routes facts requests to the PDP base path, still on the rest transport', async () => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });
      const user = { key: 'bob', id: 'user-1' };
      proxied.rest.resolveWith(user);

      const result = await proxied.permit.api.users.get('bob');

      expect(result).toEqual(user);
      expect(proxied.rest.last?.origin).toBe(MOCK_PDP_ORIGIN);
      expect(proxied.rest.last?.path).toBe(`${USERS}/bob`);
    });

    it("refuses a '.' user key before any PDP request", async () => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });

      const error = await rejectionOf(proxied.permit.api.users.delete('.'));

      expect(error).toBeInstanceOf(RequiredError);
      expect(error).toMatchObject({
        field: 'userId',
        message:
          'Invalid userId when calling deleteUser: ' +
          "a key or ID must not be empty, '.' or '..'.",
      });
      expect(proxied.rest.requests).toHaveLength(0);
    });

    const userCalls: [string, (client: Permit, key: string) => Promise<unknown>][] = [
      ['getUser', (client, key) => client.api.users.get(key)],
      ['updateUser', (client, key) => client.api.users.update(key, {})],
      ['replaceUser', (client, key) => client.api.users.sync({ key })],
      ['deleteUser', (client, key) => client.api.users.delete(key)],
    ];

    const refusedKeys: [string, string[]][] = [
      [
        "contain '?', '#', '%2F', a tab or a line break",
        ['a?b', 'a#b', 'a\tb', 'a\rb', 'a\nb', 'a%2Fb', 'a%2fb', 'bob\n'],
      ],
      [
        "end in its only ';' or start with '.;' or '..;'",
        ['bob;', 'type:bob;', ';', '.;', '..;', '.;x', '..;x'],
      ],
    ];

    it.each(userCalls)('%s refuses these user keys through the PDP', async (name, call) => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });

      for (const [reason, keys] of refusedKeys) {
        for (const key of keys) {
          const error = await rejectionOf(call(proxied.permit, key));

          expect(error).toBeInstanceOf(RequiredError);
          expect(error).toMatchObject({
            field: 'userId',
            message:
              `Invalid userId when calling ${name}: a key sent through the PDP must not ` +
              `${reason}.`,
          });
        }
      }
      expect(proxied.rest.requests).toHaveLength(0);
    });

    it.each(userCalls)('%s sends these user keys through the PDP', async (_name, call) => {
      const proxied = createMockPermit({ proxyFactsViaPdp: true });

      for (const [key, sent] of [
        ['auth0|bob', 'auth0%7Cbob'],
        ['auth0%7Cbob', 'auth0%257Cbob'],
        ['50%', '50%25'],
        [String.raw`a\b`, 'a%5Cb'],
        ['a;b', 'a%3Bb'],
        ['a;b;', 'a%3Bb%3B'],
        [';bob', '%3Bbob'],
        ['...;x', '...%3Bx'],
      ] as const) {
        proxied.rest.resolveWith({});
        await call(proxied.permit, key);
        expect(proxied.rest.last?.path).toBe(`${USERS}/${sent}`);
      }
    });

    it.each(userCalls)('%s sends any user key straight to the API', async (_name, call) => {
      for (const [key, sent] of [
        ['a?b#c%2Fd\te', 'a%3Fb%23c%252Fd%09e'],
        ['bob\n', 'bob%0A'],
        ['bob;', 'bob%3B'],
        ['..;', '..%3B'],
      ] as const) {
        rest.resolveWith({});
        await call(permit, key);
        expect(rest.last?.path).toBe(`${USERS}/${sent}`);
      }
    });
  });

  describe('error mapping', () => {
    it('maps a 404 to PermitApiError carrying the upstream response', async () => {
      rest.rejectWith(404, { message: 'not found' });

      const error = await permit.api.users.get('missing').catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(404);
    });

    it('maps a 409 conflict on create to PermitApiError', async () => {
      rest.rejectWith(409, { message: 'already exists' });

      const error = await permit.api.users
        .create({ key: 'bob', email: 'bob@example.com' })
        .catch((caught) => caught);

      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.response?.status).toBe(409);
    });
  });
});
