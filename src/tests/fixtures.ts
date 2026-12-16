import type pino from 'pino';

import { type IPermitClient, Permit, PermitApiError } from '#src/index';
import { LoggerFactory } from '#src/logger';
import { waitFor } from '#src/tests/helpers/wait-for';

export interface TestClient {
  permit: IPermitClient;
  logger: pino.Logger;
}

export interface CreateTestClientOptions {
  proxyFactsViaPdp?: boolean;
}

export function createTestClient(opts: CreateTestClientOptions = {}): TestClient {
  const defaultPDPAddress =
    process.env['CLOUD_PDP'] === 'true'
      ? 'https://cloudpdp.api.permit.io'
      : 'http://localhost:7766';
  const defaultApiAddress =
    process.env['API_TIER'] === 'prod' ? 'https://api.permit.io' : 'http://localhost:8000';
  const token = process.env['PDP_API_KEY'] || '';
  if (!token) throw new Error('PDP_API_KEY is not configured, test cannot run!');
  const permit = new Permit({
    token,
    pdp: process.env['PDP_URL'] || defaultPDPAddress,
    apiUrl: process.env['PDP_CONTROL_PLANE'] || defaultApiAddress,
    log: { level: 'debug' },
    ...(opts.proxyFactsViaPdp ? { proxyFactsViaPdp: true } : {}),
  });
  return { permit, logger: LoggerFactory.createLogger(permit.config) };
}

/**
 * Logs and throws an error that names the failed request and the API's reply, with the
 * original error as its `cause`.
 */
export function handleApiError(error: PermitApiError, message: string, logger: pino.Logger): never {
  const request = error.originalError.config;
  const target = `${request?.method?.toUpperCase() ?? 'request'} ${request?.url ?? '(no URL)'}`;
  const outcome = error.response
    ? `returned ${error.response.status}: ${JSON.stringify(error.response.data)}`
    : `got no response: ${error.originalError.message}`;
  const description = `${message}: ${target} ${outcome}`;
  logger.error(description);
  throw Object.assign(new Error(description), { cause: error });
}

/**
 * Runs `step`. A REST API error in it is thrown as {@link handleApiError} describes it, so the test
 * report shows the failed request and the API's reply. Any other error is thrown unchanged.
 */
export async function describeApiErrors<T>(
  logger: pino.Logger,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof PermitApiError) {
      handleApiError(error, 'Got API Error', logger);
    }
    throw error;
  }
}

/** Whether `error` is a REST API error with the given HTTP status. */
export function isApiStatus(error: unknown, status: number): boolean {
  return error instanceof PermitApiError && error.response?.status === status;
}

function describeError(error: unknown): string {
  if (error instanceof PermitApiError) {
    return `HTTP ${error.response?.status ?? 'without a response'}: ${error.message}`;
  }
  return String(error);
}

/**
 * Runs every cleanup step in order, including the ones after a failure, so one failure doesn't
 * leave the remaining entities behind. A 404 means the entity is already gone. Any other error
 * is reported once all steps have run, in one error that names each failed step.
 *
 * @param steps - Cleanup steps keyed by a description of what each one removes.
 */
export async function cleanUp(steps: Record<string, () => Promise<unknown>>): Promise<void> {
  const failures: string[] = [];
  let firstError: unknown;
  for (const [description, step] of Object.entries(steps)) {
    try {
      await step();
    } catch (error) {
      if (isApiStatus(error, 404)) {
        continue;
      }
      failures.push(`${description} (${describeError(error)})`);
      firstError ??= error;
    }
  }
  if (failures.length > 0) {
    throw Object.assign(new Error(`cleanup failed: ${failures.join('; ')}`), {
      cause: firstError,
    });
  }
}

/**
 * Resolves once `read` fails with a 404. The API can still return an entity shortly after it
 * confirmed the delete, so the read is repeated for up to 30 seconds (see {@link waitFor}). Rejects
 * when the entity still exists after that, or at once on an error that waiting cannot change.
 *
 * @param read - Requests one entity, such as `() => permit.api.users.get(key)`.
 * @param description - Names the entity in the failure message.
 */
export async function expectNotFound(
  read: () => Promise<unknown>,
  description: string,
): Promise<void> {
  const isGone = async (): Promise<boolean> => {
    try {
      await read();
      return false;
    } catch (error) {
      if (isApiStatus(error, 404)) return true;
      throw error;
    }
  };
  await waitFor(isGone, (gone) => gone, {
    message: `${description} still exists`,
    describe: () => 'the API returned it',
  });
}
