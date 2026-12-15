import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

/*
 * The publish job installs no dependencies, so this script uses only Node builtins.
 *
 * The registry serves the list of versions from a cache for up to 300 seconds, so npm can answer
 * "not found" for a version it has just accepted. Ten minutes is longer than that cache.
 */
const waitMs = 10 * 60_000;
const pollMs = 15_000;
const run = promisify(execFile);

/*
 * What npm reports when it does not serve the version or its archive yet, or when the registry
 * cannot be reached or is overloaded. Any other error, such as EINTEGRITY, is final.
 */
const temporaryErrors = new Set([
  'ETARGET',
  'E404',
  'E429',
  'E500',
  'E502',
  'E503',
  'E504',
  'EAI_AGAIN',
  'EAI_FAIL',
  'ECONNECTIONTIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'EIDLETIMEOUT',
  'ENOTFOUND',
  'ERESPONSETIMEOUT',
  'ERR_SOCKET_TIMEOUT',
  'ETIMEDOUT',
  'ETRANSFERTIMEOUT',
]);

/** Names the temporary reason that `npm pack` failed, or returns '' when the failure is final. */
function temporaryReason(error, attemptMs) {
  if (error.killed) return `no answer in ${attemptMs / 1000} seconds`;
  const code = /^npm error code (?<code>\S+)$/mu.exec(error.stderr)?.groups.code;
  return temporaryErrors.has(code) ? code : '';
}

/**
 * Downloads the published permitio archive with `npm pack`, as a customer's npm would. While npm
 * does not serve the version yet, or cannot be reached, it tries again for up to 10 minutes.
 * @param options - The version and the directory to write `permitio-<version>.tgz` to. The rest is
 * for tests: the environment, the time one try may take, and the clock, sleep and log functions.
 * @throws When npm fails for another reason, or still does not serve the version after 10 minutes.
 */
export async function downloadPublished({
  version,
  destination,
  env = process.env,
  attemptMs = 60_000,
  now = Date.now,
  sleep = wait,
  log = console.log,
}) {
  await mkdir(destination, { recursive: true });
  // Without --prefer-online, some npm versions read the list again from their own cache.
  const args = [
    'pack',
    `permitio@${version}`,
    '--pack-destination',
    destination,
    '--prefer-online',
  ];
  const deadline = now() + waitMs;
  for (;;) {
    try {
      await run('npm', args, { env, timeout: attemptMs });
      return;
    } catch (error) {
      const reason = temporaryReason(error, attemptMs);
      // The message includes what npm printed.
      if (!reason) throw new Error(`npm pack failed: ${error.message}`, { cause: error });
      if (now() >= deadline) {
        throw new Error(
          `npm still does not serve permitio ${version} after ${waitMs / 60_000} minutes ` +
            `(${reason}). npm accepted the version, so do not release it again. Use "Re-run ` +
            'failed jobs" later to finish the checks.',
          { cause: error },
        );
      }
      log(
        `npm does not serve permitio ${version} yet (${reason}); next try in ` +
          `${pollMs / 1000} seconds.`,
      );
    }
    await sleep(pollMs);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [version, destination] = process.argv.slice(2);
  try {
    if (!version || !destination) {
      throw new Error('Usage: node scripts/download-published.mjs <version> <directory>');
    }
    await downloadPublished({ version, destination });
  } catch (error) {
    console.error(`Cannot download the published archive: ${error.message}`);
    process.exitCode = 1;
  }
}
