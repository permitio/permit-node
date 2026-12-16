import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import axios, { AxiosError, type AxiosInstance } from 'axios';
import pino from 'pino';

import { ApiContext, type IPermitOptions, Permit, PermitConnectionError } from '#src/index';
import { LoggerFactory } from '#src/logger';
import { rejectionOf } from '#src/tests/helpers/rejection';

type Reply = (response: ServerResponse, request: IncomingMessage) => void;

const allow: Reply = (response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"allow":true}');
};
const status =
  (code: number): Reply =>
  (response) => {
    response.writeHead(code, { 'Content-Type': 'application/json' }).end('{}');
  };
const reset: Reply = (_response, request) => {
  request.socket.resetAndDestroy();
};

/**
 * Starts a server that keeps its connections open. It answers with `reply`, and a connection that
 * has answered before with `reused`. Both can be changed during a test.
 */
async function startServer() {
  const requests: { path: string | undefined; id: unknown; connection: number }[] = [];
  const sockets: Socket[] = [];
  const answered = new Set<Socket>();
  const server = createServer((request, response) => {
    request.resume().on('end', () => {
      const { socket } = request;
      const id = request.headers['x-request-id'];
      requests.push({ path: request.url, id, connection: sockets.indexOf(socket) });
      response.on('finish', () => answered.add(socket));
      (answered.has(socket) ? state.reused : state.reply)(response, request);
    });
  });
  server.keepAliveTimeout = 0;
  server.on('connection', (socket) => sockets.push(socket));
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
  const url = `http://127.0.0.1:${address.port}`;
  const state = { url, requests, sockets, reply: allow, reused: allow };
  return state;
}

/** An instance that counts what it sends, also on a connection where nothing arrives. */
function counting() {
  const caller = axios.create();
  const timeouts: (number | undefined)[] = [];
  caller.interceptors.request.use((config) => {
    timeouts.push(config.timeout);
    return config;
  });
  return { caller, timeouts };
}

function client(url: string, options: IPermitOptions = {}): Permit {
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  return new Permit({
    token: 'stale-connection-token',
    pdp: url,
    apiUrl: url,
    apiContext,
    log: { level: 'silent' },
    ...options,
  });
}

const check = (permit: Permit) => permit.check('alice', 'read', 'document');

/** Leaves `count` idle connections that have each answered a check. */
async function warmUp(
  server: Awaited<ReturnType<typeof startServer>>,
  permit: Permit,
  count: number,
) {
  const held: Parameters<Reply>[] = [];
  server.reply = (...exchange) => {
    held.push(exchange);
    if (held.length === count) for (const each of held) allow(...each);
  };
  await Promise.all(Array.from({ length: count }, () => check(permit)));
  server.reply = allow;
  expect(server.sockets).toHaveLength(count);
  server.requests.length = 0;
}

describe('a PDP query on an idle connection that the server closed', () => {
  for (const [how, close] of [
    ['closed', (socket: Socket) => socket.destroy()],
    ['reset', (socket: Socket) => socket.resetAndDestroy()],
  ] as const) {
    it.each([1, 5])(`is sent again when the server ${how} %d idle connections`, async (count) => {
      const server = await startServer();
      const { caller, timeouts } = counting();
      const permit = client(server.url, { pdpAxiosInstance: caller });
      await warmUp(server, permit, count);
      timeouts.length = 0;
      server.sockets.forEach(close);
      expect(await check(permit)).toBe(true);
      // Only the new connection reaches the server. Sends before it fail on closed ones; a newer
      // Node.js can notice those first and make none.
      expect(server.requests.map((request) => request.connection)).toEqual([count]);
      expect(timeouts.length).toBeLessThanOrEqual(count + 1);
    });
  }

  it('needs no supplied instance, and keeps the request ID of the call', async () => {
    const server = await startServer();
    const permit = client(server.url);
    await warmUp(server, permit, 5);
    server.reused = reset;
    expect(await check(permit)).toBe(true);
    expect(server.requests.map((request) => request.connection).toSorted()).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(new Set(server.requests.map((request) => request.id)).size).toBe(1);
    expect(server.requests[0]?.id).toEqual(expect.any(String));
  });

  it('logs each resend at debug level, without the token', async () => {
    const lines: string[] = [];
    const logger = pino({ level: 'debug' }, { write: (line: string) => lines.push(line) });
    vi.spyOn(LoggerFactory, 'createLogger').mockReturnValueOnce(logger);
    onTestFinished(() => void vi.restoreAllMocks());
    const server = await startServer();
    const permit = client(server.url);
    await warmUp(server, permit, 1);
    server.reused = reset;
    await check(permit);
    const message = `Idle connection was closed, sending again: POST ${server.url}/allowed`;
    expect(lines.filter((line) => line.includes(message))).toHaveLength(1);
    expect(lines.join('')).not.toContain('stale-connection-token');
  });

  it('is sent again when the connection had answered with an error status', async () => {
    const server = await startServer();
    const permit = client(server.url);
    server.reply = status(503);
    await expect(check(permit)).rejects.toMatchObject({ statusCode: 503 });
    server.reply = allow;
    server.reused = reset;
    expect(await check(permit)).toBe(true);
    expect(server.requests.map((request) => request.connection)).toEqual([0, 0, 1]);
  });

  it('ends at the first new connection, and is not sent again when that one is reset', async () => {
    const server = await startServer();
    const permit = client(server.url);
    await warmUp(server, permit, 5);
    server.reply = reset;
    server.reused = reset;
    const error = await rejectionOf(check(permit));
    expect(error).toBeInstanceOf(PermitConnectionError);
    expect(error).toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests).toHaveLength(6);
    await rejectionOf(check(permit));
    expect(server.requests).toHaveLength(7);
  });

  it.each([
    ['status line', 'HTTP/1.1 200 OK\r\nContent-'],
    ['headers', 'HTTP/1.1 200 OK\r\nContent-Length: 14\r\n\r\n'],
    ['body', 'HTTP/1.1 200 OK\r\nContent-Length: 14\r\n\r\n{"allow":'],
  ])('is not sent again once the %s has started to arrive', async (_part, received) => {
    const server = await startServer();
    const permit = client(server.url);
    await warmUp(server, permit, 1);
    server.reused = (_response, { socket }) => {
      socket.write(received);
      // A reset that overtakes this part would discard it.
      setTimeout(() => socket.resetAndDestroy(), 50);
    };
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests).toHaveLength(1);
  });

  it('does not count as a retry', async () => {
    const server = await startServer();
    const seen: unknown[] = [];
    const permit = client(server.url, {
      pdpRetry: {
        maxRetries: 1,
        retryDelay: 0,
        retryCondition: (error) => {
          seen.push(error.response?.status ?? error.code);
          return true;
        },
      },
    });
    await warmUp(server, permit, 1);
    server.reused = reset;
    server.reply = status(503);
    await expect(check(permit)).rejects.toMatchObject({ statusCode: 503 });
    // Connection 0 is reset, 1 answers 503, and the one retry is reset on 1 and sent again on 2.
    expect(server.requests.map((request) => request.connection)).toEqual([0, 1, 1, 2]);
    expect(seen).toEqual([503]);
  });

  it('has only the time that is left', async () => {
    const server = await startServer();
    const { caller, timeouts } = counting();
    const permit = client(server.url, { pdpAxiosInstance: caller, timeout: 5000 });
    await warmUp(server, permit, 1);
    timeouts.length = 0;
    server.reused = (...exchange) => {
      setTimeout(() => reset(...exchange), 100);
    };
    expect(await check(permit)).toBe(true);
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBe(5000);
    expect(timeouts[1]).toBeLessThanOrEqual(4910);
    expect(timeouts[1]).toBeGreaterThan(0);
  });

  it('is sent again once per connection, also when a failed one is used again', async () => {
    let sends = 0;
    const request = { socket: { bytesRead: 10 } };
    const pdpAxiosInstance = axios.create({
      adapter: async (config) => {
        sends += 1;
        // Without a limit this would go on for ever, so end it.
        if (sends > 10) throw new AxiosError('too many sends', 'ERR_NETWORK', config, request);
        if (sends > 1) throw new AxiosError('closed', 'ECONNRESET', undefined, request);
        const data = { allow: true };
        return { data, status: 200, statusText: 'OK', headers: {}, config, request };
      },
    });
    const permit = client('http://127.0.0.1:1', { pdpAxiosInstance });
    expect(await check(permit)).toBe(true);
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(sends).toBe(3);
  });

  it('is not sent again when less than 1 ms is left', async () => {
    const server = await startServer();
    const permit = client(server.url, { timeout: 5000 });
    await warmUp(server, permit, 1);
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    server.reused = (...exchange) => {
      clock.mockReturnValue(now + 4999.5);
      reset(...exchange);
    };
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests).toHaveLength(1);
  });

  it('is not sent again after a cancellation', async () => {
    const server = await startServer();
    const controller = new AbortController();
    const pdpAxiosInstance = axios.create();
    const permit = client(server.url, { pdpAxiosInstance });
    await warmUp(server, permit, 1);
    pdpAxiosInstance.defaults.signal = controller.signal;
    pdpAxiosInstance.interceptors.response.use(undefined, (error: unknown) => {
      controller.abort();
      throw error;
    });
    server.reused = reset;
    await expect(check(permit)).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(server.requests).toHaveLength(1);
  });

  it('is not sent again when a hook of the instance changed its method', async () => {
    const server = await startServer();
    const pdpAxiosInstance = axios.create();
    const permit = client(server.url, { pdpAxiosInstance });
    await warmUp(server, permit, 1);
    pdpAxiosInstance.interceptors.request.use((config) => ({ ...config, method: 'put' }));
    server.reused = reset;
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests).toHaveLength(1);
  });
});

/** Sends OPA calls, which go to a port of their own, to the test server. */
function viaOpa(url: string): IPermitOptions {
  const opaAxiosInstance = axios.create();
  opaAxiosInstance.interceptors.request.use((config) => ({ ...config, baseURL: url }));
  return { opaAxiosInstance };
}

describe('no second send', () => {
  it.each<[string, (url: string) => IPermitOptions, (permit: Permit) => Promise<unknown>]>([
    ['a REST call', () => ({}), (permit) => permit.api.users.get('alice')],
    [
      'a facts write sent through the PDP',
      () => ({ proxyFactsViaPdp: true }),
      (permit) => permit.api.users.create({ key: 'alice' }),
    ],
    [
      'a useOpa check',
      viaOpa,
      (permit) => permit.check('alice', 'read', 'document', {}, { useOpa: true }),
    ],
  ])('for %s', async (_name, options, call) => {
    const server = await startServer();
    const permit = client(server.url, options(server.url));
    await call(permit);
    server.reused = reset;
    await expect(call(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests.map((request) => request.connection)).toEqual([0, 0]);
  });

  it.each([
    ['only other code has used', 0],
    ['other code used last', 1],
  ])('on a connection that %s', async (_name, checks) => {
    const server = await startServer();
    const pdpAxiosInstance = axios.create();
    const permit = client(server.url, { pdpAxiosInstance });
    for (let index = 0; index < checks; index++) await check(permit);
    await pdpAxiosInstance.get(server.url);
    server.requests.length = 0;
    server.reused = reset;
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(server.requests.map((request) => request.connection)).toEqual([0]);
  });

  it('for a failure that has a response, whatever its code', async () => {
    let sends = 0;
    const request = { socket: { bytesRead: 10 } };
    const pdpAxiosInstance = axios.create({
      adapter: async (config) => {
        sends += 1;
        const data = { allow: true };
        const response = { data, status: 200, statusText: '', headers: {}, config, request };
        if (sends === 1) return response;
        throw new AxiosError('refused', 'ECONNRESET', config, request, {
          ...response,
          status: 503,
        });
      },
    });
    const permit = client('http://127.0.0.1:1', { pdpAxiosInstance });
    expect(await check(permit)).toBe(true);
    await expect(check(permit)).rejects.toMatchObject({ statusCode: 503 });
    expect(sends).toBe(2);
  });

  it.each(['ETIMEDOUT', 'ECONNREFUSED', 'ERR_NETWORK', undefined])(
    'for a failure with the code %s',
    async (code) => {
      let sends = 0;
      const request = { socket: { bytesRead: 10 } };
      const pdpAxiosInstance = axios.create({
        adapter: async (config) => {
          sends += 1;
          if (sends > 1) throw new AxiosError('failed', code, config, request);
          const data = { allow: true };
          return { data, status: 200, statusText: 'OK', headers: {}, config, request };
        },
      });
      const permit = client('http://127.0.0.1:1', { pdpAxiosInstance });
      expect(await check(permit)).toBe(true);
      await expect(check(permit)).rejects.toBeInstanceOf(PermitConnectionError);
      expect(sends).toBe(2);
    },
  );

  it.each([
    undefined,
    null,
    'request',
    {},
    { socket: undefined },
    { socket: { bytesRead: '1' } },
    { socket: {} },
  ])('with an adapter whose request is %j', async (request) => {
    let sends = 0;
    const pdpAxiosInstance: AxiosInstance = axios.create({
      adapter: async (config) => {
        sends += 1;
        if (sends > 1) throw new AxiosError('closed', 'ECONNRESET', config, request);
        const data = { allow: true };
        return { data, status: 200, statusText: 'OK', headers: {}, config, request };
      },
    });
    const permit = client('http://127.0.0.1:1', { pdpAxiosInstance });
    expect(await check(permit)).toBe(true);
    await expect(check(permit)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(sends).toBe(2);
  });
});
