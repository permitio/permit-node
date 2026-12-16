import axios, {
  AxiosError,
  type AxiosInstance,
  type CreateAxiosDefaults,
  type InternalAxiosRequestConfig,
} from 'axios';
import pino from 'pino';

import type { IElementsScope } from '#src/api/elements-requests';
import { LoggerFactory } from '#src/logger';
import {
  ApiContext,
  ElementsClient,
  type IPermitElementsApi,
  type IPermitOptions,
  Permit,
  PermitApiError,
  PermitContextError,
} from '#src/index';
import { type ExpectedApiRequest, startApi } from '#src/tests/helpers/api-test-server';
import { expectRenderingsExclude } from '#src/tests/helpers/error-renderings';
import { createMockPermit } from '#src/tests/helpers/mock-api';
import { rejectionOf } from '#src/tests/helpers/rejection';

const API_KEY = 'permit_key_environment-secret';
// The token has characters that a URL spells in another way.
const TOKEN = 'permit_elements_permit_session_eyJ+user/sig=.42';
// Two different values, so a method that swapped them would fail the path and credential checks.
const scope: IElementsScope = Object.freeze({ elementsConfig: 'approvals', elementsToken: TOKEN });

const ELEMENT = '/v2/elements/proj/env/config/approvals';
const REQUESTS = `${ELEMENT}/access_requests`;
const APPROVALS = `${ELEMENT}/operation_approval`;
// The API sends these IDs without hyphens.
const ID = '6a1b2c3d00004000800000000000a001';

const pendingRequest = {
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
const pendingApproval = {
  ...pendingRequest,
  access_request_details: {
    tenant: '6a1b2c3d00004000800000000000a005',
    resource: '6a1b2c3d00004000800000000000a006',
    resource_instance: '6a1b2c3d00004000800000000000a008',
    element_config_id: '6a1b2c3d00004000800000000000a002',
  },
  reason: 'Publish the release notes',
  type: 'operation_approval',
};
const newRequest = {
  access_request_details: { tenant: 'acme', role: 'auditor' },
  reason: 'Joining the audit team',
};
const newApproval = {
  access_request_details: { tenant: 'acme', resource: 'document', resource_instance: 'readme' },
  reason: 'Publish the release notes',
};
const firstPage: [string, string][] = [
  ['page', '1'],
  ['per_page', '100'],
];
const comment = { reviewer_comment: 'Checked' };

interface Operation {
  name: string;
  request: ExpectedApiRequest;
  response: unknown;
  call: (elements: IPermitElementsApi, scope: IElementsScope) => Promise<unknown>;
}

const operations: Operation[] = [
  {
    name: 'accessRequests.list',
    request: { method: 'GET', path: REQUESTS, query: firstPage },
    response: { data: [pendingRequest], total_count: 7, page_count: 1 },
    call: ({ accessRequests }, as) => accessRequests.list(as),
  },
  {
    name: 'accessRequests.get',
    request: { method: 'GET', path: `${REQUESTS}/${ID}` },
    response: pendingRequest,
    call: ({ accessRequests }, as) => accessRequests.get(as, ID),
  },
  {
    name: 'accessRequests.create',
    request: { method: 'POST', path: REQUESTS, body: newRequest },
    response: pendingRequest,
    call: ({ accessRequests }, as) => accessRequests.create(as, newRequest),
  },
  {
    name: 'accessRequests.updateReviewer',
    request: {
      method: 'PATCH',
      path: `${REQUESTS}/${ID}/reviewer`,
      body: { role: 'viewer', ...comment },
    },
    response: { ...pendingRequest, ...comment },
    call: ({ accessRequests }, as) =>
      accessRequests.updateReviewer(as, ID, { role: 'viewer', ...comment }),
  },
  {
    name: 'accessRequests.approve',
    request: { method: 'PUT', path: `${REQUESTS}/${ID}/approve`, body: comment },
    response: { ...pendingRequest, ...comment, status: 'approved' },
    call: ({ accessRequests }, as) => accessRequests.approve(as, ID, comment),
  },
  {
    name: 'accessRequests.deny',
    request: { method: 'PUT', path: `${REQUESTS}/${ID}/deny`, body: comment },
    response: { ...pendingRequest, ...comment, status: 'denied' },
    call: ({ accessRequests }, as) => accessRequests.deny(as, ID, comment),
  },
  {
    name: 'accessRequests.cancel',
    request: { method: 'PUT', path: `${REQUESTS}/${ID}/cancel` },
    response: { ...pendingRequest, status: 'canceled' },
    call: ({ accessRequests }, as) => accessRequests.cancel(as, ID),
  },
  {
    name: 'operationApprovals.list',
    request: { method: 'GET', path: APPROVALS, query: firstPage },
    // total_count can be higher than the number of approvals on the page.
    response: { data: [pendingApproval], total_count: 7 },
    call: ({ operationApprovals }, as) => operationApprovals.list(as),
  },
  {
    name: 'operationApprovals.get',
    request: { method: 'GET', path: `${APPROVALS}/${ID}` },
    response: pendingApproval,
    call: ({ operationApprovals }, as) => operationApprovals.get(as, ID),
  },
  {
    name: 'operationApprovals.create',
    request: { method: 'POST', path: APPROVALS, body: newApproval },
    response: pendingApproval,
    call: ({ operationApprovals }, as) => operationApprovals.create(as, newApproval),
  },
  {
    name: 'operationApprovals.updateReviewer',
    request: { method: 'PATCH', path: `${APPROVALS}/${ID}/reviewer`, body: comment },
    response: { ...pendingApproval, ...comment },
    call: ({ operationApprovals }, as) => operationApprovals.updateReviewer(as, ID, comment),
  },
  {
    name: 'operationApprovals.approve',
    request: { method: 'PUT', path: `${APPROVALS}/${ID}/approve`, body: comment },
    response: { ...pendingApproval, ...comment, status: 'approved' },
    call: ({ operationApprovals }, as) => operationApprovals.approve(as, ID, comment),
  },
  {
    name: 'operationApprovals.deny',
    request: { method: 'PUT', path: `${APPROVALS}/${ID}/deny`, body: comment },
    response: { ...pendingApproval, ...comment, status: 'denied' },
    call: ({ operationApprovals }, as) => operationApprovals.deny(as, ID, comment),
  },
  {
    name: 'operationApprovals.cancel',
    request: { method: 'PUT', path: `${APPROVALS}/${ID}/cancel` },
    response: { ...pendingApproval, status: 'canceled' },
    call: ({ operationApprovals }, as) => operationApprovals.cancel(as, ID),
  },
];

/** An API context whose environment is already known, so no scope lookup is sent. */
function environmentContext(): ApiContext {
  const context = new ApiContext();
  context._saveApiKeyAccessibleScope('org', 'proj', 'env');
  context.setEnvironmentLevelContext('org', 'proj', 'env');
  return context;
}

/** Starts a REST API, and a client that sends its requests there through the caller's instance. */
async function start(caller: AxiosInstance = axios.create(), options: IPermitOptions = {}) {
  const api = await startApi();
  caller.defaults.proxy = false;
  const permit = new Permit({
    token: API_KEY,
    apiUrl: api.url,
    apiContext: environmentContext(),
    axiosInstance: caller,
    log: { level: 'silent' },
    ...options,
  });
  return { api, permit };
}

/** Fails when a header holds the API key, as it is or in Basic credentials. */
function expectNoApiKey(headers: unknown): void {
  const text = JSON.stringify(headers);
  expect(text).not.toContain(API_KEY);
  for (const credentials of [`${API_KEY}:`, `:${API_KEY}`, `sdk:${API_KEY}`]) {
    expect(text).not.toContain(Buffer.from(credentials).toString('base64'));
  }
}

describe.each(operations)('permit.elements.$name', ({ request, response, call }) => {
  it.each([false, true])(
    'sends its request to the REST API as the user (proxyFactsViaPdp %s)',
    async (proxyFactsViaPdp) => {
      const pdp = await startApi();
      const { api, permit } = await start(axios.create(), {
        pdp: pdp.url,
        proxyFactsViaPdp,
        factsSyncTimeout: 5,
      });
      api.enqueue(request, { body: response });

      expect(await call(permit.elements, scope)).toStrictEqual(response);

      expect(pdp.requests).toStrictEqual([]);
      const headers = api.requests[0]?.headers;
      expect(headers?.authorization).toBe(`Bearer ${TOKEN}`);
      expect(headers?.['x-permit-sdk-version']).toMatch(/^node:/u);
      expect(headers?.['x-wait-timeout']).toBeUndefined();
      expectNoApiKey(headers);
    },
  );

  it("keeps the API key out of the request when the caller's instance adds it", async () => {
    const caller = axios.create({
      auth: { username: 'sdk', password: API_KEY },
      headers: { authorization: `Bearer ${API_KEY}`, 'X-API-Key': API_KEY, 'X-Trace': 'kept' },
    });
    const { api, permit } = await start(caller);
    api.enqueue(request, { body: response });

    expect(await call(permit.elements, scope)).toStrictEqual(response);

    const headers = api.requests[0]?.headers;
    expect(headers?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers?.['x-trace']).toBe('kept');
    expectNoApiKey(headers);
  });

  it.each([401, 403, 404, 422])('throws PermitApiError at HTTP %i', async (status) => {
    const { api, permit } = await start();
    api.enqueue(request, { status, body: { message: 'Refused by the API' } });

    const error = await rejectionOf(call(permit.elements, scope));

    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.status).toBe(status);
    expect(error.message).toBe('Refused by the API');
  });

  it('needs an environment context and sends nothing without one', async () => {
    const { permit, rest } = createMockPermit({ contextLevel: 'project' });
    await expect(call(permit.elements, scope)).rejects.toBeInstanceOf(PermitContextError);
    expect(rest.requests).toStrictEqual([]);
  });

  it('refuses a path in elementsConfig and sends nothing', async () => {
    const { permit, rest } = createMockPermit();
    const error = await rejectionOf(call(permit.elements, { ...scope, elementsConfig: 'a/../b' }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain('Invalid elementsConfig:');
    expect(rest.requests).toStrictEqual([]);
  });

  it.each([undefined, ''])('never uses the API key when the token is %j', async (token) => {
    const { api, permit } = await start(axios.create(), { apiContext: new ApiContext() });
    const error = await rejectionOf(
      call(permit.elements, { ...scope, elementsToken: token as string }),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toContain('Invalid elementsToken:');
    expect(api.requests).toStrictEqual([]);
  });
});

describe('the Elements token of a call', () => {
  it.each<unknown>([
    null,
    42,
    ['token'],
    ' ',
    'a b',
    `Bearer ${TOKEN}`,
    `${TOKEN}\n`,
    `${TOKEN}\r\nX-Injected: 1`,
    'tökén',
    API_KEY,
  ])('refuses %j without repeating it, before it looks up the environment', async (token) => {
    const { api, permit } = await start(axios.create(), { apiContext: new ApiContext() });

    const error = await rejectionOf(
      permit.elements.accessRequests.approve({ ...scope, elementsToken: token as string }, ID),
    );

    expect(error).toStrictEqual(
      new TypeError(
        'Invalid elementsToken: expected the element_bearer_token that ' +
          'permit.elements.loginAs() returns, of printable ASCII characters without a space. ' +
          'The API key is not one.',
      ),
    );
    expect(api.requests).toStrictEqual([]);
  });

  it('is the one that loginAs returns, and the API key only finds the environment', async () => {
    const { api, permit } = await start(axios.create(), { apiContext: new ApiContext() });
    api.enqueue(
      {
        method: 'POST',
        path: '/v2/auth/elements_login_as',
        body: { user_id: 'alice', tenant_id: 'acme' },
      },
      { body: { redirect_url: 'https://app.example.com/login', element_bearer_token: TOKEN } },
    );
    api.enqueue(
      { method: 'GET', path: '/v2/api-key/scope' },
      { body: { organization_id: 'org', project_id: 'proj', environment_id: 'env' } },
    );
    api.enqueue({ method: 'POST', path: REQUESTS, body: newRequest }, { body: pendingRequest });

    const login = await permit.elements.loginAs({ userId: 'alice', tenantId: 'acme' });
    assert(login.element_bearer_token, 'Expected a login');
    await permit.elements.accessRequests.create(
      { elementsConfig: 'approvals', elementsToken: login.element_bearer_token },
      newRequest,
    );

    expect(api.requests.map((request) => request.headers.authorization)).toStrictEqual([
      `Bearer ${API_KEY}`,
      `Bearer ${API_KEY}`,
      `Bearer ${TOKEN}`,
    ]);
  });

  it('stays the one of the call when the caller changes the scope object afterwards', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(pendingRequest);
    const changing = { ...scope };
    const approval = permit.elements.accessRequests.approve(changing, ID);
    changing.elementsToken = 'someone-else';
    changing.elementsConfig = 'other';
    await approval;
    expect(rest.last?.path).toBe(`${REQUESTS}/${ID}/approve`);
    expect(rest.last?.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('is not kept for the next call or put on the calls that use the API key', async () => {
    const { api, permit } = await start();
    const other = { ...scope, elementsToken: 'second-login' };
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { body: pendingRequest });
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { body: pendingRequest });
    api.enqueue({ method: 'GET', path: '/v2/facts/proj/env/users/alice' }, { body: {} });

    await permit.elements.accessRequests.get(scope, ID);
    await permit.elements.accessRequests.get(other, ID);
    await permit.api.users.get('alice');

    expect(api.requests.map((request) => request.headers.authorization)).toStrictEqual([
      `Bearer ${TOKEN}`,
      'Bearer second-login',
      `Bearer ${API_KEY}`,
    ]);
  });
});

describe('the API key on a call made with an Elements token', () => {
  it('is removed from every header that an interceptor or a method default sets', async () => {
    const caller = axios.create();
    caller.defaults.headers.get['X-Get-Key'] = API_KEY;
    caller.interceptors.request.use((config) => {
      config.headers.set('X-Added-Key', `key=${API_KEY}`);
      return config;
    });
    const { api, permit } = await start(caller);
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { body: pendingRequest });

    await permit.elements.accessRequests.get(scope, ID);

    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expectNoApiKey(api.requests[0]?.headers);
  });

  it('is removed from the headers that an adapter set by an interceptor gets', async () => {
    const sent: unknown[] = [];
    const caller = axios.create({ headers: { 'X-API-Key': API_KEY } });
    caller.interceptors.request.use((config) => {
      config.adapter = (request) => {
        sent.push(request.headers);
        return axios.getAdapter('http')(request);
      };
      return config;
    });
    const { api, permit } = await start(caller);
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { body: pendingRequest });

    await permit.elements.accessRequests.get(scope, ID);

    expect(sent).toHaveLength(1);
    expectNoApiKey(sent);
  });

  it('is never sent in place of the token that an interceptor overwrites', async () => {
    const caller = axios.create();
    caller.interceptors.request.use((config) => {
      config.headers.set('Authorization', `Bearer ${API_KEY}`);
      return config;
    });
    const { api, permit } = await start(caller);
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { status: 401, body: {} });

    await rejectionOf(permit.elements.accessRequests.get(scope, ID));

    expect(api.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('is removed again when the request is repeated', async () => {
    const caller = axios.create({ headers: { 'X-API-Key': API_KEY } });
    const { api, permit } = await start(caller, { retry: { retryDelay: 1, maxDelay: 1 } });
    const request = { method: 'GET', path: `${REQUESTS}/${ID}` };
    api.enqueue(request, { status: 503, body: {} });
    api.enqueue(request, { body: pendingRequest });

    await permit.elements.accessRequests.get(scope, ID);

    expect(api.requests).toHaveLength(2);
    for (const { headers } of api.requests) {
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      expectNoApiKey(headers);
    }
  });

  it('leaves the headers of a call that uses the API key as the caller set them', async () => {
    const { api, permit } = await start(axios.create({ headers: { 'X-API-Key': API_KEY } }));
    api.enqueue({ method: 'GET', path: '/v2/facts/proj/env/users/alice' }, { body: {} });

    await permit.api.users.get('alice');

    expect(api.requests[0]?.headers['x-api-key']).toBe(API_KEY);
    expect(api.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });
});

/** Makes the instance send a failed request once more by itself, with a transform of its own. */
function resendOnce(caller: AxiosInstance): void {
  let resent = false;
  caller.interceptors.response.use(undefined, (error: AxiosError) => {
    if (resent || !error.config) throw error;
    resent = true;
    error.config.transformRequest = [(data: unknown) => data];
    return caller.request(error.config);
  });
}

/** Approves a request through the caller's instance, and returns the headers of both attempts. */
async function approveTwice(caller: AxiosInstance) {
  resendOnce(caller);
  const { api, permit } = await start(caller);
  const request = { method: 'PUT', path: `${REQUESTS}/${ID}/approve`, body: comment };
  api.enqueue(request, { status: 503, body: {} });
  api.enqueue(request, { body: pendingRequest });
  const answer = await permit.elements.accessRequests.approve(scope, ID, comment);
  expect(answer).toStrictEqual(pendingRequest);
  expect(api.requests).toHaveLength(2);
  return api.requests.map(({ headers }) => headers);
}

describe("a call made with an Elements token that the caller's instance repeats", () => {
  it.each<[string, (caller: AxiosInstance) => void]>([
    [
      'a default header',
      (caller) => {
        caller.defaults.headers.common['X-API-Key'] = API_KEY;
      },
    ],
    [
      'default Basic credentials',
      (caller) => {
        caller.defaults.auth = { username: 'sdk', password: API_KEY };
      },
    ],
    [
      'a header from an interceptor',
      (caller) => {
        caller.interceptors.request.use((config) => {
          config.headers.set('X-Added-Key', `key=${API_KEY}`);
          return config;
        });
      },
    ],
  ])("sends only the user's token each time, with the API key in %s", async (_, configure) => {
    const caller = axios.create({ headers: { 'X-Trace': 'kept' } });
    configure(caller);
    for (const headers of await approveTwice(caller)) {
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(headers['x-trace']).toBe('kept');
      expectNoApiKey(headers);
    }
  });

  it("sends only the user's token each time through an instance without an adapter", async () => {
    const caller = axios.create({ headers: { 'X-API-Key': API_KEY } });
    delete caller.defaults.adapter;
    for (const headers of await approveTwice(caller)) {
      expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      expectNoApiKey(headers);
    }
  });

  it('sends no credential when an interceptor replaces the token with the API key', async () => {
    const caller = axios.create();
    caller.interceptors.request.use((config) => {
      config.headers.set('Authorization', `Bearer ${API_KEY}`);
      return config;
    });
    for (const headers of await approveTwice(caller)) {
      expect(headers.authorization).toBeUndefined();
      expectNoApiKey(headers);
    }
  });

  it.each<[string, (sent: (headers: unknown) => void) => CreateAxiosDefaults]>([
    [
      'a function',
      (sent) => ({
        adapter: (config) => {
          sent(config.headers);
          return axios.getAdapter('http')(config);
        },
      }),
    ],
    [
      'a name',
      (sent) => ({
        adapter: 'fetch',
        env: {
          fetch: (input, init) => {
            const request = new Request(input, init);
            sent(Object.fromEntries(request.headers));
            return fetch(request);
          },
        },
      }),
    ],
  ])("goes through the caller's adapter each time, set as %s", async (_, adapter) => {
    const sent: unknown[] = [];
    const caller = axios.create({
      headers: { 'X-API-Key': API_KEY },
      ...adapter((headers) => sent.push(headers)),
    });
    await approveTwice(caller);
    expect(sent).toHaveLength(2);
    for (const headers of sent) expectNoApiKey(headers);
  });
});

/** A client with a log of every level, whose requests the adapter answers. */
function startLogged(adapter: (config: InternalAxiosRequestConfig) => Promise<never>) {
  const lines: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  const permit = new Permit({
    token: API_KEY,
    apiUrl: 'https://api.example.com',
    apiContext: environmentContext(),
    axiosInstance: axios.create({ adapter }),
    retry: { maxRetries: 1, retryDelay: 1, maxDelay: 1 },
  });
  return { permit, lines };
}

/** Rejects as Axios does for an HTTP error answer. */
function refusal(config: InternalAxiosRequestConfig, status: number, data: unknown): AxiosError {
  const headers = { 'x-echo': TOKEN, 'set-cookie': [TOKEN], 'content-type': TOKEN };
  const response = { status, statusText: TOKEN, headers, config, data };
  return new AxiosError(`Refused ${TOKEN}`, 'ERR_BAD_REQUEST', config, { TOKEN }, response);
}

describe('an Elements token that the answer repeats', () => {
  const echoes = { plain: TOKEN, encoded: encodeURIComponent(TOKEN) };

  const failures: [string, (config: InternalAxiosRequestConfig) => unknown][] = [
    [
      'an error body',
      (config) =>
        refusal(config, 403, {
          id: TOKEN,
          title: `Refused ${TOKEN}`,
          error_code: 'FORBIDDEN_ACCESS',
          message: `No access with ${echoes.plain} or ${echoes.encoded}`,
          support_link: `https://docs.example.com/${echoes.encoded}`,
          additional_info: { token: TOKEN, [TOKEN]: 'a field name' },
        }),
    ],
    [
      'a validation error',
      (config) =>
        refusal(config, 422, {
          detail: [
            { loc: ['header', TOKEN], msg: `bad ${TOKEN}`, type: TOKEN, input: TOKEN, ctx: TOKEN },
          ],
        }),
    ],
    ['a text body', (config) => refusal(config, 503, `<html>${TOKEN}</html>`)],
    [
      'a transport failure',
      (config) => new AxiosError(`reset ${TOKEN}`, 'ECONNRESET', config, { headers: TOKEN }),
    ],
    ['an error of the transport itself', () => new Error(`no route for ${TOKEN}`)],
    ['a thrown string', () => `no route for ${TOKEN}`],
  ];

  describe.each(failures)('in %s', (_, fail) => {
    it.each(operations)('stays out of the error and the logs of $name', async ({ call }) => {
      const { permit, lines } = startLogged(async (config) => {
        throw fail(config);
      });

      const error = await rejectionOf(call(permit.elements, scope));

      assert(error instanceof PermitApiError, 'Expected a REST API error');
      const details = [error.title, error.additionalInfo, error.validationErrors];
      const secrets = [TOKEN, echoes.encoded, API_KEY];
      expectRenderingsExclude(error, secrets);
      expectRenderingsExclude(error.originalError, secrets);
      expectRenderingsExclude(error.cause, secrets);
      const texts = {
        stack: error.stack,
        formatted: JSON.stringify(error.formattedAxiosError),
        details: JSON.stringify(details),
        config: JSON.stringify(error.originalError.config),
        response: JSON.stringify(error.response),
        log: lines.join(''),
      };
      for (const [name, text] of Object.entries(texts)) {
        for (const secret of secrets) expect(text ?? '', name).not.toContain(secret);
      }
      // The checks above mean nothing unless the failure was logged.
      expect(texts.log).toContain('Sending HTTP request');
      expect(texts.log).toContain('Permit REST API request failed');
    });
  });

  it('stays out of the log line of a retry', async () => {
    const { permit, lines } = startLogged(async (config) => {
      throw refusal(config, 503, { message: TOKEN });
    });
    await rejectionOf(permit.elements.accessRequests.get(scope, ID));
    expect(lines.filter((line) => line.includes('retry 1/1'))).toHaveLength(1);
    expect(lines.join('')).not.toContain(TOKEN);
  });

  it('shows the request and the credential only as [REDACTED] on the error', async () => {
    const { permit } = startLogged(async (config) => {
      throw refusal(config, 403, { message: 'No access' });
    });
    const error = await rejectionOf(permit.elements.operationApprovals.approve(scope, ID));
    assert(error instanceof PermitApiError, 'Expected a REST API error');
    expect(error.message).toBe('No access');
    expect(error.originalError.config?.headers.Authorization).toBe('[REDACTED]');
    expect(error.originalError.config?.url).toBe(
      'https://api.example.com/v2/elements/proj/env/config/approvals' +
        `/operation_approval/${ID}/approve`,
    );
  });

  it('stays out of the logs of a call that works', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
    vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
    const { api, permit } = await start();
    const answer = { ...pendingRequest, reason: TOKEN };
    api.enqueue({ method: 'GET', path: `${REQUESTS}/${ID}` }, { body: answer });

    expect(await permit.elements.accessRequests.get(scope, ID)).toStrictEqual(answer);

    expect(lines.join('')).toContain('Received HTTP response');
    expect(lines.join('')).not.toContain(TOKEN);
  });

  it('stays out of the error of a client made without the SDK transport', async () => {
    const lines: string[] = [];
    const axiosInstance = axios.create();
    axiosInstance.interceptors.request.use(() => {
      throw new Error(`no route for ${TOKEN}`);
    });
    const { permit } = createMockPermit();
    const elements = new ElementsClient(
      { ...permit.config, axiosInstance },
      pino({ level: 'trace' }, { write: (line: string) => lines.push(line) }),
    );

    const error = await rejectionOf(elements.accessRequests.get(scope, ID));

    expect(error.message).toBe('no route for [REDACTED]');
    expectRenderingsExclude(error, [TOKEN]);
    expect(lines.join('')).toContain('Permit REST API request failed');
    expect(lines.join('')).not.toContain(TOKEN);
  });
});

describe('the other arguments of a call made with an Elements token', () => {
  it.each<[string, string, (elements: IPermitElementsApi, id: string) => Promise<unknown>]>([
    [
      'accessRequests.get',
      'accessRequestId',
      (elements, id) => elements.accessRequests.get(scope, id),
    ],
    [
      'accessRequests.updateReviewer',
      'accessRequestId',
      (elements, id) => elements.accessRequests.updateReviewer(scope, id, comment),
    ],
    [
      'accessRequests.approve',
      'accessRequestId',
      (elements, id) => elements.accessRequests.approve(scope, id),
    ],
    [
      'accessRequests.deny',
      'accessRequestId',
      (elements, id) => elements.accessRequests.deny(scope, id),
    ],
    [
      'accessRequests.cancel',
      'accessRequestId',
      (elements, id) => elements.accessRequests.cancel(scope, id),
    ],
    [
      'operationApprovals.get',
      'operationApprovalId',
      (elements, id) => elements.operationApprovals.get(scope, id),
    ],
    [
      'operationApprovals.updateReviewer',
      'operationApprovalId',
      (elements, id) => elements.operationApprovals.updateReviewer(scope, id, comment),
    ],
    [
      'operationApprovals.approve',
      'operationApprovalId',
      (elements, id) => elements.operationApprovals.approve(scope, id),
    ],
    [
      'operationApprovals.deny',
      'operationApprovalId',
      (elements, id) => elements.operationApprovals.deny(scope, id),
    ],
    [
      'operationApprovals.cancel',
      'operationApprovalId',
      (elements, id) => elements.operationApprovals.cancel(scope, id),
    ],
  ])('%s refuses an ID that is empty or holds a path', async (_, name, call) => {
    const { permit, rest } = createMockPermit();
    for (const id of ['', '..', `${ID}/approve`, 'a%2Fb']) {
      const error = await rejectionOf(call(permit.elements, id));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toContain(`Invalid ${name}:`);
    }
    expect(rest.requests).toStrictEqual([]);
  });

  it.each(['approve', 'deny'] as const)('%s sends an empty review by default', async (method) => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith(pendingRequest);
    rest.resolveWith(pendingApproval);
    await permit.elements.accessRequests[method](scope, ID);
    await permit.elements.operationApprovals[method](scope, ID);
    expect(rest.requests.map((request) => request.data)).toStrictEqual([{}, {}]);
  });

  it('accessRequests.list sends only the filters given', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith({ data: [], total_count: 0 });
    await permit.elements.accessRequests.list(scope, {
      status: 'pending',
      tenant: 'acme',
      role: 'auditor',
      resource: 'document',
      resourceInstance: 'readme',
      page: 2,
      perPage: 10,
    });
    expect(rest.last?.params).toStrictEqual({
      status: 'pending',
      tenant: 'acme',
      role: 'auditor',
      resource: 'document',
      resource_instance_id: 'readme',
      page: '2',
      per_page: '10',
    });
  });

  it('operationApprovals.list sends only the filters given', async () => {
    const { permit, rest } = createMockPermit();
    rest.resolveWith({ data: [], total_count: 0 });
    await permit.elements.operationApprovals.list(scope, {
      status: 'pending',
      resource: 'document',
      resourceInstance: 'readme',
      page: 2,
      perPage: 10,
    });
    expect(rest.last?.params).toStrictEqual({
      status: 'pending',
      resource: 'document',
      resource_instance: 'readme',
      page: '2',
      per_page: '10',
    });
  });
});
