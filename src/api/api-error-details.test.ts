import { createServer } from 'node:http';

import { AxiosError, AxiosHeaders } from 'axios';
import pino from 'pino';

import {
  ApiContext,
  ApiErrorCode,
  type ApiValidationIssue,
  type FormattedAxiosError,
  Permit,
  PermitApiError,
} from '#src/index';
import { LoggerFactory } from '#src/logger';
import { expectRenderingsExclude, pinoLine } from '#src/tests/helpers/error-renderings';
import { rejectionOf } from '#src/tests/helpers/rejection';

const TOKEN = 'permit_key_error_details_canary';
const ERROR_ID = '5f0c1b7e9a3d4c62b8e1f7a2d3c4b5a6';
const SUPPORT_LINK = 'https://support.example/help';
const PERSON = 'another-person@example.com';
const DUPLICATE = {
  id: ERROR_ID,
  title: 'This object already exists',
  support_link: SUPPORT_LINK,
  error_code: 'DUPLICATE_ENTITY',
  message: 'An object with the same unique fields exists.',
  additional_info: { duplicate_fields: ['tenant', 'email'], owner: { email: PERSON }, count: 2 },
};

/** Runs a call against an API that answers it with the status and body, and returns its error. */
async function failureOf(
  run: (permit: Permit) => Promise<unknown>,
  body: unknown,
  status = 409,
  requestId = ERROR_ID,
): Promise<{ error: PermitApiError; logs: string }> {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
    response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: (line: string) => lines.push(line) });
  vi.spyOn(LoggerFactory, 'createLogger').mockReturnValue(logger);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string');
  const apiContext = new ApiContext();
  apiContext._saveApiKeyAccessibleScope('org', 'proj', 'env');
  apiContext.setEnvironmentLevelContext('org', 'proj', 'env');
  const permit = new Permit({
    token: TOKEN,
    apiUrl: `http://127.0.0.1:${address.port}`,
    apiContext,
    retry: false,
  });
  const error = await rejectionOf(run(permit));
  assert(error instanceof PermitApiError);
  return { error, logs: lines.join('') };
}

const getUser = (permit: Permit) => permit.api.users.get('alice');
const createUser = (permit: Permit) =>
  permit.api.users.create({ key: 'alice', email: 'alice-private@example.com' });

/** The fields that only an API error body fills. */
function detailsOf(error: PermitApiError) {
  const { errorCode, errorId, title, supportLink, additionalInfo, validationErrors } = error;
  return { errorCode, errorId, title, supportLink, additionalInfo, validationErrors };
}
const NO_DETAILS = {
  errorCode: undefined,
  errorId: undefined,
  title: undefined,
  supportLink: undefined,
  additionalInfo: undefined,
  validationErrors: undefined,
};

/** What JSON.stringify() shows of an error. */
function jsonForm(error: PermitApiError): unknown {
  const text = JSON.stringify(error);
  return JSON.parse(text);
}

/** A failed request that was sent with `data` and answered with `body`. */
function rawFailure(body: unknown, data?: unknown, status = 409): AxiosError<unknown> {
  const config = {
    headers: new AxiosHeaders({ Authorization: `Bearer ${TOKEN}` }),
    url: 'https://api.example.com/v2/facts/proj/env/users',
    ...(data !== undefined && { data: JSON.stringify(data) }),
  };
  return new AxiosError<unknown>('Request failed', 'ERR_BAD_REQUEST', config, undefined, {
    data: body,
    status,
    statusText: '',
    headers: new AxiosHeaders(),
    config,
  });
}

describe('the error details of a PermitApiError', () => {
  it('are the fields of the API error body, next to the same code and status', async () => {
    const { error } = await failureOf(getUser, DUPLICATE);
    expect(detailsOf(error)).toEqual({
      errorCode: ApiErrorCode.DuplicateEntity,
      errorId: ERROR_ID,
      title: 'This object already exists',
      supportLink: SUPPORT_LINK,
      additionalInfo: DUPLICATE.additional_info,
      validationErrors: undefined,
    });
    expect(error).toMatchObject({
      name: 'PermitApiError',
      message: DUPLICATE.message,
      status: 409,
      code: 'ERR_BAD_REQUEST',
    });
    // The bounded response body is what 3.0 kept.
    const body = { message: DUPLICATE.message, error_code: 'DUPLICATE_ENTITY' };
    expect(error.response?.data).toEqual(body);
    expect(error.formattedAxiosError).toEqual<FormattedAxiosError>({
      code: 'ERR_BAD_REQUEST',
      message: DUPLICATE.message,
      error: body,
      status: 409,
    });
  });

  it('are undefined when the body does not have them', async () => {
    const body = { message: 'Missing', error_code: 'NOT_FOUND' };
    const codeOnly = new PermitApiError('', rawFailure(body, undefined, 404));
    expect(detailsOf(codeOnly)).toEqual({ ...NO_DETAILS, errorCode: 'NOT_FOUND' });

    const nulls = await failureOf(getUser, {
      ...DUPLICATE,
      support_link: null,
      additional_info: null,
    });
    expect(nulls.error.supportLink).toBeUndefined();
    expect(nulls.error.additionalInfo).toBeUndefined();
    expect(nulls.error.title).toBe(DUPLICATE.title);
  });

  it.each([
    ['a plain detail', { detail: 'Not Found' }],
    ['an object without an error code', { id: 'user-identity-1', title: 'Doctor', detail: 'No' }],
    ['fields of other types', { error_code: 409, id: 7, title: ['x'], detail: [{ loc: 'body' }] }],
    ['an HTML page', '<html>bad gateway</html>'],
    ['null', null],
  ])('are only the ID of the answer for a body that is %s', async (_name, body) => {
    const { error } = await failureOf(getUser, body, 502);
    expect(detailsOf(error)).toEqual({ ...NO_DETAILS, errorId: ERROR_ID });
    const withoutHeader = new PermitApiError('', rawFailure(body, undefined, 502));
    expect(detailsOf(withoutHeader)).toEqual(NO_DETAILS);
  });

  it.each([
    [404, { detail: 'Task not found' }, ApiErrorCode.NotFound],
    [404, { detail: 'Not found' }, ApiErrorCode.NotFound],
    [404, { detail: 'Not Found', path: '/v2/tasks' }, ApiErrorCode.NotFound],
    [409, { detail: 'Already exists' }, ApiErrorCode.DuplicateEntity],
    [409, { detail: 'Not Found' }, ApiErrorCode.DuplicateEntity],
    // The API's answer for a route that does not exist.
    [404, { detail: 'Not Found' }, undefined],
    [404, { detail: ['Task not found'] }, undefined],
    [404, 'Task not found', undefined],
    [400, { detail: 'Bad page' }, undefined],
  ])('have the error code of a %i answered with %j', async (status, body, errorCode) => {
    const { error, logs } = await failureOf(getUser, body, status);
    expect(detailsOf(error)).toEqual({ ...NO_DETAILS, errorCode, errorId: ERROR_ID });
    expect(error.status).toBe(status);
    expect(jsonForm(error)).toMatchObject({ errorId: ERROR_ID });
    expect(logs).toContain(ERROR_ID);
  });

  it('take the ID from the body first, then from the X-Request-ID response header', async () => {
    const other = 'other-request-id-0001';
    const both = await failureOf(getUser, DUPLICATE, 409, other);
    expect(both.error.errorId).toBe(ERROR_ID);
    for (const id of ['', null, 7]) {
      const { error } = await failureOf(getUser, { error_code: 'NOT_FOUND', id }, 404, other);
      expect(error.errorId).toBe(other);
    }
    const plain = await failureOf(getUser, { detail: 'No task', id: 'a-stored-object-id' }, 404);
    expect(plain.error.errorId).toBe(ERROR_ID);
    const empty = await failureOf(getUser, { detail: 'No task' }, 404, '');
    expect(empty.error.errorId).toBeUndefined();
  });

  it('are undefined without an answer', () => {
    const error = new PermitApiError('', new AxiosError('offline', 'ENOTFOUND'));
    expect(error.status).toBeUndefined();
    expect(detailsOf(error)).toEqual(NO_DETAILS);
    // A debugger reads the accessors of the prototype, which has no failure.
    expect(detailsOf(PermitApiError.prototype)).toEqual(NO_DETAILS);
  });

  it('leave an application free to set properties of the same names', () => {
    class AppError extends PermitApiError {
      public override name = 'AppError';
      public override readonly title = 'Application title';
    }
    const own = { title: 'Mine', additionalInfo: { mine: 1 }, errorCode: 'MINE' };
    const error = Object.assign(new PermitApiError('', rawFailure(DUPLICATE)), own);

    expect(error).toMatchObject(own);
    expect(jsonForm(error)).toMatchObject(own);
    expect(new AppError('', rawFailure(DUPLICATE)).title).toBe('Application title');
    expect(new PermitApiError('', rawFailure(DUPLICATE)).title).toBe(DUPLICATE.title);
  });

  it('are read by the exported constructor too', () => {
    const error = new PermitApiError('My message', rawFailure(DUPLICATE));
    expect(error).toMatchObject({ message: 'My message', errorId: ERROR_ID });
    expect(error.additionalInfo).toEqual(DUPLICATE.additional_info);
  });

  it('show the code, ID and link in JSON and logs, but no title or additional info', async () => {
    const title = 'A user named named-person@example.com already exists';
    const { error, logs } = await failureOf(getUser, { ...DUPLICATE, title });
    const shown = {
      errorCode: 'DUPLICATE_ENTITY',
      errorId: ERROR_ID,
      supportLink: SUPPORT_LINK,
    };
    expect(error.title).toBe(title);
    expect(jsonForm(error)).not.toHaveProperty('title');
    expect(jsonForm(error)).toMatchObject(shown);
    expect(JSON.parse(pinoLine(error)).err).toMatchObject(shown);
    const [record] = logs
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((line) => line.level === 50);
    expect(record.err).toMatchObject(shown);
    expect(error.additionalInfo).toMatchObject({ owner: { email: PERSON } });
    expect(jsonForm(error)).not.toHaveProperty('additionalInfo');
    expectRenderingsExclude(error, [PERSON, 'named-person@example.com', 'duplicate_fields']);
    expect(logs).not.toContain(PERSON);
    expect(logs).not.toContain('named-person@example.com');
    expect(logs).not.toContain('duplicate_fields');
  });
});

describe('the redaction of error details', () => {
  it('removes credentials and request values from the ID in the response header', async () => {
    const requestId = `alice-private@example.com/${TOKEN}/${ERROR_ID}`;
    const { error, logs } = await failureOf(createUser, { detail: 'No task' }, 404, requestId);
    expect(error.errorId).toBe(`[REDACTED]/[REDACTED]/${ERROR_ID}`);
    expect(logs).not.toContain(TOKEN);
    expect(logs).not.toContain('alice-private@example.com');
  });

  it('removes credentials and request values from every field', async () => {
    const email = 'alice-private@example.com';
    const { error, logs } = await failureOf(createUser, {
      id: `id-${TOKEN}`,
      title: `User alice with ${email} exists, says ${PERSON}`,
      support_link: `https://user:secret@support.example/${email}?token=${TOKEN}#part`,
      error_code: `CODE_${TOKEN}`,
      message: 'Refused',
      additional_info: {
        [email]: 'a request value as a key',
        email,
        key: 'alice',
        token: `Bearer ${TOKEN}`,
        other: PERSON,
        malice: 'stays',
      },
    });
    expect(detailsOf(error)).toEqual({
      errorCode: 'CODE_[REDACTED]',
      errorId: 'id-[REDACTED]',
      title: 'User [REDACTED] with [REDACTED] exists, says [REDACTED]',
      supportLink: expect.stringMatching(/^https:\/\/support\.example\//u),
      additionalInfo: {
        '[REDACTED]': 'a request value as a key',
        email: '[REDACTED]',
        key: '[REDACTED]',
        token: expect.stringContaining('[REDACTED]'),
        other: PERSON,
        malice: 'stays',
      },
      validationErrors: undefined,
    });
    const everything = JSON.stringify(detailsOf(error)) + logs;
    for (const secret of [TOKEN, email, 'secret@', '?token']) {
      expect(everything).not.toContain(secret);
    }
    expect(logs).not.toContain(PERSON);
  });

  it('keeps a known error code when the request is too large to redact', () => {
    const users = Array.from({ length: 600 }, (_, index) => ({ key: `distinct-user-${index}` }));
    const error = new PermitApiError('', rawFailure(DUPLICATE, users));
    expect(detailsOf(error)).toEqual({
      errorCode: 'DUPLICATE_ENTITY',
      errorId: '[REDACTED]',
      title: '[REDACTED]',
      supportLink: '[REDACTED]',
      additionalInfo: expect.not.stringContaining(PERSON),
      validationErrors: undefined,
    });
    expect(JSON.stringify(error.additionalInfo)).not.toContain(PERSON);
    const unknown = { ...DUPLICATE, error_code: 'NEWER_CODE' };
    expect(new PermitApiError('', rawFailure(unknown)).errorCode).toBe('NEWER_CODE');
    expect(new PermitApiError('', rawFailure(unknown, users)).errorCode).toBe('[REDACTED]');
  });

  it('bounds long texts and large additional info', () => {
    const info = {
      text: 'x'.repeat(1500),
      rows: Array.from({ length: 100 }, (_, index) => ({ row: index })),
      deep: { one: { two: { three: { four: { five: 'deep' } } } } },
    };
    const error = new PermitApiError('', rawFailure({ ...DUPLICATE, additional_info: info }));
    expect(error.additionalInfo).toMatchObject({ text: `${'x'.repeat(1024)} [truncated]` });
    expect(JSON.stringify(error.additionalInfo).length).toBeLessThan(3000);
  });

  it('withholds a text of more than 2048 characters as a whole, and keeps the others', () => {
    const long = 'x%41'.repeat(513);
    const body = {
      id: long,
      title: long,
      support_link: `https://support.example/${long}`,
      error_code: long,
      message: 'Refused',
      additional_info: { [long]: 1, text: long, short: 'stays' },
    };
    const error = new PermitApiError('', rawFailure(body));
    expect(detailsOf(error)).toEqual({
      errorCode: '[REDACTED]',
      errorId: '[REDACTED]',
      title: '[REDACTED]',
      supportLink: '[REDACTED]',
      additionalInfo: { '[REDACTED]': 1, text: '[REDACTED]', short: 'stays' },
      validationErrors: undefined,
    });
  });

  it('shows at most 2048 characters of one error, in the order of its fields', () => {
    const part = 'x'.repeat(600);
    const info = { [part]: part, next: part, last: 'stays' };
    const title = 't'.repeat(600);
    const body = { ...DUPLICATE, title, support_link: null, additional_info: info };
    const error = new PermitApiError('', rawFailure(body));
    // The ID has 32 characters, so 2048 - 32 - 3 * 600 = 216 are left for the rest.
    expect(error.errorId).toBe(ERROR_ID);
    expect(error.title).toBe(title);
    expect(error.additionalInfo).toEqual({ [part]: part, next: '[REDACTED]', last: 'stays' });
  });

  it('withholds the field names of additional info after its first 16 values', () => {
    const row = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
    const info = { first: row, second: row, third: row };
    const error = new PermitApiError('', rawFailure({ ...DUPLICATE, additional_info: info }));
    expect(error.additionalInfo).toEqual({
      first: row,
      second: { one: 1, two: 2, three: 3, four: 4, five: 5, '[REDACTED]': '[REDACTED]' },
      '[REDACTED]': '[REDACTED]',
    });
  });

  it('copies additional info as plain data, without running accessors', () => {
    const info = JSON.parse('{"__proto__": {"polluted": true}, "list": [1, null, false]}');
    const getter = vi.fn(() => PERSON);
    Object.defineProperty(info, 'computed', { enumerable: true, get: getter });
    const error = new PermitApiError('', rawFailure({ ...DUPLICATE, additional_info: info }));
    const copy = error.additionalInfo as Record<string, unknown>;
    expect(Object.keys(copy)).toEqual(['__proto__', 'list']);
    expect(copy['list']).toEqual([1, null, false]);
    expect(copy).not.toHaveProperty('polluted');
    expect(getter).not.toHaveBeenCalled();
  });

  it('removes request values from the details of an error thrown for two requests', () => {
    const raw = rawFailure({ ...DUPLICATE, title: 'User bob-the-second exists' }, { key: 'alice' });
    expect(new PermitApiError('', raw).title).toBe('User bob-the-second exists');
    raw.config = { headers: new AxiosHeaders(), data: JSON.stringify({ key: 'bob-the-second' }) };
    expect(new PermitApiError('', raw).title).not.toContain('bob-the-second');
  });
});

describe('the validation errors of a PermitApiError', () => {
  const input = 'refused-private-input';
  const detail = [
    {
      loc: ['body', 'operations', 1, 'email'],
      msg: 'value is not a valid email address',
      type: 'value_error.email',
      input,
      ctx: { reason: `${input} has no @-sign` },
    },
    { loc: ['query', 'page'], msg: 'Field required', type: 'missing', input: { secret: input } },
  ];

  it('say where each invalid field is, without the refused input', async () => {
    const { error, logs } = await failureOf(
      (permit) => permit.api.users.create({ key: 'alice', attributes: { rank: 1 } }),
      { detail },
      422,
    );
    expect(error.validationErrors).toEqual<ApiValidationIssue[]>([
      {
        loc: ['body', 'operations', 1, 'email'],
        msg: 'value is not a valid email address',
        type: 'value_error.email',
      },
      { loc: ['query', 'page'], msg: 'Field required', type: 'missing' },
    ]);
    const { validationErrors } = error;
    expect(detailsOf(error)).toEqual({ ...NO_DETAILS, errorId: ERROR_ID, validationErrors });
    expect(error).toMatchObject({
      status: 422,
      code: 'ERR_BAD_REQUEST',
      message: 'value is not a valid email address; Field required',
    });
    expect(JSON.stringify(error.validationErrors)).not.toContain(input);
    expect(jsonForm(error)).not.toHaveProperty('validationErrors');
    expectRenderingsExclude(error, [input, 'operations']);
    expect(logs).not.toContain(input);
    expect(logs).not.toContain('operations');
  });

  it('do not repeat the refused input, a request value or a credential in any part', () => {
    const body = {
      detail: [
        {
          loc: ['body', input, 'alice', TOKEN, 12_345_678, { odd: input }],
          msg: `${input} of alice is refused for ${TOKEN}`,
          type: `refused.${input}`,
          input,
        },
      ],
    };
    const error = new PermitApiError('', rawFailure(body, { key: 'alice', id: 12_345_678 }, 422));
    expect(error.validationErrors).toEqual([
      {
        loc: ['body', '[REDACTED]', '[REDACTED]', '[REDACTED]', '[REDACTED]', '[REDACTED]'],
        msg: '[REDACTED] of [REDACTED] is refused for [REDACTED]',
        type: 'refused.[REDACTED]',
      },
    ]);
  });

  const pattern = String.raw`^[A-Za-z0-9\-_]+$`;
  it.each([
    [`String should match pattern '${pattern}'`, { pattern }],
    ["Input should be 'userset' or 'resourceset'", { expected: "'userset' or 'resourceset'" }],
    [
      "value is not a valid enumeration member; permitted: 'resourceset', 'relationship'",
      { enum_values: ['resourceset', 'relationship'] },
    ],
    [
      "unexpected value; permitted: 'resourceset', 'relationship'",
      { given: input, permitted: ['resourceset', 'relationship'] },
    ],
  ])('keep the rule of the API in: %s', async (msg, ctx) => {
    const body = { detail: [{ loc: ['body', 'key'], msg, type: 'value_error', input, ctx }] };
    const { error } = await failureOf(
      (permit) => permit.api.users.create({ key: input }),
      body,
      422,
    );
    expect(error.validationErrors).toEqual([{ loc: ['body', 'key'], msg, type: 'value_error' }]);
    expect(error.message).toBe(msg);
  });

  it('show a rule without the request values and credentials in the same message', async () => {
    const email = 'alice-private@example.com';
    const rule = `should match pattern '${pattern}'`;
    const msg = `alice (${email}, ${TOKEN}) ${rule}`;
    const entry = { loc: ['body', 'key'], msg, type: 'value_error', ctx: { pattern } };
    const { error, logs } = await failureOf(createUser, { detail: [entry] }, 422);
    const shown = `[REDACTED] ([REDACTED], [REDACTED]) ${rule}`;
    expect(error.validationErrors?.[0]?.msg).toBe(shown);
    expect(error.message).toBe(shown);
    expectRenderingsExclude(error, [email, TOKEN]);
    for (const secret of [email, TOKEN]) expect(logs).not.toContain(secret);
  });

  it('remove a request value that equals a part of the rule', async () => {
    const expected = "'userset-kind' or 'resourceset-kind' or 'set'";
    const entry = { loc: ['body'], msg: `Use ${expected}`, type: 'enum', ctx: { expected } };
    const { error } = await failureOf(
      (permit) => permit.api.users.create({ key: 'resourceset-kind', first_name: 'set' }),
      { detail: [entry] },
      422,
    );
    const shown = "Use 'userset-kind' or '[REDACTED]' or '[REDACTED]'";
    expect(error.validationErrors?.[0]?.msg).toBe(shown);
    expect(error.message).toBe(shown);
  });

  it('do not repeat the refused input or the other context next to a rule', () => {
    const reason = 'a reason with stored data';
    const body = {
      detail: [
        {
          loc: ['body'],
          msg: `${input} (${reason}) should match pattern '${pattern}'`,
          type: 'value_error',
          // A refused object can have a field with the name of a rule.
          input: { pattern: input },
          ctx: { pattern, reason },
        },
      ],
    };
    const error = new PermitApiError('', rawFailure(body, undefined, 422));
    const shown = `[REDACTED] ([REDACTED]) should match pattern '${pattern}'`;
    expect(error.validationErrors?.[0]?.msg).toBe(shown);
    expect(error.message).toBe(shown);
  });

  it('are the only place where a ctx field holds a rule', () => {
    const body = { detail: `Refused for ${PERSON}`, ctx: { expected: PERSON } };
    const error = new PermitApiError('', rawFailure(body));
    expect(error.message).toBe('Refused for [REDACTED]');
  });

  it('are withheld when the context has an accessor, which is not run', () => {
    const getter = vi.fn(() => input);
    const ctx = Object.defineProperty({ pattern }, 'reason', { enumerable: true, get: getter });
    const body = { detail: [{ loc: ['body'], msg: 'Refused', type: 'value_error', ctx }] };
    const error = new PermitApiError('', rawFailure(body, undefined, 422));
    expect(error.validationErrors).toEqual([
      { loc: ['[REDACTED]'], msg: '[REDACTED]', type: '[REDACTED]' },
    ]);
    expect(error.message).toBe('[REDACTED]');
    expect(getter).not.toHaveBeenCalled();
  });

  it('show at most 2048 characters of locations, messages and types', () => {
    const users = Array.from({ length: 480 }, (_, index) => ({ key: `distinct-user-${index}` }));
    const part = 'x%41'.repeat(250);
    const entry = { loc: Array.from({ length: 32 }, () => part), msg: part, type: 'value_error' };
    const body = { detail: Array.from({ length: 8 }, () => entry) };
    const error = new PermitApiError('', rawFailure(body, users, 422));
    const withheld = Array.from({ length: 32 }, () => '[REDACTED]');
    // Two parts of 1000 characters and four types of 11 fit, and 4 characters are left.
    expect(error.validationErrors).toEqual([
      { loc: [part, part, ...withheld.slice(2)], msg: '[REDACTED]', type: 'value_error' },
      ...Array.from({ length: 7 }, (_, index) => ({
        loc: withheld,
        msg: '[REDACTED]',
        type: index < 3 ? 'value_error' : '[REDACTED]',
      })),
    ]);
  });

  it('are the first 8 of a longer list, still readable', () => {
    const long = Array.from({ length: 20 }, (_, index) => ({
      loc: ['body', 'operations', index, 'key'],
      msg: 'Field required',
      type: 'missing',
      input: { email: `person-${index}@example.com` },
    }));
    const error = new PermitApiError('', rawFailure({ detail: long }, undefined, 422));
    expect(error.validationErrors).toEqual(
      long.slice(0, 8).map(({ loc, msg, type }) => ({ loc, msg, type })),
    );
  });

  it('leave out an entry without a location, message or type', () => {
    const entries = [null, 'text', { loc: ['body'], msg: 'No type' }, { msg: 'x', type: 'y' }];
    const mixed = new PermitApiError('', rawFailure({ detail: [...entries, detail[1]] }));
    expect(mixed.validationErrors).toEqual([
      { loc: ['query', 'page'], msg: 'Field required', type: 'missing' },
    ]);
    expect(
      new PermitApiError('', rawFailure({ detail: entries })).validationErrors,
    ).toBeUndefined();
  });
});
