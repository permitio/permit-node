import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { inspect } from 'node:util';

import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from 'axios';

import { ApiContext, Permit, PermitApiError, PermitContextError } from '#src/index';
import { RequiredError } from '#src/openapi/base';
import { closedPort } from '#src/tests/helpers/closed-port';
import { expectRenderingsExclude, loggedCode, pinoLine } from '#src/tests/helpers/error-renderings';
import { rejectionOf } from '#src/tests/helpers/rejection';

const TOKEN = 'permit_key_rest-token-do-not-log';
const CUSTOM_SECRET = 'custom-header-secret-do-not-log';
const COOKIE_REDACTION_CANARY = 'session-cookie-do-not-log';
const SECRETS = [TOKEN, CUSTOM_SECRET, COOKIE_REDACTION_CANARY];
const USER_PATH = '/v2/facts/proj-1/env-1/users/user-1';

type Reply = { status: number; body: unknown } | 'reset';

/** The parts of a PermitApiError that pino and JSON.stringify keep. */
interface SerializedApiError {
  message: string;
  originalError: { status: number; config: { method: string; url: string } };
}

/**
 * Starts a REST API fixture on a free loopback port for the current test. It grants an
 * environment scope and fails the user request.
 */
async function startApi(reply: Reply): Promise<string> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    if (request.url === '/v2/api-key/scope') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          organization_id: 'org-1',
          project_id: 'proj-1',
          environment_id: 'env-1',
        }),
      );
    } else if (reply === 'reset') {
      request.socket.destroy();
    } else {
      response.writeHead(reply.status, {
        'Content-Type': 'application/json',
        'Set-Cookie': `session=${COOKIE_REDACTION_CANARY}`,
      });
      response.end(JSON.stringify(reply.body));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected the REST API fixture to listen on a TCP port');
  }
  return `http://127.0.0.1:${address.port}`;
}

function createPermit(apiUrl: string, apiContext?: ApiContext): Permit {
  return new Permit({
    token: TOKEN,
    apiUrl,
    apiContext,
    retry: false,
    log: { level: 'silent' },
    axiosInstance: axios.create({ headers: { 'X-Custom-Secret': CUSTOM_SECRET } }),
  });
}

/** An API context whose environment scope is already known, so no scope lookup is sent. */
function environmentContext(): ApiContext {
  const context = new ApiContext();
  context._saveApiKeyAccessibleScope('org-1', 'proj-1', 'env-1');
  context.setEnvironmentLevelContext('org-1', 'proj-1', 'env-1');
  return context;
}

/** The pathname of an absolute request URL kept on an error. */
function pathOf(url: string | undefined): string {
  assert(url, 'Expected the error to keep the request URL');
  return new URL(url).pathname;
}

function assertNoSecrets(error: unknown): void {
  expectRenderingsExclude(error, SECRETS);
}

const INVALID_TIMEOUT = 'Invalid HTTP timeout: expected whole milliseconds from 0 to 2147483647.';

/**
 * A supplied `axiosInstance` whose default timeout is a fraction, which Axios would truncate to 0.
 * Its adapter records every request that reaches it and answers 200.
 */
function fractionalTimeoutAxios(sent: InternalAxiosRequestConfig[]): AxiosInstance {
  return axios.create({
    timeout: 0.5,
    adapter: async (config) => {
      sent.push(config);
      return { status: 200, statusText: 'OK', headers: {}, config, data: {} };
    },
  });
}

function fractionalTimeoutPermit(
  sent: InternalAxiosRequestConfig[],
  apiContext?: ApiContext,
): Permit {
  return new Permit({
    token: TOKEN,
    apiUrl: 'https://api.example.com',
    apiContext,
    retry: false,
    log: { level: 'silent' },
    axiosInstance: fractionalTimeoutAxios(sent),
  });
}

describe('REST API errors (unit)', () => {
  for (const status of [401, 500]) {
    const body = { message: `test API failure ${status}`, error_code: 'TEST_FAILURE' };

    it(`PER-16544: a ${status} REST error does not expose the API key`, async () => {
      const permit = createPermit(await startApi({ status, body }));
      const error = await rejectionOf(permit.api.users.get('user-1'));
      expect(error).toBeInstanceOf(PermitApiError);
      assert(error instanceof PermitApiError);
      assertNoSecrets(error);

      expect(error.message).toBe(body.message);
      expect(error.response?.status).toBe(status);
      expect(error.response?.data).toStrictEqual(body);
      expect(error.formattedAxiosError).toStrictEqual({
        code: error.originalError.code,
        message: body.message,
        error: body,
        status,
      });
      const { config } = error.originalError;
      expect(config?.method).toBe('get');
      expect(pathOf(config?.url)).toBe(USER_PATH);
      expect(config?.headers.Authorization).toBe('[REDACTED]');
      expect(config?.headers['X-Custom-Secret']).toBe('[REDACTED]');
      expect(String(config?.headers['X-Permit-SDK-Version'])).toMatch(/^node:/u);

      expect(String(error.response?.headers['set-cookie'])).toBe('[REDACTED]');

      // Pino and JSON.stringify render the nested Axios error through its toJSON(), which has the
      // status and request config but not the response body.
      const logged = (JSON.parse(pinoLine(error)) as { err: SerializedApiError }).err;
      expect(logged.message).toContain(body.message);
      expect(logged.originalError.status).toBe(status);
      expect(logged.originalError.config.method).toBe('get');
      expect(pathOf(logged.originalError.config.url)).toBe(USER_PATH);
      const json = JSON.stringify(error);
      const serialized = JSON.parse(json) as SerializedApiError;
      expect(serialized.originalError.status).toBe(status);
      expect(serialized.originalError.config.method).toBe('get');
    });
  }

  it('PER-16544: a REST transport error does not expose the API key', async () => {
    const permit = createPermit(await startApi('reset'));
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    assert(error instanceof PermitApiError);
    assertNoSecrets(error);
    expect(error.response).toBeUndefined();
    // PER-16493: without a response there is no API message, so the transport's says why.
    expect(error.message).not.toBe('');
    expect(error.message).toBe(error.originalError.message);
    expect(error.originalError.config?.method).toBe('get');
    expect(pathOf(error.originalError.config?.url)).toBe(USER_PATH);
  });

  it('PER-16544: a REST call to a refused port does not expose the API key', async () => {
    const apiUrl = await closedPort();
    const permit = createPermit(apiUrl, environmentContext());
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    assert(error instanceof PermitApiError);
    assertNoSecrets(error);
    expect(error.code).toBe('ECONNREFUSED');
    expect(error.status).toBeUndefined();
    expect(error.response).toBeUndefined();
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.originalError.code).toBe('ECONNREFUSED');
    const { config } = error.originalError;
    expect(config?.method).toBe('get');
    expect(pathOf(config?.url)).toBe(USER_PATH);
    expect(config?.headers.Authorization).toBe('[REDACTED]');
    expect(config?.headers['X-Custom-Secret']).toBe('[REDACTED]');
    expect(loggedCode(error)).toBe('ECONNREFUSED');
  });

  it('PER-16544: a refused API key scope lookup does not expose the API key', async () => {
    const permit = createPermit(await closedPort());
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitContextError);
    assert(error instanceof PermitContextError);
    assertNoSecrets(error);
    expect(error.code).toBe('ECONNREFUSED');
    expect(error.status).toBeUndefined();
    expect(error.message).toContain('Could not fetch the API key scope');
    expect(error.message).toContain('ECONNREFUSED');
  });

  it('PER-16564: a fractional Axios timeout rejects a REST call before it is sent', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = fractionalTimeoutPermit(sent, environmentContext());
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error.message).toBe(INVALID_TIMEOUT);
    expect(sent).toHaveLength(0);
  });

  it('PER-16564: a fractional Axios timeout rejects the API key scope lookup', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = fractionalTimeoutPermit(sent);
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitContextError);
    expect(error.message).toContain(INVALID_TIMEOUT);
    expect(sent).toHaveLength(0);
  });

  it('PER-16564: a fractional Axios timeout rejects an Elements call before sending', async () => {
    const sent: InternalAxiosRequestConfig[] = [];
    const permit = fractionalTimeoutPermit(sent);
    const error = await rejectionOf(
      permit.elements.loginAs({ userId: 'user-1', tenantId: 'tenant-1' }),
    );
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error.message).toBe(INVALID_TIMEOUT);
    expect(sent).toHaveLength(0);
  });

  it('PER-16565: a missing required argument is thrown as is, not as a REST failure', async () => {
    const permit = createPermit(await closedPort(), environmentContext());
    const error = await rejectionOf(permit.api.users.get(undefined as unknown as string));
    expect(error).toBeInstanceOf(RequiredError);
    expect(error.message).toBe(
      'Required parameter userId was null or undefined when calling getUser.',
    );
  });

  it('PER-16493: a PermitApiError without an API message keeps the Axios message', () => {
    const error = new PermitApiError('', new AxiosError('timeout of 1ms exceeded'));
    expect(error.message).toBe('timeout of 1ms exceeded');
  });

  it('PER-16493: a PermitApiError from a raw Axios error keeps no request or key', () => {
    const config: InternalAxiosRequestConfig = {
      method: 'get',
      url: `https://api.example.com${USER_PATH}`,
      headers: new AxiosHeaders({ Authorization: `Bearer ${TOKEN}` }),
    };
    // What Node's http request keeps: the raw header text, the key included.
    const request = { _header: `GET ${USER_PATH} HTTP/1.1\r\nAuthorization: Bearer ${TOKEN}\r\n` };
    const response = {
      status: 500,
      statusText: 'Error',
      data: { message: 'boom' },
      headers: {},
      config,
      request,
    };

    const error = new PermitApiError(
      'boom',
      new AxiosError('failed', 'ERR_BAD_RESPONSE', config, request, response),
    );

    assertNoSecrets(error);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain('HTTP/1.1');
    expect(error.message).toBe('boom');
    expect(error.request).toBeUndefined();
    expect(error.response?.status).toBe(500);
    expect(error.originalError.config?.headers.Authorization).toBe('[REDACTED]');
  });
});
