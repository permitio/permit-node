import axios, { AxiosError } from 'axios';
import pino from 'pino';

import type { IPermitApi } from '#src/api/api-client';
import { ApiContextLevel } from '#src/api/context';
import type { IListMembers } from '#src/api/members';
import type { IListOrganizations, OrganizationCreate } from '#src/api/organizations';
import { type IPermitOptions, Permit, PermitApiError } from '#src/index';
import { LoggerFactory } from '#src/logger';
import { type ExpectedApiRequest, startApi } from '#src/tests/helpers/api-test-server';
import { closedPort } from '#src/tests/helpers/closed-port';
import { expectRenderingsExclude } from '#src/tests/helpers/error-renderings';
import { rejectionOf } from '#src/tests/helpers/rejection';

const TOKEN = 'signed-in-member-access-token';
const SECRET = 'NEW_ORGANIZATION_API_KEY_SECRET';
// The API sends the IDs in its answers without hyphens.
const ORGANIZATION_ID = '6a1b2c3d00004000800000000000b001';
const PROJECT_ID = '6a1b2c3d-0000-4000-8000-00000000b002';
const ENVIRONMENT_ID = '6a1b2c3d-0000-4000-8000-00000000b003';

const newOrganization: OrganizationCreate = Object.freeze({ key: 'acme', name: 'Acme' });
const organization = {
  ...newOrganization,
  id: ORGANIZATION_ID,
  is_enterprise: false,
  usage_limits: { mau: 5000, tenants: 50, billing_tier: 'trial' },
  created_at: '2026-01-01T00:00:00+00:00',
  updated_at: '2026-01-01T00:00:00+00:00',
  settings: null,
  future_field: 'kept',
};
const created = {
  ...organization,
  api_key_id: '6a1b2c3d00004000800000000000b004',
  api_key_secret: SECRET,
};
const member = {
  id: '6a1b2c3d00004000800000000000b005',
  email: 'ada@example.com',
  email_verified: true,
  name: 'Ada Lovelace',
  is_superuser: false,
  is_onboarding: false,
  onboarding_step: 'done',
  created_at: '2026-01-01T00:00:00+00:00',
  identities: [],
  invite: null,
  settings: {},
  grants: [
    {
      organization_id: ORGANIZATION_ID,
      project_id: null,
      environment_id: null,
      object_type: 'org',
      access_level: 'admin',
      organization_key: null,
      future_field: 'kept',
    },
  ],
};
const firstPage: [string, string][] = [
  ['page', '1'],
  ['per_page', '100'],
];

interface Operation {
  name: string;
  request: ExpectedApiRequest;
  response: unknown;
  call: (api: IPermitApi) => Promise<unknown>;
}

const create: Operation = {
  name: 'organizations.create',
  request: { method: 'POST', path: '/v2/orgs', body: newOrganization },
  response: created,
  call: (api) => api.organizations.create(newOrganization),
};
const operations: Operation[] = [
  {
    name: 'organizations.list',
    request: { method: 'GET', path: '/v2/orgs', query: firstPage },
    response: [organization],
    call: (api) => api.organizations.list(),
  },
  {
    name: 'organizations.get',
    request: { method: 'GET', path: '/v2/orgs/acme' },
    response: organization,
    call: (api) => api.organizations.get('acme'),
  },
  create,
  {
    name: 'members.list',
    request: { method: 'GET', path: '/v2/members', query: firstPage },
    response: [member],
    call: (api) => api.members.list(),
  },
  {
    name: 'members.getAuthenticated',
    request: { method: 'GET', path: '/v2/members/me' },
    response: member,
    call: (api) => api.members.getAuthenticated(),
  },
];

/**
 * Starts a REST API and a PDP, and a client that has not looked up the scope of its token. Each
 * server fails the test at a request without a queued reply, so a scope lookup fails it too.
 */
async function start(options: IPermitOptions = {}) {
  const api = await startApi();
  const pdp = await startApi();
  const permit = new Permit({
    token: TOKEN,
    apiUrl: api.url,
    pdp: pdp.url,
    factsSyncTimeout: 5,
    axiosInstance: axios.create({ proxy: false }),
    retry: { maxRetries: 2, retryDelay: 0, maxDelay: 0, retryMethods: ['POST'] },
    log: { level: 'silent' },
    ...options,
  });
  return { api, pdp, permit };
}

/** Captures every line that the SDK logs. */
function logLines(): string[] {
  const lines: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return lines;
}

describe.each(operations)('$name', ({ request, response, call }) => {
  it('sends one request to the REST API, not the PDP, and returns the answer', async () => {
    const { api, pdp, permit } = await start({ proxyFactsViaPdp: true });
    api.enqueue(request, { body: response });

    expect(await call(permit.api)).toStrictEqual(response);

    expect(api.requests).toHaveLength(1);
    expect(pdp.requests).toStrictEqual([]);
    expect(permit.config.apiContext.contextLevel).toBe(ApiContextLevel.WAIT_FOR_INIT);
    const headers = api.requests[0]?.headers;
    expect(headers?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers?.accept).toBe('application/json');
    expect(headers?.['content-type']).toBe(request.body ? 'application/json' : undefined);
    expect(headers?.['x-wait-timeout']).toBeUndefined();
  });

  // start() asks for retries of POST, so the 503 shows that the SDK never repeats a create().
  it('throws PermitApiError at each refusal, after one request', async () => {
    const { api, permit } = await start();
    const statuses = [401, 403, 404, 409, 422, 503];
    const message = 'Refused by the API';
    for (const status of statuses) {
      api.enqueue(request, { status, body: { message } });
      await expect(call(permit.api), `HTTP ${status}`).rejects.toMatchObject({
        name: 'PermitApiError',
        status,
        message,
      });
    }
    const keys = api.requests.map(({ headers }) => headers.authorization);
    expect(keys).toStrictEqual(statuses.map(() => `Bearer ${TOKEN}`));
  });

  it('throws PermitApiError without a status when nothing answers', async () => {
    const permit = new Permit({
      token: TOKEN,
      apiUrl: await closedPort(),
      axiosInstance: axios.create({ proxy: false }),
      retry: false,
      log: { level: 'silent' },
    });

    const error = await rejectionOf(call(permit.api));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.status).toBeUndefined();
    expect(error.code).toBe('ECONNREFUSED');
  });

  it('throws PermitApiError without the body at an answer that is not JSON', async () => {
    const { api, permit } = await start();
    api.enqueue(request, { text: '<html>gateway sign-in page</html>' });

    const error = await rejectionOf(call(permit.api));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.status).toBe(200);
    expect(error.message).toContain('The answer with HTTP status 200 is not valid JSON.');
    expectRenderingsExclude(error, ['gateway sign-in page', TOKEN]);
  });
});

describe('the lists', () => {
  it('organizations.list sends its search and page as they were when it was called', async () => {
    const { api, permit } = await start();
    api.enqueue(
      {
        method: 'GET',
        path: '/v2/orgs',
        query: [
          ['search', ' Acme & co'],
          ['page', '2'],
          ['per_page', '3'],
        ],
      },
      { body: [] },
    );
    const params = { search: ' Acme & co', page: 2, perPage: 3 };
    const listing = permit.api.organizations.list(params);
    Object.assign(params, { search: 'changed', page: 9, perPage: 9 });
    expect(await listing).toStrictEqual([]);
  });

  it('members.list sends its filters and page as they were when it was called', async () => {
    const { api, permit } = await start();
    api.enqueue(
      {
        method: 'GET',
        path: '/v2/members',
        query: [
          ['project_id', PROJECT_ID],
          ['env_id', ENVIRONMENT_ID],
          ['page', '2'],
          ['per_page', '3'],
        ],
      },
      { body: [] },
    );
    const params = { projId: PROJECT_ID, envId: ENVIRONMENT_ID, page: 2, perPage: 3 };
    const listing = permit.api.members.list(params);
    Object.assign(params, { projId: 'changed', envId: 'changed', page: 9, perPage: 9 });
    expect(await listing).toStrictEqual([]);
  });

  it('members.list sends each filter without the other', async () => {
    const { api, permit } = await start();
    for (const [params, sent] of [
      [{ projId: PROJECT_ID }, ['project_id', PROJECT_ID]],
      [{ envId: ENVIRONMENT_ID }, ['env_id', ENVIRONMENT_ID]],
    ] as const) {
      api.enqueue(
        { method: 'GET', path: '/v2/members', query: [[...sent], ...firstPage] },
        { body: [member] },
      );
      expect(await permit.api.members.list(params)).toStrictEqual([member]);
    }
  });

  it('send an empty filter and a zero, but not an undefined filter', async () => {
    const { api, permit } = await start();
    const { organizations, members } = permit.api;
    const unset = { search: undefined, projId: undefined, envId: undefined };

    api.enqueue({ method: 'GET', path: '/v2/orgs', query: firstPage }, { body: [] });
    await organizations.list(unset as unknown as IListOrganizations);
    api.enqueue({ method: 'GET', path: '/v2/members', query: firstPage }, { body: [] });
    await members.list(unset as unknown as IListMembers);
    api.enqueue(
      { method: 'GET', path: '/v2/orgs', query: [['search', ''], ...firstPage] },
      { body: [] },
    );
    await organizations.list({ search: '' });
    const zeroPage: [string, string][] = [
      ['page', '0'],
      ['per_page', '0'],
    ];
    api.enqueue({ method: 'GET', path: '/v2/orgs', query: zeroPage }, { body: [] });
    await organizations.list({ page: 0, perPage: 0 });
    api.enqueue(
      {
        method: 'GET',
        path: '/v2/members',
        query: [['project_id', ''], ['env_id', ''], ...zeroPage],
      },
      { body: [] },
    );
    await members.list({ projId: '', envId: '', page: 0, perPage: 0 });

    expect(api.requests).toHaveLength(5);
  });
});

describe('organizations.get', () => {
  it.each([
    ['an ID', '6a1b2c3d-0000-4000-8000-00000000b001', '6a1b2c3d-0000-4000-8000-00000000b001'],
    ['a key with characters that a URL encodes', ' Acme labs+é', '%20Acme%20labs%2B%C3%A9'],
  ])('puts %s in the path', async (_name, key, sent) => {
    const { api, permit } = await start();
    api.enqueue({ method: 'GET', path: `/v2/orgs/${sent}` }, { body: organization });
    expect(await permit.api.organizations.get(key)).toStrictEqual(organization);
  });

  it('refuses a missing key and one that a path cannot hold, and sends nothing', async () => {
    const { api, permit } = await start();
    const unsafe = ['/', '?', '#', '%2F', '\\', '\t'].map((character) => `acme${character}x`);
    for (const key of ['', '.', '..', ...unsafe, undefined, null]) {
      const call = permit.api.organizations.get(key as string);
      await expect(call, `key ${JSON.stringify(key)}`).rejects.toMatchObject({
        name: 'RequiredError',
        field: 'orgId',
      });
    }
    expect(api.requests).toStrictEqual([]);
  });
});

describe('organizations.create', () => {
  it('sends the data as it was when it was called', async () => {
    const { api, permit } = await start();
    const data = { key: 'acme', name: 'Acme', settings: { theme: { dark: true } } };
    api.enqueue(
      { method: 'POST', path: '/v2/orgs', body: structuredClone(data) },
      { body: created },
    );
    const creation = permit.api.organizations.create(data);
    data.name = 'changed';
    data.settings.theme.dark = false;
    expect(await creation).toStrictEqual(created);
  });

  it('sends the JSON form of a setting with a toJSON method, and a Set as a list', async () => {
    const { api, permit } = await start();
    class DatabaseId {
      readonly bytes = [101, 161];
      toJSON() {
        return '65a1';
      }
    }
    const settings = { owner: new DatabaseId(), regions: new Set(['eu', 'us']) };
    const sent = { ...newOrganization, settings: { owner: '65a1', regions: ['eu', 'us'] } };
    api.enqueue({ method: 'POST', path: '/v2/orgs', body: sent }, { body: created });
    expect(await permit.api.organizations.create({ ...newOrganization, settings })).toStrictEqual(
      created,
    );
  });

  it('returns the null secret that the API gives a signed-in member', async () => {
    const { api, permit } = await start();
    const withoutKey = { ...organization, api_key_id: null, api_key_secret: null };
    api.enqueue(create.request, { body: withoutKey });
    expect(await permit.api.organizations.create(newOrganization)).toStrictEqual(withoutKey);
  });

  it('refuses missing data and sends nothing', async () => {
    const { api, permit } = await start();
    for (const data of [undefined, null]) {
      const call = permit.api.organizations.create(data as unknown as OrganizationCreate);
      await expect(call, String(data)).rejects.toMatchObject({
        name: 'RequiredError',
        field: 'organizationCreate',
      });
    }
    expect(api.requests).toStrictEqual([]);
  });

  it.each(['cycle', 'bigint'] as const)(
    'refuses data with a %s and sends nothing',
    async (kind) => {
      const { api, permit } = await start();
      const settings: Record<string, unknown> = {};
      settings['value'] = { cycle: settings, bigint: 1n }[kind];
      const error = await rejectionOf(
        permit.api.organizations.create({ ...newOrganization, settings }),
      );
      expect(error).toBeInstanceOf(PermitApiError);
      expect(api.requests).toStrictEqual([]);
    },
  );
});

describe('the API key secret of a new organization', () => {
  it('is returned, but not logged', async () => {
    const lines = logLines();
    const { api, permit } = await start();
    api.enqueue(create.request, { body: created });

    const result = await permit.api.organizations.create(newOrganization);

    expect(result.api_key_secret).toBe(SECRET);
    expect(lines.join('')).toContain('Received HTTP response: POST');
    expect(lines.join('')).not.toContain(SECRET);
  });

  it.each([
    ['an answer that was cut off', { text: JSON.stringify(created).slice(0, -1) }],
    [
      'a refusal that repeats it',
      {
        status: 409,
        body: {
          ...created,
          message: `Cannot use ${SECRET}`,
          title: `Refused ${SECRET}`,
          error_code: SECRET,
          additional_info: { key: SECRET },
        },
      },
    ],
  ])('is not in the error or the log of %s', async (_name, reply) => {
    const lines = logLines();
    const { api, permit } = await start();
    api.enqueue(create.request, reply);

    const error = await rejectionOf(permit.api.organizations.create(newOrganization));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expectRenderingsExclude(error, [SECRET, TOKEN]);
    const { cause, formattedAxiosError, response, title, additionalInfo } = error;
    expect(
      JSON.stringify([cause, formattedAxiosError, response?.data, title, additionalInfo]),
    ).not.toContain(SECRET);
    expect(lines.join('')).toContain('Permit REST API request failed');
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('is not in the error or the log when an interceptor rejects the answer', async () => {
    const lines = logLines();
    const caller = axios.create({ proxy: false });
    caller.interceptors.response.use((response) => {
      const message = `Unexpected key ${response.data.api_key_secret}`;
      throw new AxiosError(message, 'ERR_POLICY', response.config, response.request, response);
    });
    const { api, permit } = await start({ axiosInstance: caller });
    api.enqueue(create.request, { body: created });

    const error = await rejectionOf(permit.api.organizations.create(newOrganization));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error).toMatchObject({ status: 200, code: 'ERR_POLICY' });
    expectRenderingsExclude(error, [SECRET, TOKEN]);
    expect(lines.join('')).not.toContain(SECRET);
  });
});
