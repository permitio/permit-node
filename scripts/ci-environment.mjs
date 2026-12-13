import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { cloudControlRequest } from '#scripts/cloud-http.mjs';
import { appendGithubOutput } from '#scripts/github-output.mjs';

const maxAttempts = 4;
const retryableStatuses = [408, 429, 500, 502, 503, 504];
const diagnosticLimit = 500;
const secretPattern = /^[\x21-\x7e]+$/u;

function requireEnv(env, names) {
  for (const name of names) {
    if (!env[name]) throw new Error(`Missing CI environment variable: ${name}.`);
  }
}

function isSuccess(status) {
  return typeof status === 'number' && status >= 200 && status < 300;
}

async function requestWithRetries(send, retryDelayMs) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt === maxAttempts;
    try {
      const reply = await send();
      if (last || !retryableStatuses.includes(reply.status)) return reply;
    } catch (error) {
      if (last) throw error;
    }
    await sleep(retryDelayMs * attempt);
  }
}

// The reply body can hold anything, so it is printed only inside a stop-commands block.
function reportHttpFailure(operation, status, body) {
  const token = randomBytes(16).toString('hex');
  console.error(`::error::${operation} failed with HTTP ${status}.`);
  console.error(`::stop-commands::${token}`);
  console.error(JSON.stringify(body ?? null).slice(0, diagnosticLimit));
  console.error(`::${token}::`);
}

// Gateways answer errors with HTML, which cloudControlRequest reports as a null body. Only the
// API's JSON error means the environment is absent.
function isApiNotFound(reply) {
  return (
    reply?.status === 404 &&
    typeof reply.body === 'object' &&
    reply.body !== null &&
    !Array.isArray(reply.body)
  );
}

function clientFor(env, fetch) {
  requireEnv(env, ['PROJECT_API_KEY', 'PROJECT_ID']);
  return cloudControlRequest({ credential: env.PROJECT_API_KEY, fetch });
}

/**
 * Creates the temporary environment for one matrix lane and records its id as `env_id`.
 * @param options - Workflow environment, optional fetch boundary for tests.
 * @returns Exit code 0 on success, 1 when the API rejects the request or replies without an id.
 */
export async function provisionEnvironment({ env, fetch }) {
  requireEnv(env, ['ENV_KEY']);
  const request = clientFor(env, fetch);
  const reply = await request({
    method: 'POST',
    path: `/v2/projects/${env.PROJECT_ID}/envs`,
    body: { key: env.ENV_KEY, name: env.ENV_KEY },
  });
  if (!isSuccess(reply.status)) {
    reportHttpFailure(`Creating env ${env.ENV_KEY}`, reply.status, reply.body);
    return 1;
  }
  const envId = reply.body?.id;
  if (typeof envId !== 'string' || envId === '') {
    console.error(`::error::Creating env ${env.ENV_KEY} returned no id.`);
    return 1;
  }
  appendGithubOutput({ file: env.GITHUB_OUTPUT, name: 'env_id', value: envId });
  return 0;
}

/**
 * Reads the API key of the provisioned environment, masks it, and records it as `api_key`.
 * @param options - Workflow environment with `ENV_ID`, optional fetch boundary and retry delay.
 * @returns Exit code 0 on success, 1 when the API rejects the request or omits the secret.
 */
export async function fetchEnvironmentKey({ env, fetch, retryDelayMs = 1000 }) {
  requireEnv(env, ['ENV_KEY', 'ENV_ID']);
  const request = clientFor(env, fetch);
  const reply = await requestWithRetries(
    () => request({ method: 'GET', path: `/v2/api-key/${env.PROJECT_ID}/${env.ENV_ID}` }),
    retryDelayMs,
  );
  if (!isSuccess(reply.status)) {
    reportHttpFailure(`Fetching the API key of env ${env.ENV_KEY}`, reply.status, reply.body);
    return 1;
  }
  const secret = reply.body?.secret;
  if (typeof secret !== 'string' || !secretPattern.test(secret)) {
    console.error(`::error::The API key response for env ${env.ENV_KEY} has no usable secret.`);
    return 1;
  }
  console.log(`::add-mask::${secret.replaceAll('%', '%25')}`);
  appendGithubOutput({ file: env.GITHUB_OUTPUT, name: 'api_key', value: secret });
  return 0;
}

// Suffixes of the two environments that src/tests/endpoints/test-environments.spec.ts creates.
const suiteEnvironmentSuffixes = ['env-1', 'env-2'];

/**
 * Lists the environment keys every attempt of this run may have provisioned, one per matrix lane,
 * plus the two environments the integration suite creates under each lane key.
 * @param env - Workflow environment with the run's key prefix, lane labels and attempt count.
 * @returns Keys for attempts 1 through `GITHUB_RUN_ATTEMPT`, each lane and its suite environments.
 * @throws When `GITHUB_RUN_ATTEMPT` is not a positive integer.
 */
function ownedEnvironmentKeys(env) {
  if (!/^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT)) {
    throw new Error(
      `GITHUB_RUN_ATTEMPT must be a positive integer, got "${env.GITHUB_RUN_ATTEMPT}".`,
    );
  }
  const labels = env.NODE_LABELS.split(/\s+/u).filter(Boolean);
  const keys = [];
  for (let attempt = 1; attempt <= Number(env.GITHUB_RUN_ATTEMPT); attempt += 1) {
    for (const label of labels) {
      const lane = `${env.ENV_KEY_PREFIX}-${attempt}-n${label}`;
      keys.push(lane, ...suiteEnvironmentSuffixes.map((suffix) => `${lane}-${suffix}`));
    }
  }
  return keys;
}

/**
 * Deletes every temporary environment of this run, for each attempt and matrix lane.
 * @param options - Workflow environment with the key prefix, lane labels and run attempt,
 * optional fetch boundary and retry delay.
 * @returns Exit code 0 when each environment was deleted or was already absent, else 1.
 */
export async function cleanupEnvironments({ env, fetch, retryDelayMs = 1000 }) {
  if (!env.PROJECT_API_KEY || !env.PROJECT_ID) {
    console.log('::notice::Backend secrets are not set; no temp env was provisioned.');
    return 0;
  }
  requireEnv(env, ['ENV_KEY_PREFIX', 'NODE_LABELS', 'GITHUB_RUN_ATTEMPT']);
  const keys = ownedEnvironmentKeys(env);
  const request = clientFor(env, fetch);
  let failures = 0;
  for (const key of keys) {
    let reply;
    try {
      reply = await requestWithRetries(
        () => request({ method: 'DELETE', path: `/v2/projects/${env.PROJECT_ID}/envs/${key}` }),
        retryDelayMs,
      );
    } catch {
      reply = undefined;
    }
    const status = reply?.status;
    if (isSuccess(status)) {
      console.log(`Deleted temp env ${key}.`);
    } else if (isApiNotFound(reply)) {
      console.log(`Temp env ${key} does not exist; nothing to delete.`);
    } else {
      const response = status === undefined ? 'no HTTP response' : `HTTP ${status}`;
      const action = 'delete that environment key from the CI project by hand.';
      console.error(`::error::Temp env ${key} was not deleted (${response}); ${action}`);
      failures += 1;
    }
  }
  return failures === 0 ? 0 : 1;
}

/**
 * Runs one CI environment operation and turns any failure into a static diagnostic.
 * @param name - Step name used in diagnostics, such as `provision`.
 * @param operation - The command function to run, one of the exported command functions.
 * @param env - Workflow environment variables the operation reads.
 * @param fetch - Network boundary; defaults to the global fetch.
 * @returns The operation's exit code.
 */
export async function runCiEnvironment(name, operation, env, fetch = globalThis.fetch) {
  try {
    return await operation({ env, fetch });
  } catch (error) {
    console.error(`::error::CI environment ${name} failed: ${error.message}`);
    return 1;
  }
}
