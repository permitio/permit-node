import { createServer } from 'node:http';
import { inspect } from 'node:util';
import { Writable } from 'node:stream';

import axios, { AxiosError, AxiosHeaders } from 'axios';
import pino from 'pino';
import pretty from 'pino-pretty';

import {
  ApiContext,
  Permit,
  PermitApiError,
  PermitConnectionError,
  PermitContextError,
  PermitError,
  PermitPDPStatusError,
} from '#src/index';
import { PermitContextChangeError } from '#src/api/context';
import { LoggerFactory } from '#src/logger';
import { rejectionOf } from '#src/tests/helpers/rejection';
import { createOwnedTransport } from '#src/utils/http-transport';
import { resolveRetryConfig } from '#src/utils/retry';

const TOKEN = 'permit_key_diagnostics_canary';
const PRIVATE = 'private_attribute_diagnostics_canary';
const COOKIE = 'cookie_diagnostics_canary';
const URL_SECRET = 'url_password_diagnostics_canary';
const CUSTOM = 'custom_header_diagnostics_canary';
const NUMBER = 92_186_753_090_077;
const CODE = 'PRIVATE_ATTRIBUTE_CANARY';
const CANARIES = [TOKEN, PRIVATE, COOKIE, URL_SECRET, CUSTOM, String(NUMBER), CODE];
const user = { key: 'user-1', email: PRIVATE, attributes: { note: PRIVATE } };

function initializedContext(): ApiContext {
  const context = new ApiContext();
  context._saveApiKeyAccessibleScope('org', 'proj', 'env');
  context.setEnvironmentLevelContext('org', 'proj', 'env');
  return context;
}

async function startApi(body: unknown, scopeFailure = false, status = 503): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    if (request.url?.includes('/api-key/scope') && !scopeFailure) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ organization_id: 'org', project_id: 'proj', environment_id: 'env' }),
      );
    } else if (body === 'reset') {
      request.socket.destroy();
    } else {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Set-Cookie': COOKIE });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

function fixture(options: ConstructorParameters<typeof Permit>[0], json = true) {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  const logger = pino(
    { level: 'debug' },
    json ? destination : pretty({ sync: true, colorize: false, destination }),
  );
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const permit = new Permit({ token: TOKEN, retry: false, ...options });
  return { permit, lines, logger };
}

function representations(error: Error): string[] {
  const lines: string[] = [];
  const logger = pino({ level: 'error' }, { write: (line: string) => lines.push(line) });
  logger.error({ err: error }, 'Application error');
  return [
    String(error),
    inspect(error, { depth: Infinity, showHidden: true }),
    JSON.stringify(error),
    ...lines,
  ];
}

function assertSafe(values: string[], canaries: readonly string[] = CANARIES): void {
  for (const value of values) {
    for (const canary of canaries) expect(value).not.toContain(canary);
  }
}

describe('PER-16565: safe diagnostics at public boundaries', () => {
  for (const [body, message] of [
    [null, '503'],
    ['', '503'],
    ['upstream unavailable', 'upstream unavailable'],
    [{ detail: 'Service unavailable' }, 'Service unavailable'],
    [{ detail: [{ msg: 'Invalid field', loc: ['body', 'key'], input: PRIVATE }] }, 'Invalid field'],
  ] as const) {
    it(`normalizes REST body ${JSON.stringify(body)}`, async () => {
      const { permit } = fixture({ apiUrl: await startApi(body) });
      const error = await rejectionOf(permit.api.users.get('user-1'));
      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.name).toBe('PermitApiError');
      expect(error.message).toContain(message);
      expect(error).toMatchObject({ status: 503 });
      assertSafe(representations(error));
    });
  }

  it('retains a safe network cause and transport code', async () => {
    const { permit } = fixture({ apiUrl: await startApi('reset') });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error.message).toContain('socket hang up');
    expect(error).toMatchObject({ code: 'ECONNRESET', cause: { code: 'ECONNRESET' } });
    assertSafe(representations(error));
  });

  for (const code of ['OPAQUE_SECRET_CREDENTIAL', 'ECONNRESET']) {
    it(`sanitizes non-Axios adapter metadata ${code} without changing caller errors`, async () => {
      const token = 'OPAQUE_SECRET_CREDENTIAL';
      const raw = Object.assign(new Error('caller adapter failed'), { code, status: 502 });
      const apiContext = initializedContext();
      const { permit, lines } = fixture({
        token,
        apiContext,
        axiosInstance: axios.create({
          adapter: async () => {
            throw raw;
          },
        }),
      });
      const error = await rejectionOf(permit.api.users.get('user-1'));
      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.message).toContain('caller adapter failed');
      expect(error).toMatchObject({ status: 502 });
      expect((error as PermitApiError).code).toBe(code === token ? undefined : code);
      for (const value of [...lines, ...representations(error)]) expect(value).not.toContain(token);
      expect(raw.code).toBe(code);
      expect(raw.status).toBe(502);
    });
  }

  for (const source of [
    'adapter',
    'bare Axios error',
    'request hook',
    'response hook',
    'retry predicate',
  ]) {
    it(`redacts request values when a caller ${source} throws an ordinary Error`, async () => {
      // A caller's text, even in an AxiosError without a response, loses the request's short
      // values too: `user-1`, the 6-character user key, where it stands as a whole word.
      const description = `Caller failed for user-1 ${PRIVATE} ${NUMBER}`;
      const canaries = [...CANARIES, 'user-1'];
      const raw =
        source === 'bare Axios error'
          ? new AxiosError(description, 'ECONNRESET')
          : new Error(description);
      const originalKeys = Object.keys(raw);
      let predicateCalls = 0;
      const caller = axios.create({
        adapter: async (config) => {
          if (source === 'adapter' || source === 'bare Axios error') throw raw;
          const response = {
            status: 503,
            statusText: 'Unavailable',
            headers: {},
            config,
            data: {},
          };
          if (source === 'retry predicate') {
            throw new AxiosError(
              'upstream failed',
              'ERR_BAD_RESPONSE',
              config,
              undefined,
              response,
            );
          }
          return { ...response, status: 200 };
        },
      });
      if (source === 'request hook') {
        caller.interceptors.request.use(() => {
          throw raw;
        });
      }
      if (source === 'response hook') {
        caller.interceptors.response.use(() => {
          throw raw;
        });
      }
      const apiContext = initializedContext();
      const { permit, lines } = fixture({
        apiContext,
        axiosInstance: caller,
        retry:
          source === 'retry predicate'
            ? {
                maxRetries: 1,
                retryCondition: (error) => {
                  predicateCalls += 1;
                  expect(error.response).toEqual({ status: 503, headers: {} });
                  throw raw;
                },
              }
            : false,
      });
      const error = await rejectionOf(
        permit.api.users.sync({
          key: 'user-1',
          attributes: { note: PRIVATE, number: NUMBER },
        }),
      );
      expect(error).toBeInstanceOf(PermitApiError);
      assertSafe([...lines, ...representations(error)], canaries);
      expect(raw.message).toBe(description);
      expect(Object.keys(raw)).toEqual(originalKeys);
      expect(predicateCalls).toBe(source === 'retry predicate' ? 1 : 0);
      if (raw instanceof AxiosError) expect(raw.config).toBeUndefined();
      const direct = new PermitContextError(`Other operation ${PRIVATE} ${NUMBER}`, { cause: raw });
      assertSafe(representations(direct), canaries);
    });
  }

  for (const body of [
    {
      message: `Rejected ${PRIVATE}`,
      detail: [
        ...Array.from({ length: 8 }, () => ({ msg: 'Invalid field' })),
        { msg: 'Invalid field', input: PRIVATE },
      ],
    },
    {
      message: `Rejected ${PRIVATE}`,
      errors: [
        {
          errors: [
            {
              errors: [
                {
                  attributes: { note: PRIVATE },
                },
              ],
            },
          ],
        },
      ],
    },
  ]) {
    const part = 'detail' in body ? 'an array tail' : 'deep objects';
    it(`fails closed when response privacy traversal cannot inspect ${part}`, () => {
      const raw = new AxiosError('request failed', 'ERR_BAD_RESPONSE', {
        headers: new AxiosHeaders(),
      });
      raw.response = {
        status: 503,
        statusText: 'Unavailable',
        headers: {},
        config: raw.config!,
        data: body,
      };
      const error = new PermitApiError('Request failed', raw);
      expect(error.status).toBe(503);
      expect(error.originalError.message).toContain('503');
      assertSafe(representations(error));
    });
  }

  it('redacts an opaque credential on a URL path before bounding public errors', () => {
    const credential = `opaque-${'abcde'.repeat(300)}-end`;
    const raw = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
      headers: new AxiosHeaders({ Authorization: `Bearer ${credential}` }),
      url: `https://example.test/${credential}`,
    });
    const error = new PermitApiError('Request failed', raw);
    for (const value of representations(error)) {
      expect(value).not.toContain(credential.slice(0, 900));
    }
    expect((error.originalError.config?.url ?? '').length).toBeLessThan(1100);
    expect(raw.config?.url).toContain(credential);
  });

  it('redacts long URL-path credentials before bounding real SDK request logs', async () => {
    const credential = `opaque-${'abcde'.repeat(300)}-end`;
    const { permit, lines } = fixture({
      token: credential,
      apiUrl: `${await startApi({ detail: 'Service unavailable' })}/${credential}`,
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    for (const value of [...lines, ...representations(error)]) {
      expect(value).not.toContain(credential.slice(0, 900));
    }
  });

  it('uses recorded caller-header privacy for ordinary scope-hook failures', async () => {
    const raw = new Error(`Scope hook failed for ${CUSTOM} ${TOKEN}`);
    const caller = axios.create({ headers: { 'X-Custom': CUSTOM } });
    caller.interceptors.request.use(() => {
      throw raw;
    });
    const { permit, lines } = fixture({ axiosInstance: caller });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitContextError);
    expect(error.message).toContain('Scope hook failed');
    assertSafe([...lines, ...representations(error)]);
    expect(raw.message).toBe(`Scope hook failed for ${CUSTOM} ${TOKEN}`);
  });

  it('scrubs OPA caller failures and PDP URL guidance with the same request privacy', async () => {
    const raw = Object.assign(new Error(`Caller failed for ${PRIVATE} ${NUMBER}`), {
      code: 'ECONNRESET',
    });
    const { permit, lines } = fixture({
      pdp: `http://127.0.0.1:8181/${TOKEN}/${PRIVATE}`,
      opaAxiosInstance: axios.create({
        adapter: async () => {
          throw raw;
        },
      }),
    });
    const error = await rejectionOf(
      permit.check(user, 'read', 'doc', { privateNumber: NUMBER }, { useOpa: true }),
    );
    expect(error).toBeInstanceOf(PermitConnectionError);
    expect(error).toMatchObject({ code: 'ECONNRESET' });
    assertSafe([...lines, ...representations(error)]);
    expect(raw.message).toContain(PRIVATE);
  });

  for (const primitive of [PRIVATE, NUMBER, true]) {
    it(`fails closed with REST guidance for a ${typeof primitive} caller rejection`, async () => {
      const apiContext = initializedContext();
      const caller = axios.create({
        adapter: async () => {
          throw primitive;
        },
      });
      const { permit, lines } = fixture({ apiContext, axiosInstance: caller });
      const error = await rejectionOf(permit.api.users.create(user));
      expect(error).toBeInstanceOf(PermitApiError);
      expect(error.message).toContain('check connectivity and configuration');
      assertSafe([...lines, ...representations(error)]);
      const transport = createOwnedTransport({
        caller,
        logger: pino({ level: 'silent' }),
        retry: resolveRetryConfig(false),
        name: 'REST',
      });
      await expect(transport.post('/users', user)).rejects.toBe(primitive);
    });
  }

  it('merges privacy for a reused caller error across SDKs, keeping failures apart', async () => {
    const firstToken = 'OPAQUE_FIRST_TOKEN';
    const secondToken = 'OPAQUE_SECOND_TOKEN';
    const raw = Object.assign(new Error(`Caller failed for ${PRIVATE} ${firstToken}`), {
      code: firstToken,
    });
    const caller = axios.create({
      adapter: async () => {
        throw raw;
      },
    });
    const apiContext = initializedContext();
    const first = fixture({ token: firstToken, apiContext, axiosInstance: caller });
    const firstError = await rejectionOf(
      first.permit.api.users.create({ key: 'one', attributes: { note: PRIVATE } }),
    );
    assertSafe([...first.lines, ...representations(firstError)]);
    raw.message = `Caller failed for ${PRIVATE} ${CUSTOM} ${firstToken} ${secondToken}`;
    const second = fixture({ token: secondToken, apiContext, axiosInstance: caller });
    const secondError = await rejectionOf(
      second.permit.api.users.create({ key: 'two', attributes: { note: CUSTOM } }),
    );
    expect((secondError as PermitApiError).code).toBeUndefined();
    for (const value of [
      ...first.lines,
      ...second.lines,
      ...representations(firstError),
      ...representations(secondError),
    ]) {
      for (const token of [firstToken, secondToken]) expect(value).not.toContain(token);
    }
    assertSafe([...second.lines, ...representations(secondError)]);
    expect(raw.code).toBe(firstToken);
    expect(raw.message).toContain(CUSTOM);
    const unrelated = fixture({
      apiContext,
      axiosInstance: axios.create({
        adapter: async () => {
          throw Object.assign(new Error('Upstream unavailable'), { code: 'ECONNRESET' });
        },
      }),
    });
    const unrelatedError = await rejectionOf(unrelated.permit.api.users.get('user-1'));
    expect(unrelatedError.message).toBe('Upstream unavailable');
    expect(unrelatedError).toMatchObject({ code: 'ECONNRESET' });
  });

  it('keeps reused request privacy bounded and fails closed for good after overflow', async () => {
    const raw = Object.assign(new Error(`Caller failed for ${PRIVATE}`), { code: 'ECONNRESET' });
    const apiContext = initializedContext();
    const { permit, lines } = fixture({
      apiContext,
      axiosInstance: axios.create({
        adapter: async () => {
          throw raw;
        },
      }),
    });
    for (const phase of [1, 2, 3]) {
      const values =
        phase === 3 ? [] : Array.from({ length: 280 }, (_, index) => `private-${phase}-${index}`);
      const error = await rejectionOf(
        permit.api.users.create({ key: 'user-1', attributes: { values, note: PRIVATE } }),
      );
      assertSafe([...lines, ...representations(error)]);
      if (phase > 1) {
        // The description is withheld, but a fixed transport code is kept.
        expect(error.message).not.toContain('Caller failed');
        expect(error.message).toContain('transport code ECONNRESET');
        expect(error.message).toContain('check connectivity and configuration');
        expect((error as PermitApiError).code).toBe('ECONNRESET');
      }
      expect(JSON.stringify(error).length).toBeLessThan(10_000);
    }
    expect(raw.code).toBe('ECONNRESET');
    expect(Object.keys(raw)).toEqual(['code']);
  });

  it('fails closed when ordinary caller request privacy exceeds the character budget', async () => {
    const raw = new Error(`Caller failed for ${PRIVATE}`);
    const apiContext = initializedContext();
    const { permit, lines } = fixture({
      apiContext,
      axiosInstance: axios.create({
        adapter: async () => {
          throw raw;
        },
      }),
    });
    const error = await rejectionOf(
      permit.api.users.create({
        key: 'user-1',
        attributes: { note: `${'x'.repeat(70_000)}${PRIVATE}` },
      }),
    );
    expect(error.message).toContain('check connectivity and configuration');
    assertSafe([...lines, ...representations(error)]);
  });

  it('scrubs slash/dot credentials before URL normalization can expose a suffix', async () => {
    const credential = 'credential-prefix/../opaque-credential-suffix';
    const raw = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
      headers: new AxiosHeaders({ Authorization: `Bearer ${credential}` }),
      url: `https://example.test/${credential}`,
    });
    const direct = new PermitApiError('Request failed', raw);
    const { permit, lines } = fixture({
      token: credential,
      apiUrl: `${await startApi({ detail: 'Unavailable' })}/${credential}`,
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    for (const value of [...lines, ...representations(error), ...representations(direct)]) {
      expect(value).not.toContain('opaque-credential-suffix');
    }
  });

  for (const operation of ['REST', 'OPA']) {
    for (const status of [PRIVATE, NUMBER]) {
      it(`omits a fake private ${typeof status} status from ${operation} diagnostics`, async () => {
        const caller = axios.create({
          adapter: async (config) => {
            const response = {
              status: 503,
              statusText: 'Unavailable',
              headers: {},
              config,
              data: {},
            };
            Reflect.set(response, 'status', status);
            if (operation === 'REST') {
              throw new AxiosError(
                'Request failed',
                'ERR_BAD_RESPONSE',
                config,
                undefined,
                response,
              );
            }
            return response;
          },
        });
        const { permit, lines } = fixture({
          apiContext: initializedContext(),
          axiosInstance: caller,
          opaAxiosInstance: caller,
        });
        const error = await rejectionOf(
          operation === 'REST'
            ? permit.api.users.create({ ...user, attributes: { note: PRIVATE, number: NUMBER } })
            : permit.check(user, 'read', 'doc', { number: NUMBER }, { useOpa: true }),
        );
        expect(error).toBeInstanceOf(operation === 'REST' ? PermitApiError : PermitPDPStatusError);
        assertSafe([...lines, ...representations(error)]);
        if (error instanceof PermitApiError) expect(error.status).toBeUndefined();
        if (error instanceof PermitPDPStatusError) expect(error.statusCode).toBeUndefined();
      });
    }
  }

  for (const status of [PRIVATE, NUMBER, 200]) {
    it(`logs safe resolved REST statuses (${typeof status})`, async () => {
      const body = { key: 'user-1', attributes: { note: PRIVATE } };
      const { permit, lines } = fixture({
        apiContext: initializedContext(),
        axiosInstance: axios.create({
          adapter: async (config) => {
            const response = { config, status: 200, statusText: 'OK', headers: {}, data: body };
            Reflect.set(response, 'status', status);
            return response;
          },
        }),
      });
      expect(await permit.api.users.get('user-1')).toEqual(body);
      assertSafe(lines);
      if (status === 200) expect(lines.join('')).toContain('200');
    });
  }

  for (const [kind, credential, spelling] of [
    ['lowercase escapes', 'opaque:credential/with-space', 'opaque%3acredential%2fwith-space'],
    ['partial encoding', 'OPAQUE_CREDENTIAL', '%4fPAQUE_CREDENTIAL'],
    ['malformed suffix', 'OPAQUE_CREDENTIAL', '%4fPAQUE_CREDENTIAL/%zz'],
    ['invalid Unicode suffix', 'OPAQUE_CREDENTIAL', '%4fPAQUE_CREDENTIAL/%ED%A0%80'],
    ['Unicode escapes', 'opaque-雪', 'opaque-%e9%9b%aa'],
  ] as const) {
    it(`redacts ${kind} of known credentials before URL normalization and logging`, async () => {
      const raw = new AxiosError('Request failed', 'ECONNRESET', {
        headers: new AxiosHeaders({ Authorization: `Bearer ${credential}` }),
        url: `https://example.test/${spelling}`,
      });
      const direct = new PermitApiError('Request failed', raw);
      const { permit, lines } = fixture({
        token: credential,
        apiUrl: `${await startApi({ detail: 'Unavailable' })}/${spelling}`,
      });
      const error = await rejectionOf(permit.api.users.get('user-1'));
      for (const value of [...lines, ...representations(error), ...representations(direct)]) {
        expect(value).not.toContain(credential);
        expect(value).not.toContain(spelling);
      }
      expect(direct.originalError.config?.url).toBe('[REDACTED]');
      expect(raw.config?.url).toBe(`https://example.test/${spelling}`);
    });
  }

  for (const source of ['API response', 'ordinary caller failure']) {
    it(`redacts JSON-escaped private values in an ${source}`, async () => {
      const secret = 'json-private-canary\\path"quoted\nline\uD800';
      const escaped = JSON.stringify(secret).slice(1, -1);
      const raw = new Error(`Caller rejected ${escaped}`);
      const options =
        source === 'API response'
          ? { apiUrl: await startApi({ message: `API rejected ${escaped}` }) }
          : {
              apiContext: initializedContext(),
              axiosInstance: axios.create({
                adapter: async () => {
                  throw raw;
                },
              }),
            };
      const { permit, lines } = fixture(options);
      const error = await rejectionOf(
        permit.api.users.create({ key: 'user-1', attributes: { note: secret } }),
      );
      expect(error).toBeInstanceOf(PermitApiError);
      for (const value of [error.message, ...lines, ...representations(error)]) {
        expect(value).not.toContain(secret);
        expect(value).not.toContain(escaped);
      }
      expect(raw.message).toBe(`Caller rejected ${escaped}`);
    });
  }

  it('retains a named safe scope failure and status', async () => {
    const { permit, lines } = fixture({
      apiUrl: await startApi({ detail: 'Scope unavailable', attributes: { note: PRIVATE } }, true),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitContextError);
    expect(error.name).toBe('PermitContextError');
    expect(error.message).toContain('Scope unavailable');
    expect(error).toMatchObject({ status: 503, cause: { status: 503 } });
    assertSafe([...lines, ...representations(error)]);
  });

  it('bounds/sanitizes request, response, URL, cause, logs; transport errors intact', async () => {
    const raw = new AxiosError(
      'failed',
      CODE,
      {
        headers: new AxiosHeaders({ Authorization: `Bearer ${TOKEN}`, 'X-Custom': CUSTOM }),
        method: 'post',
        url: `https://name:${URL_SECRET}@example.test/users?api_key=${TOKEN}#${PRIVATE}`,
        params: { private: PRIVATE },
        data: JSON.stringify({ ...user, privateNumber: NUMBER, privateCode: CODE }),
      },
      { raw: TOKEN },
    );
    raw.response = {
      status: 503,
      statusText: PRIVATE,
      config: raw.config!,
      headers: new AxiosHeaders({ 'Set-Cookie': COOKIE, 'X-Private': PRIVATE }),
      data: {
        message: `Failed for ${PRIVATE} ${TOKEN} ${NUMBER} ${CODE}`,
        attributes: { note: PRIVATE },
        huge: 'x'.repeat(100_000),
      },
    };
    raw.cause = Object.assign(new Error(TOKEN), { private: PRIVATE });
    const { permit, lines } = fixture({
      axiosInstance: axios.create({
        adapter: async (config) => {
          if (config.url?.includes('/api-key/scope')) {
            return {
              config,
              status: 200,
              statusText: 'OK',
              headers: {},
              data: { organization_id: 'org', project_id: 'proj', environment_id: 'env' },
            };
          }
          throw raw;
        },
      }),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    assert(error instanceof PermitApiError);
    expect(error.code).toBeUndefined();
    // The oversized omitted response cannot be inspected completely, so all text fails closed.
    expect(error.originalError.config?.url).toBe('[REDACTED]');
    assertSafe([...lines, ...representations(error)]);
    expect(JSON.stringify(error).length).toBeLessThan(10_000);
    expect(inspect(raw, { depth: Infinity })).toContain(TOKEN);
  });

  it('removes credentials from callback URLs inside server error descriptions', async () => {
    const address = `https://name:${URL_SECRET}@example.test/retry?token=${CUSTOM}#${PRIVATE}`;
    const { permit, lines } = fixture({
      apiUrl: await startApi({ detail: `Upstream callback failed at ${address}` }),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error.message).toContain('https://example.test/retry');
    assertSafe([...lines, ...representations(error)]);
  });

  it('sanitizes the exported REST error constructor against opaque header, numeric secrets', () => {
    const raw = new AxiosError('Opaque failure', 'ECONNRESET', {
      headers: new AxiosHeaders({ 'X-Custom': CUSTOM }),
      data: { privateNumber: NUMBER, privateCode: CODE },
    });
    const error = new PermitApiError(`Failed for ${CUSTOM} ${NUMBER} ${CODE}`, raw);
    assertSafe(representations(error));
    expect(error.code).toBe('ECONNRESET');
    expect(error.originalError).not.toBe(raw);
  });

  it('sanitizes direct Axios causes on exported context errors', () => {
    const raw = new AxiosError(`Transport failed for ${CUSTOM} ${NUMBER}`, 'ECONNRESET', {
      headers: new AxiosHeaders({ 'X-Custom': CUSTOM }),
      data: { privateNumber: NUMBER },
    });
    const error = new PermitContextError('Scope request failed', { cause: raw });
    expect(error.code).toBe('ECONNRESET');
    expect(error.cause).not.toBe(raw);
    assertSafe(representations(error));
  });

  for (const Constructor of [
    PermitError,
    PermitContextError,
    PermitContextChangeError,
    PermitConnectionError,
  ]) {
    it(`sanitizes the ${Constructor.name} constructor message against raw cause secrets`, () => {
      const raw = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
        headers: new AxiosHeaders({ 'X-Custom': CUSTOM }),
        data: { privateNumber: NUMBER },
      });
      raw.response = {
        status: 503,
        statusText: 'Unavailable',
        config: raw.config!,
        headers: {},
        data: { detail: 'Upstream unavailable' },
      };
      const error = new Constructor(`Operation rejected ${CUSTOM} ${NUMBER}`, { cause: raw });
      expect(error.name).toBe(Constructor.name);
      expect(error.message).toContain('Operation rejected');
      expect(error.cause).toMatchObject({ status: 503, code: 'ERR_BAD_RESPONSE' });
      expect(error.cause).not.toBe(raw);
      assertSafe(representations(error));
      expect(raw.config?.headers['X-Custom']).toBe(CUSTOM);
      expect(raw.config?.data).toEqual({ privateNumber: NUMBER });
    });
  }

  it('sanitizes and bounds the PDP status error message and body against raw cause secrets', () => {
    const raw = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
      headers: new AxiosHeaders({ 'X-Custom': CUSTOM }),
      data: { privateNumber: NUMBER },
    });
    const body = {
      message: `Operation rejected ${CUSTOM} ${NUMBER}`,
      detail: NUMBER,
      errors: Array.from({ length: 100 }, () => ({ msg: `${CUSTOM} ${'x'.repeat(9000)}` })),
      attributes: { note: PRIVATE },
    };
    const error = new PermitPDPStatusError(body.message, 503, body, { cause: raw });
    expect(error.name).toBe('PermitPDPStatusError');
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe('ERR_BAD_RESPONSE');
    expect(error.cause).not.toBe(raw);
    expect(error.responseBody).toMatchObject({ detail: '[REDACTED]' });
    expect(JSON.stringify(error.responseBody).length).toBeLessThan(4000);
    assertSafe(representations(error));
    expect(body.detail).toBe(NUMBER);
    expect(raw.config?.headers['X-Custom']).toBe(CUSTOM);
  });

  it('fails closed on huge or deep private requests and bounds response descriptions', async () => {
    let attributes: unknown = PRIVATE;
    for (let depth = 0; depth < 20; depth++) attributes = { nested: attributes };
    const raw = new AxiosError('failure', 'ERR_BAD_RESPONSE', {
      headers: new AxiosHeaders(),
      data: { attributes },
    });
    raw.response = {
      status: 500,
      statusText: 'failed',
      headers: {},
      config: raw.config!,
      data: {
        message: `Failure for ${PRIVATE}`,
        detail: Array.from({ length: 1000 }, () => ({ msg: 'x'.repeat(20_000), input: PRIVATE })),
      },
    };
    const error = new PermitApiError(`Failure for ${PRIVATE}`, raw);
    assertSafe(representations(error));
    expect(JSON.stringify(error.response?.data).length).toBeLessThan(4000);
    expect(error.status).toBe(500);
    const oversized = new PermitApiError(
      `Failure for ${PRIVATE}`,
      new AxiosError('failure', 'ERR_BAD_RESPONSE', {
        headers: new AxiosHeaders(),
        data: `${'x'.repeat(70_000)}${PRIVATE}`,
      }),
    );
    assertSafe(representations(oversized));
  });

  it('redacts private response fields even when they were not part of the request', async () => {
    const { permit, lines } = fixture({
      apiUrl: await startApi({
        message: `Unexpected private value ${PRIVATE} ${NUMBER}`,
        email: PRIVATE,
        attributes: { privateNumber: NUMBER },
      }),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    assertSafe([...lines, ...representations(error)]);
    expect(error).toMatchObject({
      response: { data: { message: expect.stringContaining('[REDACTED]') } },
    });
  });

  it('redacts scalar numeric descriptions, tolerates unpaired Unicode in attributes', async () => {
    const apiUrl = await startApi({ detail: NUMBER, message: 'Request rejected' });
    const { permit, lines } = fixture({ apiUrl });
    const error = await rejectionOf(
      permit.api.users.create({
        key: 'user-1',
        attributes: { privateNumber: NUMBER, unicode: '\uD800' },
      }),
    );
    expect(error).toBeInstanceOf(PermitApiError);
    expect(error).toMatchObject({ status: 503, response: { data: { detail: '[REDACTED]' } } });
    assertSafe([...lines, ...representations(error)]);
    expect(error.message).toBe('Request rejected');
  });

  it('bounds long descriptions and validation arrays on all public error projections', async () => {
    const { permit, lines } = fixture({
      apiUrl: await startApi({
        message: 'x'.repeat(40_000),
        detail: Array.from({ length: 100 }, () => ({ msg: 'y'.repeat(9000) })),
      }),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error).toBeInstanceOf(PermitApiError);
    assert(error instanceof PermitApiError);
    expect(error.message.length).toBeLessThan(1100);
    expect(JSON.stringify(error.response?.data).length).toBeLessThan(4000);
    for (const value of [...lines, ...representations(error)]) {
      expect(value.length).toBeLessThan(30_000);
    }
  });

  for (const json of [true, false]) {
    const format = json ? 'JSON' : 'pretty';
    it(`captures safe ${format} output on a real REST failure with echoed inputs`, async () => {
      const apiUrl = await startApi({
        message: `Invalid user ${PRIVATE} ${NUMBER} ${TOKEN}`,
        email: PRIVATE,
        attributes: { privateNumber: NUMBER },
      });
      const { permit, lines } = fixture({ apiUrl }, json);
      const error = await rejectionOf(
        permit.api.users.create({
          key: 'user-1',
          email: PRIVATE,
          attributes: { privateNumber: NUMBER },
        }),
      );
      assertSafe([...lines, ...representations(error)]);
      expect(lines.join('')).toContain('Permit REST API request failed');
      if (json) expect(lines.some((line) => JSON.parse(line).operation === 'REST')).toBe(true);
      else expect(lines.join('')).toContain('ERROR');
    });

    it(`omits identity and permission attributes from successful ${format} PDP logs`, async () => {
      const pdp = await startApi(
        {
          tenant: {
            permissions: ['read'],
            resource: {
              type: 'doc',
              key: 'one',
              attributes: { privateNumber: NUMBER, note: PRIVATE },
            },
          },
        },
        false,
        200,
      );
      const { permit, lines } = fixture({ pdp }, json);
      const permissions = await permit.getUserPermissions(user);
      expect(permissions).toMatchObject({
        tenant: { resource: { attributes: { note: PRIVATE } } },
      });
      assertSafe(lines);
      expect(lines.join('')).toContain('permit.getUserPermissions() succeeded');
    });
  }

  it('keeps terminal escape sequences in a PDP reply out of pretty logs', async () => {
    // JSON does not escape U+0080 to U+009F. U+009B is the one-character form of ESC [.
    const message = 'bad\u001B[2J\u0007\u009B31m\u0080\u009Frequest';
    const pdp = await startApi({ message }, false, 422);
    const { permit, lines } = fixture({ pdp }, false);
    const error = await rejectionOf(permit.check('user-1', 'read', 'doc'));
    const output = lines.join('');
    expect(output).toContain('caused by: AxiosError: bad [2J  31m  request');
    expect(output).toContain('"message": "bad [2J  31m  request');
    expect(output.replaceAll('\n', '')).not.toMatch(/\p{Cc}/u);
    expect(error.message).not.toMatch(/\p{Cc}/u);
  });

  it('redacts credentials from HTTP retry logs and keeps transport error identity', async () => {
    const { logger, lines } = fixture({});
    const raw = new AxiosError('failure', 'ECONNRESET');
    const caller = axios.create({
      adapter: async () => {
        throw raw;
      },
      headers: { 'X-Custom': CUSTOM },
    });
    const transport = createOwnedTransport({
      caller,
      logger,
      name: 'API',
      retry: resolveRetryConfig({ maxRetries: 1, retryDelay: 0 }),
    });
    await expect(
      transport.get(`https://name:${URL_SECRET}@example.test/${CUSTOM}?token=${TOKEN}#${PRIVATE}`),
    ).rejects.toBe(raw);
    assertSafe(lines);
    expect(lines.join('')).toContain('retry 1/1');
  });

  for (const status of [200, 201]) {
    for (const useOpa of [true, false]) {
      const server = useOpa ? 'OPA' : 'PDP';
      it(`redacts echoed private inputs in resolved ${status} ${server} responses`, async () => {
        const transport = axios.create({
          adapter: async (config) => ({
            config,
            status,
            statusText: 'OK',
            headers: {},
            data: { detail: `Rejected ${PRIVATE} ${NUMBER}` },
          }),
        });
        const { permit, lines } = fixture({
          pdp: await startApi({ detail: `Rejected ${PRIVATE} ${NUMBER}` }, false, status),
          opaAxiosInstance: transport,
        });
        const error = await rejectionOf(
          permit.check(user, 'read', 'doc:one', { privateNumber: NUMBER }, { useOpa }),
        );
        expect(error).toMatchObject({
          name: 'PermitPDPStatusError',
          statusCode: status,
          cause: { status },
        });
        assertSafe([...lines, ...representations(error)]);
        expect(error).toMatchObject({
          responseBody: { detail: expect.stringContaining('[REDACTED]') },
        });
      });
    }
  }

  for (const operation of [
    'check',
    'bulkCheck',
    'getUserPermissions',
    'checkAllTenants',
  ] as const) {
    it(`redacts identity, bodies and credential URLs for PDP ${operation}`, async () => {
      const pdp = await startApi({ detail: 'PDP unavailable', attributes: { note: PRIVATE } });
      const { permit, lines } = fixture({
        pdp: pdp.replace('http://', `http://name:${URL_SECRET}@`),
      });
      const call = {
        check: () =>
          permit.check(user, 'read', { type: 'doc', key: 'one', attributes: { note: PRIVATE } }),
        bulkCheck: () => permit.bulkCheck([{ user, action: 'read', resource: 'doc:one' }]),
        getUserPermissions: () => permit.getUserPermissions(user),
        checkAllTenants: () => permit.checkAllTenants(user, 'read', 'doc:one'),
      };
      const error = await rejectionOf(call[operation]());
      expect(error).toBeInstanceOf(PermitConnectionError);
      assertSafe([...lines, ...representations(error)]);
    });
  }
});

/** The headers as a plain object, so that a test can compare them without their class. */
function headerValues(headers: object | undefined) {
  return Object.fromEntries(Object.entries(headers ?? {}));
}

describe('PER-16565: short credentials and each redaction layer', () => {
  const echo = 'user alice in tenant east has no role admin (pin 4321); ask an administrator';
  const redacted =
    'user [REDACTED] in tenant [REDACTED] has no role [REDACTED] (pin [REDACTED]); ' +
    'ask an administrator';
  const subject = { key: 'alice', attributes: { role: 'admin', pin: '4321' } };
  const resource = { type: 'document', key: 'one', tenant: 'east' };
  const SHORT = /\b(?:alice|east|admin|4321|svc|hunter2|pxu|pw9|usr|pw12|k3y-77)\b/u;

  function assertShortValuesHidden(values: string[]): void {
    for (const value of values) {
      expect(value).not.toMatch(SHORT);
      expect(value).not.toContain('k3y-77');
    }
  }

  it('redacts short request values a PDP 400 echoes, keeping words that contain them', async () => {
    const { permit, lines } = fixture({ pdp: await startApi({ detail: echo }, false, 400) });
    const error = await rejectionOf(permit.check(subject, 'read', resource));
    assert(error instanceof PermitPDPStatusError);
    expect(error.statusCode).toBe(400);
    expect(error.responseBody).toEqual({ detail: redacted });
    expect(error.cause).toMatchObject({ message: redacted });
    assertShortValuesHidden([...lines, ...representations(error)]);
  });

  it('redacts a short caller-header credential an OPA 400 echoes, even inside words', async () => {
    const detail = `key k3y-77 (k3y-77v2) rejected: ${echo}`;
    const expected = `key [REDACTED] ([REDACTED]v2) rejected: ${redacted}`;
    const { permit, lines } = fixture({
      opaAxiosInstance: axios.create({
        headers: { 'X-Api-Key': 'k3y-77' },
        adapter: async (config) => ({
          config,
          status: 400,
          statusText: 'Bad Request',
          headers: {},
          data: { detail },
        }),
      }),
    });
    const error = await rejectionOf(permit.check(subject, 'read', resource, {}, { useOpa: true }));
    assert(error instanceof PermitPDPStatusError);
    expect(error.responseBody).toEqual({ detail: expected });
    expect(error.cause).toMatchObject({ message: expected });
    assertShortValuesHidden([...lines, ...representations(error)]);
  });

  it('redacts a short caller-header credential and short values a REST 400 echoes', async () => {
    const message = `key k3y-77 (k3y-77v2) rejected: ${echo}`;
    const expected = `key [REDACTED] ([REDACTED]v2) rejected: ${redacted}`;
    const { permit, lines } = fixture({
      apiUrl: await startApi({ message }, false, 400),
      axiosInstance: axios.create({ headers: { 'X-Api-Key': 'k3y-77' } }),
    });
    const error = await rejectionOf(
      permit.api.users.create({
        key: 'alice',
        attributes: { role: 'admin', pin: '4321', team: 'east' },
      }),
    );
    assert(error instanceof PermitApiError);
    expect(error.status).toBe(400);
    expect(error.message).toBe(expected);
    expect(error.response?.data).toEqual({ message: expected });
    expect(error.cause).toMatchObject({ message: expected });
    assertShortValuesHidden([...lines, ...representations(error)]);
  });

  // A supplied instance's default Basic auth, proxy auth and params, which a server or proxy may
  // echo.
  const callerAuth = {
    auth: { username: 'svc', password: 'hunter2' },
    proxy: { host: 'proxy.example', port: 3128, auth: { username: 'pxu', password: 'pw9' } },
    params: { api_key: 'k3y-77' },
  };
  const authEcho = `auth svc/hunter2 (svcs) via pxu:pw9 key k3y-77v2 rejected: ${echo}`;
  const hiddenAuth = 'auth [REDACTED]/[REDACTED] ([REDACTED]s) via [REDACTED]:[REDACTED]';
  const authRedacted = `${hiddenAuth} key [REDACTED]v2 rejected: ${redacted}`;
  function rejectingCaller(data: unknown) {
    return axios.create({
      ...callerAuth,
      adapter: async (config) => {
        const response = { config, status: 400, statusText: 'Bad Request', headers: {}, data };
        throw new AxiosError('Bad Request', 'ERR_BAD_REQUEST', config, undefined, response);
      },
    });
  }

  it('redacts a REST caller default auth and params from errors and logs', async () => {
    const { permit, lines } = fixture({
      apiContext: initializedContext(),
      axiosInstance: rejectingCaller({ message: authEcho }),
    });
    const error = await rejectionOf(
      permit.api.users.create({
        key: 'alice',
        attributes: { role: 'admin', pin: '4321', team: 'east' },
      }),
    );
    assert(error instanceof PermitApiError);
    expect(error.status).toBe(400);
    expect(error.message).toBe(authRedacted);
    expect(error.response?.data).toEqual({ message: authRedacted });
    expect(error.originalError.message).toBe(authRedacted);
    expect(error.cause).toMatchObject({ message: authRedacted });
    expect(lines.join('')).toContain(authRedacted);
    assertShortValuesHidden([...lines, ...representations(error)]);
  });

  it.each([
    ['an OPA', 'opaAxiosInstance', true],
    ['a PDP', 'pdpAxiosInstance', false],
  ])(
    'redacts %s caller default auth and params from errors and logs',
    async (_, option, useOpa) => {
      const { permit, lines } = fixture({ [option]: rejectingCaller({ detail: authEcho }) });
      const error = await rejectionOf(permit.check(subject, 'read', resource, {}, { useOpa }));
      assert(error instanceof PermitPDPStatusError);
      expect(error.statusCode).toBe(400);
      expect(error.responseBody).toEqual({ detail: authRedacted });
      expect(error.cause).toMatchObject({ message: authRedacted });
      expect(lines.join('')).toContain(authRedacted);
      assertShortValuesHidden([...lines, ...representations(error)]);
    },
  );

  // The caller's request resolves here, so the SDK builds the error from the response.
  it.each([
    ['an accepted 400', 400, callerAuth.params],
    ['an accepted 400 and URLSearchParams', 400, new URLSearchParams(callerAuth.params)],
    ['a 200 with an unexpected body', 200, callerAuth.params],
    ['a 200 and URLSearchParams', 200, new URLSearchParams(callerAuth.params)],
  ])('redacts OPA caller default auth and params from %s', async (_case, status, params) => {
    const opaAxiosInstance = axios.create({
      ...callerAuth,
      params,
      adapter: async (config) => ({
        config,
        status,
        statusText: '',
        headers: {},
        data: { detail: authEcho },
      }),
    });
    const { permit, lines } = fixture({ opaAxiosInstance });
    const error = await rejectionOf(permit.check(subject, 'read', resource, {}, { useOpa: true }));
    assert(error instanceof PermitPDPStatusError);
    expect(error.statusCode).toBe(status);
    expect(error.responseBody).toEqual({ detail: authRedacted });
    expect(error.cause).toMatchObject({ message: authRedacted });
    expect(lines.join('')).toContain(authRedacted);
    assertShortValuesHidden([...lines, ...representations(error)]);
  });

  it('redacts short Basic credentials and URL user info in the exported constructors', () => {
    const raw = new AxiosError('Request failed', 'ERR_BAD_REQUEST', {
      auth: { username: 'svc', password: 'hunter2' },
      headers: new AxiosHeaders({ 'X-Api-Key': 'k3y-77' }),
      url: 'https://usr:pw12@example.test/users',
      data: JSON.stringify({ ...subject, tenant: 'east' }),
    });
    const detail = `auth svc/hunter2 (usr:pw12) key k3y-77: ${echo}`;
    const redactedAuth = 'auth [REDACTED]/[REDACTED] ([REDACTED]:[REDACTED])';
    const expected = `${redactedAuth} key [REDACTED]: ${redacted}`;
    raw.response = {
      status: 400,
      statusText: 'Bad Request',
      headers: {},
      config: raw.config!,
      data: { detail },
    };
    const apiError = new PermitApiError('', raw);
    expect(apiError.message).toBe(expected);
    expect(apiError.response?.data).toEqual({ detail: expected });
    const pdpError = new PermitPDPStatusError(detail, 400, raw.response.data, { cause: raw });
    expect(pdpError.message).toBe(expected);
    expect(pdpError.responseBody).toEqual({ detail: expected });
    assertShortValuesHidden([...representations(apiError), ...representations(pdpError)]);
    expect(raw.config?.auth).toEqual({ username: 'svc', password: 'hunter2' });
  });

  it('keeps FastAPI validation messages readable around the loc, ctx and type fields', () => {
    const raw = new AxiosError('Request failed', 'ERR_BAD_REQUEST', {
      headers: new AxiosHeaders({ 'Content-Type': 'application/json' }),
      data: JSON.stringify({ key: '', email: 'x' }),
    });
    raw.response = {
      status: 422,
      statusText: 'Unprocessable Entity',
      config: raw.config!,
      headers: new AxiosHeaders({ server: 'uvicorn', vary: 'Origin' }),
      data: {
        detail: [
          {
            type: 'string_too_short',
            loc: ['body', 'key'],
            msg: 'String should have at least 1 character',
            input: '',
            ctx: { min_length: 1 },
          },
          { type: 'value_error', loc: ['body', 'email'], msg: 'Value error, email is not valid' },
          // Pydantic v1 shape.
          {
            loc: ['body', 'email'],
            msg: 'value is not a valid email address',
            type: 'value_error.email',
          },
        ],
      },
    };
    expect(new PermitApiError('', raw).message).toBe(
      'String should have at least 1 character; Value error, email is not valid; ' +
        'value is not a valid email address',
    );
  });

  it('scrubs unknown bearer, basic, permit key and credential pairs a server sends', async () => {
    const secrets = [
      'otherBearerValue99',
      'b3RoZXI6c2VjcmV0',
      'permit_key_otherEnvironmentKey',
      'apiKeyValue1',
      'tokenValue2',
      'passwordValue3',
      'secretValue4',
    ];
    const { permit, lines } = fixture({
      apiUrl: await startApi({
        message:
          'Rejected Bearer otherBearerValue99, Basic b3RoZXI6c2VjcmV0 and ' +
          'permit_key_otherEnvironmentKey; api_key=apiKeyValue1 token: tokenValue2 ' +
          'password=passwordValue3 secret=secretValue4',
      }),
    });
    const error = await rejectionOf(permit.api.users.get('user-1'));
    expect(error.message).toBe(
      'Rejected [REDACTED], [REDACTED] and [REDACTED]; ' +
        '[REDACTED] [REDACTED] [REDACTED] [REDACTED]',
    );
    for (const value of [...lines, ...representations(error)]) {
      for (const secret of secrets) expect(value).not.toContain(secret);
    }
  });

  it('shows allowlisted header values and redacts each other header value as one marker', () => {
    const raw = new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
      headers: new AxiosHeaders({
        'Content-Type': 'application/json',
        // checkAllTenants() sends it; were it a credential, every "node" would be redacted.
        'X-Permit-Sdk-Language': 'node',
        'X-Custom': 'abc123',
        'X-Multi': ['ab12', 'cd34'],
      }),
    });
    raw.response = {
      status: 503,
      statusText: 'Unavailable',
      config: raw.config!,
      headers: new AxiosHeaders({
        'Content-Type': 'application/json',
        'Retry-After': '5',
        'X-Private': 'xyz789',
        'Set-Cookie': ['sid=a1', 'tk=b2'],
      }),
      data: {},
    };
    const error = new PermitApiError('Request failed', raw);
    expect(headerValues(error.originalError.config?.headers)).toEqual({
      'Content-Type': 'application/json',
      'X-Permit-Sdk-Language': 'node',
      'X-Custom': '[REDACTED]',
      'X-Multi': '[REDACTED]',
    });
    expect(headerValues(error.response?.headers)).toEqual({
      'Content-Type': 'application/json',
      'Retry-After': '5',
      'X-Private': '[REDACTED]',
      'Set-Cookie': '[REDACTED]',
    });
    for (const value of representations(error)) {
      for (const secret of ['abc123', 'ab12', 'cd34', 'xyz789', 'sid=a1', 'tk=b2']) {
        expect(value).not.toContain(secret);
      }
    }
  });

  for (const [name, url, sent, shown] of [
    [
      'keeps one that repeats a short request value, such as a page size',
      '/v2/users?page=1&per_page=100&search=type',
      { 'content-type': 'application/json', 'content-length': '100', 'retry-after': '1' },
      { 'content-type': 'application/json', 'content-length': '100', 'retry-after': '1' },
    ],
    [
      'removes a short credential and a longer request value from it',
      '/v2/users?search=private-note',
      { 'Content-Type': 'text/xk3y-77', 'Retry-After': 'private-note', 'X-k3y-77': 'left out' },
      { 'Content-Type': 'text/x[REDACTED]', 'Retry-After': '[REDACTED]' },
    ],
  ] as const) {
    it(`shows an allowlisted response header and ${name}`, () => {
      const raw = new AxiosError('Request failed', 'ERR_BAD_REQUEST', {
        url,
        headers: new AxiosHeaders({ 'X-Api-Key': 'k3y-77' }),
      });
      raw.response = {
        status: 429,
        statusText: 'Too Many Requests',
        config: raw.config!,
        headers: new AxiosHeaders(sent),
        data: {},
      };
      const error = new PermitApiError('Request failed', raw);
      expect(headerValues(error.response?.headers)).toEqual(shown);
    });
  }
});
