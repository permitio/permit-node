import { createServer, type ServerResponse } from 'node:http';

import axios, { AxiosError } from 'axios';

import { ApiContext, type IPermitOptions, Permit, PermitApiError } from '#src/index';
import { rejectionOf } from '#src/tests/helpers/rejection';

/** Starts a server that hands each response to `reply`, and lists the requests. */
async function serving(reply: (response: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(`${request.method} ${request.url}`);
    reply(response);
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

const silent = () => {};
const answerAfter = (delay: number, body: unknown) => (response: ServerResponse) => {
  setTimeout(() => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }, delay);
};

function client(options: IPermitOptions): Permit {
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  return new Permit({
    token: 'api-timeout-test-token',
    apiContext,
    retry: false,
    log: { level: 'silent' },
    ...options,
  });
}

describe('apiTimeout', () => {
  it.each<[string, string, boolean, (permit: Permit) => Promise<unknown>]>([
    [
      'a REST call',
      'GET /v2/facts/proj/env/users/alice',
      false,
      (permit) => permit.api.users.get('alice'),
    ],
    [
      'an Elements call',
      'POST /v2/auth/elements_login_as',
      false,
      (permit) => permit.elements.loginAs({ userId: 'alice', tenantId: 'east' }),
    ],
    [
      'a facts call sent through the PDP',
      'POST /v2/facts/proj/env/users',
      true,
      (permit) => permit.api.users.create({ key: 'alice' }),
    ],
  ])('ends %s that gets no answer', async (_name, request, proxyFactsViaPdp, run) => {
    const { url, requests } = await serving(silent);
    const permit = client({ apiUrl: url, pdp: url, proxyFactsViaPdp, apiTimeout: 60 });
    const error = await rejectionOf(run(permit));
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error).toMatchObject({
      code: 'ECONNABORTED',
      status: undefined,
      message: 'timeout of 60ms exceeded',
    });
    expect(requests).toEqual([request]);
  });

  it('ends the lookup of the API key scope', async () => {
    const { url, requests } = await serving(silent);
    const permit = client({ apiUrl: url, apiTimeout: 60, apiContext: new ApiContext() });
    const error = await rejectionOf(permit.api.users.get('alice'));
    expect(error).toMatchObject({ name: 'PermitContextError', code: 'ECONNABORTED' });
    expect(requests).toEqual(['GET /v2/api-key/scope']);
  });

  it('ends an answer that stops part way, and keeps its status', async () => {
    const { url } = await serving((response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' }).write('{"key":');
    });
    const error = await rejectionOf(client({ apiUrl: url, apiTimeout: 60 }).api.users.get('alice'));
    expect(error).toMatchObject({
      name: 'PermitApiError',
      status: 200,
      message: 'Permit API request failed with HTTP 200.',
    });
  });

  it('is separate from the timeout of PDP calls', async () => {
    const pdp = await serving(answerAfter(150, { allow: true }));
    const api = await serving(answerAfter(150, { key: 'alice' }));
    const urls = { pdp: pdp.url, apiUrl: api.url };
    expect(await client({ ...urls, apiTimeout: 40 }).check('alice', 'read', 'document')).toBe(true);
    expect(await client({ ...urls, timeout: 40 }).api.users.get('alice')).toEqual({ key: 'alice' });
  });

  it.each<[string, number | undefined, number | undefined, number]>([
    ['the option', 500, undefined, 500],
    ['the option over the instance default', 500, 700, 500],
    ['0 over the instance default, so no limit', 0, 700, 0],
    ['the instance default when the option is unset', undefined, 700, 700],
    ['no limit when neither is set', undefined, undefined, 0],
  ])('sends %s', async (_name, apiTimeout, instanceTimeout, sent) => {
    const timeouts: (number | undefined)[] = [];
    const axiosInstance = axios.create({
      ...(instanceTimeout !== undefined && { timeout: instanceTimeout }),
      adapter: async (config) => {
        timeouts.push(config.timeout);
        return { data: { key: 'alice' }, status: 200, statusText: 'OK', headers: {}, config };
      },
    });
    const permit = client({ axiosInstance, apiTimeout });
    await permit.api.users.get('alice');
    expect(timeouts).toEqual([sent]);
    expect(axiosInstance.defaults.timeout).toBe(instanceTimeout ?? 0);
  });

  it('is one budget for a call and its retries', async () => {
    const timeouts: number[] = [];
    const axiosInstance = axios.create({
      adapter: async (config) => {
        timeouts.push(Number(config.timeout));
        throw new AxiosError('unavailable', 'ERR_BAD_RESPONSE', config, undefined, {
          data: { message: 'unavailable' },
          status: 503,
          statusText: '',
          headers: {},
          config,
        });
      },
    });
    const retry = { maxRetries: 5, retryDelay: 200, backoffMultiplier: 1 };
    const permit = client({ axiosInstance, apiTimeout: 500, retry });
    await expect(permit.api.users.get('alice')).rejects.toMatchObject({ status: 503 });
    expect(timeouts[0]).toBe(500);
    expect(timeouts[1]).toBeLessThanOrEqual(305);
    expect(timeouts.length).toBeLessThanOrEqual(3);
  });
});
