import axios from 'axios';

import type { IAccessRequestsApi, IAccessRequestScope } from '#src/api/access-requests';
import { ApiContext, Permit, PermitApiError, PermitContextError } from '#src/index';
import { type ExpectedApiRequest, startApi } from '#src/tests/helpers/api-test-server';
import { createMockPermit } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

// Three different values, so a method that swapped two of them would fail the path check.
const scope: IAccessRequestScope = Object.freeze({
  elementsConfig: 'approvals',
  user: 'reviewer-1',
  tenant: 'acme',
});
const ROUTE = '/v2/facts/proj/env/access_requests/approvals/user/reviewer-1/tenant/acme';
// The API sends the IDs in an access request without hyphens.
const ID = '6a1b2c3d00004000800000000000a001';

const pending = {
  access_request_details: {
    tenant: '6a1b2c3d00004000800000000000a005',
    resource: '6a1b2c3d00004000800000000000a006',
    resource_instance: null,
    role: '6a1b2c3d00004000800000000000a007',
    element_config_id: '6a1b2c3d00004000800000000000a002',
  },
  reason: 'Joining the audit team',
  id: ID,
  organization_id: '6a1b2c3d000040008000000000000001',
  project_id: '6a1b2c3d000040008000000000000002',
  environment_id: '6a1b2c3d000040008000000000000003',
  created_at: '2026-01-01T00:00:00+00:00',
  updated_at: '2026-01-01T00:00:00+00:00',
  requesting_user_id: '6a1b2c3d00004000800000000000a003',
  reviewed_at: null,
  type: 'access_request',
  reviewer_comment: null,
  status: 'pending',
  reviewer_user_id: null,
  future_field: 'kept',
};
const page = {
  data: [{ ...pending, requesting_user_email: 'alice@example.com' }],
  total_count: 7,
  page_count: 1,
};
const newRequest = {
  access_request_details: { tenant: 'acme', role: 'auditor' },
  reason: 'Joining the audit team',
};
const firstPage: [string, string][] = [
  ['page', '1'],
  ['per_page', '100'],
];

interface Operation {
  name: string;
  request: ExpectedApiRequest;
  response: unknown;
  call: (api: IAccessRequestsApi, scope: IAccessRequestScope) => Promise<unknown>;
}

const operations: Operation[] = [
  {
    name: 'list',
    request: { method: 'GET', path: ROUTE, query: firstPage },
    response: page,
    call: (api, as) => api.list(as),
  },
  {
    name: 'get',
    request: { method: 'GET', path: `${ROUTE}/${ID}` },
    response: pending,
    call: (api, as) => api.get(as, ID),
  },
  {
    name: 'create',
    request: { method: 'POST', path: ROUTE, body: newRequest },
    response: pending,
    call: (api, as) => api.create(as, newRequest),
  },
  {
    name: 'approve',
    request: {
      method: 'PUT',
      path: `${ROUTE}/${ID}/approve`,
      body: { reviewer_comment: 'Welcome' },
    },
    response: { ...pending, status: 'approved', reviewer_comment: 'Welcome' },
    call: (api, as) => api.approve(as, ID, { reviewer_comment: 'Welcome' }),
  },
  {
    name: 'deny',
    request: {
      method: 'PUT',
      path: `${ROUTE}/${ID}/deny`,
      body: { reviewer_comment: 'Ask your manager' },
    },
    response: { ...pending, status: 'denied', reviewer_comment: 'Ask your manager' },
    call: (api, as) => api.deny(as, ID, { reviewer_comment: 'Ask your manager' }),
  },
  {
    name: 'cancel',
    request: { method: 'PUT', path: `${ROUTE}/${ID}/cancel` },
    response: { ...pending, status: 'canceled' },
    call: (api, as) => api.cancel(as, ID),
  },
];

/** Starts a REST API and a PDP, and a client whose environment scope is already known. */
async function start(proxyFactsViaPdp = false) {
  const api = await startApi();
  const pdp = await startApi();
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  const permit = new Permit({
    token: 'test-token',
    apiUrl: api.url,
    pdp: pdp.url,
    apiContext,
    proxyFactsViaPdp,
    factsSyncTimeout: 5,
    axiosInstance: axios.create({ proxy: false }),
    log: { level: 'silent' },
  });
  return { api, pdp, accessRequests: permit.api.accessRequests };
}

describe.each(operations)('accessRequests.$name', ({ request, response, call }) => {
  it.each([false, true])(
    'sends its request to the REST API and returns the answer (proxyFactsViaPdp %s)',
    async (proxyFactsViaPdp) => {
      const { api, pdp, accessRequests } = await start(proxyFactsViaPdp);
      api.enqueue(request, { body: response });

      expect(await call(accessRequests, scope)).toStrictEqual(response);

      expect(pdp.requests).toStrictEqual([]);
      const headers = api.requests[0]?.headers;
      expect(headers?.authorization).toBe('Bearer test-token');
      expect(headers?.['x-wait-timeout']).toBeUndefined();
    },
  );

  it.each([401, 403, 404, 422])('throws PermitApiError at HTTP %i', async (status) => {
    const { api, accessRequests } = await start();
    api.enqueue(request, { status, body: { message: 'Refused by the API' } });

    const error = await rejectionOf(call(accessRequests, scope));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.status).toBe(status);
    expect(error.message).toBe('Refused by the API');
  });

  it('needs an environment context and sends nothing without one', async () => {
    const { permit, rest } = createMockPermit({ contextLevel: 'project' });
    await expect(call(permit.api.accessRequests, scope)).rejects.toBeInstanceOf(PermitContextError);
    expect(rest.requests).toStrictEqual([]);
  });

  const strict =
    'a key or ID of only letters, digits and the characters |@+-._, other than . and ..';
  it.each([
    ['elementsConfig', strict],
    ['user', 'a key or ID without a /, other than . and ..'],
    ['tenant', strict],
  ] as const)('refuses a path in %s and sends nothing', async (field, expected) => {
    const { permit, rest } = createMockPermit();
    const error = await rejectionOf(
      call(permit.api.accessRequests, { ...scope, [field]: 'a/../b' }),
    );
    expect(error).toStrictEqual(new TypeError(`Invalid ${field}: expected ${expected}`));
    expect(rest.requests).toStrictEqual([]);
  });

  it('sends a user key that has other characters than a tenant key', async () => {
    const { permit, rest } = createMockPermit();
    for (const [user, sent] of [
      ['org:alice', 'org%3Aalice'],
      ['Ada Lovelace', 'Ada%20Lovelace'],
      ['josé', 'jos%C3%A9'],
      [String.raw`a?b#c%2Fd\e`, 'a%3Fb%23c%252Fd%5Ce'],
      ['alice\n', 'alice%0A'],
    ] as const) {
      rest.resolveWith(response);
      await call(permit.api.accessRequests, { ...scope, user });
      expect(rest.last?.path).toBe(request.path.replace('reviewer-1', () => sent));
    }
  });
});

describe('the arguments of an access request call', () => {
  const notAUserKey: unknown[] = ['a/b', 'a/', '.', '..', '', '\n', '..\n', undefined, null, 42];
  const notAKey = [
    ...notAUserKey,
    'acme#',
    'acme?x=',
    'a%2Fb',
    String.raw`a\b`,
    'a b',
    'org:acme',
    'acme\n',
  ];

  it.each(notAUserKey)(
    'refuses %j as a user before it looks up the API key scope',
    async (user) => {
      const api = await startApi();
      const permit = new Permit({ token: 'test-token', apiUrl: api.url, log: { level: 'silent' } });

      const error = await rejectionOf(
        permit.api.accessRequests.approve({ ...scope, user: user as string }, ID),
      );

      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toContain('Invalid user:');
      expect(api.requests).toStrictEqual([]);
    },
  );

  it.each(notAKey)('refuses %j as an element or a tenant', async (value) => {
    const { permit, rest } = createMockPermit();
    for (const field of ['elementsConfig', 'tenant'] as const) {
      const error = await rejectionOf(
        permit.api.accessRequests.list({ ...scope, [field]: value as string }),
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toContain(`Invalid ${field}:`);
    }
    expect(rest.requests).toStrictEqual([]);
  });

  it.each<[string, (api: IAccessRequestsApi, id: string) => Promise<unknown>]>([
    ['get', (api, id) => api.get(scope, id)],
    ['approve', (api, id) => api.approve(scope, id)],
    ['deny', (api, id) => api.deny(scope, id)],
    ['cancel', (api, id) => api.cancel(scope, id)],
  ])('%s refuses an ID that is empty or holds a path', async (_, call) => {
    const { permit, rest } = createMockPermit();
    for (const id of ['', '..', `${ID}/approve`]) {
      const error = await rejectionOf(call(permit.api.accessRequests, id));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toContain('Invalid accessRequestId:');
    }
    expect(rest.requests).toStrictEqual([]);
  });

  it('accepts every character that a tenant key may hold', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(pending);
    await permit.api.accessRequests.get(
      { elementsConfig: 'approvals_2', user: 'alice', tenant: 'auth0|acme-eu_1+a@b.c' },
      '6a1b2c3d-0000-4000-8000-00000000a001',
    );
    expect(decodeURIComponent(rest.last?.path ?? '')).toBe(
      '/v2/facts/proj/env/access_requests/approvals_2/user/alice' +
        '/tenant/auth0|acme-eu_1+a@b.c/6a1b2c3d-0000-4000-8000-00000000a001',
    );
  });

  it('keeps the user of the call when the caller changes the scope object afterwards', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(pending);
    const changing = { ...scope };
    const approval = permit.api.accessRequests.approve(changing, ID);
    changing.user = 'someone-else';
    await approval;
    expect(rest.last?.path).toBe(`${ROUTE}/${ID}/approve`);
  });

  it.each(['approve', 'deny'] as const)('%s sends an empty review by default', async (method) => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(pending);
    await permit.api.accessRequests[method](scope, ID);
    expect(rest.last?.data).toStrictEqual({});
  });

  it('list sends only the filters given', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(page);
    await permit.api.accessRequests.list(scope, {
      status: 'pending',
      role: 'auditor',
      resource: 'document',
      resourceInstance: 'readme',
      page: 2,
      perPage: 10,
    });
    expect(rest.last?.params).toStrictEqual({
      status: 'pending',
      role: 'auditor',
      resource: 'document',
      resource_instance_id: 'readme',
      page: '2',
      per_page: '10',
    });
  });
});
