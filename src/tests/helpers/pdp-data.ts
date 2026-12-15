import { buildOpaBaseUrl } from '#src/enforcement/enforcer';
import { type IPermitClient } from '#src/index';

const READ_TIMEOUT_MS = 10_000;

/** A path under OPA's `/v1/data`, one segment per item, such as `['users', 'u1']`. */
export type PdpDataPath = readonly string[];

async function readPdpData({ config }: IPermitClient, path: PdpDataPath): Promise<string> {
  const relative = ['..', ...path.map((segment) => encodeURIComponent(segment))].join('/');
  try {
    const response = await fetch(new URL(relative, buildOpaBaseUrl(config.pdp)), {
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    return `${response.status} ${await response.text()}`;
  } catch (error) {
    return `not read: ${String(error)}`;
  }
}

/**
 * Runs `step`. When it fails, throws an error with the same message plus what the PDP's OPA holds
 * at each path, and the original error as its `cause`. OPA answers `{}` for a path it has no data
 * for. A read that fails is reported in its own line, so it never hides the step's error.
 *
 * @param client - The client under test. Its PDP's OPA must be reachable on port 8181.
 * @param paths - The data that decides the checks made in `step`.
 * @param step - The assertions or waits to explain.
 */
export async function withPdpData<T>(
  client: IPermitClient,
  paths: readonly PdpDataPath[],
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const held = await Promise.all(
      paths.map(async (path) => `  ${path.join('/')}: ${await readPdpData(client, path)}`),
    );
    const message = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error([message, 'The PDP holds:', ...held].join('\n')), {
      cause: error,
    });
  }
}
