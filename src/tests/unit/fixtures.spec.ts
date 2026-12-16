import { AxiosError, AxiosHeaders } from 'axios';
import pino from 'pino';

import { PermitApiError } from '#src/index';
import { cleanUp, describeApiErrors, expectNotFound, handleApiError } from '#src/tests/fixtures';

const FAILED_BODY = { message: 'failed' };

/** A REST error as the SDK raises it; no status means the request got no response. */
function apiError(status?: number, data: unknown = FAILED_BODY): PermitApiError {
  const config = {
    method: 'delete',
    url: 'https://api.test/v2/facts/users/u1',
    headers: new AxiosHeaders(),
  };
  const response =
    status === undefined ? undefined : { status, statusText: '', headers: {}, config, data };
  const axiosError = new AxiosError('socket hang up', undefined, config, undefined, response);
  return new PermitApiError('failed', axiosError);
}

const silentLogger = pino({ level: 'silent' });

describe('handleApiError', () => {
  it('names the request and the reply, and keeps the API error as the cause', () => {
    const error = apiError(422, { message: 'invalid key' });

    const thrown = (() => {
      try {
        handleApiError(error, 'creating the environment', silentLogger);
      } catch (caught) {
        return caught;
      }
    })();

    expect(thrown).toHaveProperty(
      'message',
      'creating the environment: DELETE https://api.test/v2/facts/users/u1 returned 422: ' +
        '{"message":"invalid key"}',
    );
    expect(thrown).toHaveProperty('cause', error);
  });

  it('says when the request got no response', () => {
    expect(() => handleApiError(apiError(), 'listing', silentLogger)).toThrow(
      'listing: DELETE https://api.test/v2/facts/users/u1 got no response: socket hang up',
    );
  });
});

describe('describeApiErrors', () => {
  it('passes the result of the step through', async () => {
    await expect(describeApiErrors(silentLogger, async () => 'done')).resolves.toBe('done');
  });

  it('names the request and the reply of an API error', async () => {
    await expect(
      describeApiErrors(silentLogger, () => Promise.reject(apiError(500))),
    ).rejects.toThrow(
      'Got API Error: DELETE https://api.test/v2/facts/users/u1 returned 500: {"message":"failed"}',
    );
  });

  it('throws any other error unchanged', async () => {
    const error = new TypeError('a bug in the test');
    await expect(describeApiErrors(silentLogger, () => Promise.reject(error))).rejects.toBe(error);
  });
});

describe('cleanUp', () => {
  it('runs every step and reports each failure other than a 404 at the end', async () => {
    const forbidden = apiError(403);
    const ran: string[] = [];
    const step = (name: string, error?: unknown) => async () => {
      ran.push(name);
      if (error) {
        throw error;
      }
    };

    const failure = await cleanUp({
      'user u1': step('user', forbidden),
      'tenant t1': step('tenant', apiError(404)),
      'role r1': step('role', new TypeError('boom')),
      'resource d1': step('resource'),
    }).catch((error: unknown) => error);

    expect(ran).toEqual(['user', 'tenant', 'role', 'resource']);
    expect(failure).toHaveProperty(
      'message',
      'cleanup failed: user u1 (HTTP 403: failed); role r1 (TypeError: boom)',
    );
    expect(failure).toHaveProperty('cause', forbidden);
  });

  it('resolves when every step succeeds or finds nothing to delete', async () => {
    await expect(
      cleanUp({
        'user u1': async () => {},
        'tenant t1': () => Promise.reject(apiError(404)),
      }),
    ).resolves.toBeUndefined();
  });
});

describe('expectNotFound', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves when the read fails with a 404', async () => {
    const read = vi.fn(() => Promise.reject(apiError(404)));
    await expect(expectNotFound(read, 'user u1')).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads again while the API still returns a deleted entity', async () => {
    const read = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ key: 'u1' })
      .mockResolvedValueOnce({ key: 'u1' })
      .mockRejectedValue(apiError(404));
    const result = expectNotFound(read, 'user u1');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('rejects when the entity is still there after 30 seconds', async () => {
    const result = expectNotFound(() => Promise.resolve({ key: 'u1' }), 'user u1');
    const assertion = expect(result).rejects.toThrow('user u1 still exists');
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it.each([
    ['a 403', apiError(403)],
    ['a non-API error', new TypeError('boom')],
  ])('rejects at once with the original error when the read fails with %s', async (_, error) => {
    const read = vi.fn(() => Promise.reject(error));
    await expect(expectNotFound(read, 'user u1')).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
