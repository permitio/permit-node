import { createServer } from 'node:http';

import axios, { type AxiosInstance, type CreateAxiosDefaults } from 'axios';
import pino from 'pino';

import {
  ApiContext,
  type IPermitOptions,
  Permit,
  PermitApiError,
  PermitContextError,
} from '#src/index';
import { LoggerFactory } from '#src/logger';
import { expectRenderingsExclude } from '#src/tests/helpers/error-renderings';
import { rejectionOf } from '#src/tests/helpers/rejection';

const HTML = '<html>gateway sign-in page</html>';
const PERSON = 'private-person@example.com';
const CUT_OFF = `{"data": [{"key": "alice", "email": "${PERSON}"`;
const NOT_JSON =
  'The answer with HTTP status 200 is not valid JSON. Check the apiUrl and pdp addresses, ' +
  'and that no proxy replaces or cuts off the answer.';
const ASSIGNMENT = { user: 'alice', role: 'viewer', tenant: 'east' };

interface Answer {
  body?: string;
  status?: number;
  contentType?: string;
}

/** Starts a server that gives the same answer to every request, and lists the requests. */
async function answering({ body = '', status = 200, contentType = 'application/json' }: Answer) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(status, { 'Content-Type': contentType }).end(body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function environmentContext(): ApiContext {
  const context = new ApiContext();
  context._saveApiKeyAccessibleScope('org', 'proj', 'env');
  context.setEnvironmentLevelContext('org', 'proj', 'env');
  return context;
}

function client(apiUrl: string, options: IPermitOptions = {}): Permit {
  return new Permit({
    token: 'invalid-json-test-token',
    apiUrl,
    apiContext: environmentContext(),
    retry: false,
    log: { level: 'silent' },
    ...options,
  });
}

/** A client whose supplied Axios instance has the given defaults. */
async function callerClient(answer: Answer, defaults: CreateAxiosDefaults) {
  const { url } = await answering(answer);
  const caller: AxiosInstance = axios.create({ proxy: false, ...defaults });
  return { permit: client(url, { axiosInstance: caller }), caller, url };
}

type Call = [name: string, run: (permit: Permit) => Promise<unknown>];

const RETURNING_CALLS: Call[] = [
  ['an object from GET', (permit) => permit.api.users.get('alice')],
  ['a page from GET', (permit) => permit.api.users.list()],
  ['an array from GET', (permit) => permit.api.roles.list()],
  ['rows taken out of a page', (permit) => permit.api.tenants.list()],
  ['POST', (permit) => permit.api.users.create({ key: 'alice' })],
  ['PUT', (permit) => permit.api.users.sync({ key: 'alice' })],
  ['PATCH', (permit) => permit.api.users.update('alice', { first_name: 'Alice' })],
  ['a bulk POST', (permit) => permit.api.roleAssignments.bulkAssign([ASSIGNMENT])],
  ['an Elements login', (permit) => permit.elements.loginAs({ userId: 'alice', tenantId: 'east' })],
];
const DELETE_CALLS: Call[] = [
  ['a DELETE that returns nothing', (permit) => permit.api.users.delete('alice')],
  ['a DELETE that returns a report', (permit) => permit.api.users.bulkUserDelete(['alice'])],
];

describe('a 2xx answer that is not JSON', () => {
  describe.each([
    ['an HTML page', { body: HTML, contentType: 'text/html' }],
    ['an HTML page labelled JSON', { body: HTML }],
    ['cut-off JSON', { body: CUT_OFF }],
  ])('%s', (_kind, answer) => {
    it.each([...RETURNING_CALLS, ...DELETE_CALLS])('rejects %s', async (_name, run) => {
      const { url, requests } = await answering(answer);
      const error = await rejectionOf(run(client(url)));

      expect(error).toBeInstanceOf(PermitApiError);
      assert(error instanceof PermitApiError);
      expect(error).toMatchObject({
        name: 'PermitApiError',
        message: NOT_JSON,
        status: 200,
        code: 'ERR_BAD_RESPONSE',
        originalError: { message: NOT_JSON },
        cause: { message: NOT_JSON, status: 200 },
      });
      expect(error.response?.status).toBe(200);
      expect(error.response?.data).toBeUndefined();
      expectRenderingsExclude(error, [PERSON, 'gateway sign-in page']);
      expect(requests).toHaveLength(1);
    });
  });

  it.each(RETURNING_CALLS)('rejects an empty answer to %s', async (_name, run) => {
    for (const status of [200, 204]) {
      const { url } = await answering({ status });
      await expect(run(client(url))).rejects.toMatchObject({
        name: 'PermitApiError',
        status,
        message: expect.stringContaining(`HTTP status ${status} is not valid JSON`),
      });
    }
  });

  it('accepts an empty answer to a method that returns nothing', async () => {
    for (const answer of [{ status: 204 }, { status: 200 }, { status: 200, body: '\n' }]) {
      const { url, requests } = await answering(answer);
      expect(await client(url).api.users.delete('alice')).toBeUndefined();
      expect(requests).toHaveLength(1);
    }
  });

  it('reads JSON whatever its content type says', async () => {
    const { url } = await answering({ body: '{"key":"alice"}', contentType: 'text/plain' });
    expect(await client(url).api.users.get('alice')).toEqual({ key: 'alice' });
  });

  it('rejects the answer of a PDP that facts are sent through', async () => {
    const { url, requests } = await answering({ body: HTML });
    const permit = client('http://127.0.0.1:9', { pdp: url, proxyFactsViaPdp: true });
    const error = await rejectionOf(permit.api.users.create({ key: 'alice' }));
    expect(error).toMatchObject({ name: 'PermitApiError', status: 200, message: NOT_JSON });
    expect(requests).toEqual(['POST /v2/facts/proj/env/users']);
  });

  it('rejects the API key scope lookup as a context error', async () => {
    const { url } = await answering({ body: HTML });
    const permit = client(url, { apiContext: new ApiContext() });
    const error = await rejectionOf(permit.api.users.get('alice'));
    expect(error).toBeInstanceOf(PermitContextError);
    expect(error).toMatchObject({
      status: 200,
      message: expect.stringContaining('is not valid JSON'),
    });
    expectRenderingsExclude(error, ['gateway sign-in page']);
  });

  it('is not retried, even by a retry condition that accepts everything', async () => {
    const { url, requests } = await answering({ body: HTML });
    const retryCondition = vi.fn(() => true);
    const retry = { maxRetries: 2, retryDelay: 0, retryCondition };
    const error = await rejectionOf(client(url, { retry }).api.users.get('alice'));
    expect(error.message).toBe(NOT_JSON);
    expect(requests).toHaveLength(1);
    expect(retryCondition).not.toHaveBeenCalled();
  });

  it('keeps its message when the request is too large to redact', async () => {
    const { url } = await answering({ body: HTML });
    const users = Array.from({ length: 600 }, (_, index) => ({ key: `distinct-user-${index}` }));
    const error = await rejectionOf(client(url).api.users.bulkUserCreate(users));
    expect(error).toMatchObject({ message: NOT_JSON, status: 200, code: 'ERR_BAD_RESPONSE' });
  });

  it('is logged once, without the body', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'debug' }, { write: (line: string) => lines.push(line) });
    vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { url } = await answering({ body: CUT_OFF });
    await rejectionOf(client(url).api.users.list());
    const errors = lines.filter((line) => JSON.parse(line).level === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('is not valid JSON');
    expect(lines.join('')).not.toContain(PERSON);
  });
});

describe("a 2xx answer read by the caller's own Axios instance", () => {
  const prefixed = `)]}',\n{"key":"alice"}`;

  it('accepts what a response transform decodes from text that is not JSON', async () => {
    const transform = vi.fn((data: string) => JSON.parse(data.slice(data.indexOf('\n'))));
    const { permit } = await callerClient({ body: prefixed }, { transformResponse: transform });
    expect(await permit.api.users.get('alice')).toEqual({ key: 'alice' });
    expect(transform).toHaveBeenCalledTimes(1);
    expect(transform.mock.calls[0]?.[0]).toBe(prefixed);
  });

  it('accepts text that a response transform made', async () => {
    const { permit } = await callerClient(
      { body: HTML },
      { transformResponse: [(data: string) => `decoded: ${data}`] },
    );
    expect(await permit.api.users.get('alice')).toBe(`decoded: ${HTML}`);
  });

  it('accepts what a response interceptor decodes', async () => {
    const { permit, caller } = await callerClient({ body: prefixed }, {});
    caller.interceptors.response.use((response) => {
      expect(response.data).toBe(prefixed);
      return { ...response, data: { key: 'decoded' } };
    });
    expect(await permit.api.users.get('alice')).toEqual({ key: 'decoded' });
  });

  it('accepts everything when a request interceptor replaces the response transforms', async () => {
    const { permit, caller } = await callerClient({ body: HTML }, {});
    caller.interceptors.request.use((config) => {
      config.transformResponse = [(data: unknown) => data];
      return config;
    });
    expect(await permit.api.users.get('alice')).toBe(HTML);
  });

  it.each<[string, CreateAxiosDefaults]>([
    ['responseType text', { responseType: 'text' }],
    ['a transform that keeps the text', { transformResponse: [(data: unknown) => data] }],
    ['no transform', { transformResponse: [] }],
  ])('with %s, resolves to JSON text and rejects other text', async (_name, defaults) => {
    const json = await callerClient({ body: '{"key":"alice"}' }, defaults);
    expect(await json.permit.api.users.get('alice')).toBe('{"key":"alice"}');
    const html = await callerClient({ body: HTML }, defaults);
    const error = await rejectionOf(html.permit.api.users.get('alice'));
    expect(error).toMatchObject({ name: 'PermitApiError', status: 200, message: NOT_JSON });
  });

  it('with responseType arraybuffer, resolves to the bytes', async () => {
    const { permit } = await callerClient({ body: HTML }, { responseType: 'arraybuffer' });
    expect(await permit.api.users.get('alice')).toEqual(Buffer.from(HTML));
  });

  it('accepts a JSON string and an adapter that gives no body text', async () => {
    const text = await callerClient({ body: '"plain text"' }, {});
    expect(await text.permit.api.users.get('alice')).toBe('plain text');
    const mocked = await callerClient(
      {},
      {
        adapter: async (config) => ({
          data: undefined,
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }),
      },
    );
    expect(await mocked.permit.api.users.get('alice')).toBeUndefined();
  });

  it('gives the same error when the instance itself refuses to parse the text', async () => {
    const strict: CreateAxiosDefaults = {
      responseType: 'json',
      transitional: { silentJSONParsing: false },
    };
    const { permit } = await callerClient({ body: CUT_OFF }, strict);
    const error = await rejectionOf(permit.api.users.list());
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error).toMatchObject({ message: NOT_JSON, status: 200, code: 'ERR_BAD_RESPONSE' });
    expectRenderingsExclude(error, [PERSON]);
  });

  it("keeps an interceptor's own error for the answer", async () => {
    const { permit, caller } = await callerClient({ body: HTML }, {});
    caller.interceptors.response.use((response) => {
      throw new axios.AxiosError('refused', 'ERR_GATEWAY', response.config, undefined, response);
    });
    const error = await rejectionOf(permit.api.users.get('alice'));
    expect(error).toMatchObject({ status: 200, code: 'ERR_GATEWAY', message: HTML });
  });

  it('judges only SDK calls and 2xx answers', async () => {
    const { permit, caller, url } = await callerClient({ body: HTML }, {});
    const defaults = caller.defaults.transformResponse;
    await rejectionOf(permit.api.users.get('alice'));
    expect(caller.defaults.transformResponse).toBe(defaults);
    expect((await caller.get(`${url}/direct`)).data).toBe(HTML);

    const accepting = await callerClient(
      { body: HTML, status: 502 },
      { validateStatus: () => true },
    );
    expect(await accepting.permit.api.users.get('alice')).toBe(HTML);
  });
});
