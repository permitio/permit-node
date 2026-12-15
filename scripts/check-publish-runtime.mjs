import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function meetsStableFloor(version, floor) {
  if (
    typeof version !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(
      version,
    )
  ) {
    return false;
  }
  const parts = version.split('+')[0].split('.').map(Number);
  if (!parts.every((part) => Number.isSafeInteger(part))) return false;
  for (let index = 0; index < floor.length; index++) {
    if (parts[index] !== floor[index]) return parts[index] > floor[index];
  }
  return true;
}

/** Rejects runtimes that cannot authenticate npm Trusted Publishing with OIDC. */
export function checkPublishingRuntime({ node, npm }) {
  // https://docs.npmjs.com/trusted-publishers/ (verified 2026-09-30).
  if (!meetsStableFloor(node, [22, 14, 0]) || !meetsStableFloor(npm, [11, 5, 1])) {
    throw new Error(
      `Trusted Publishing needs Node >=22.14.0 and npm >=11.5.1; got Node ${node}, npm ${npm}.`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = spawnSync('npm', ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error('Cannot verify bundled npm for Trusted Publishing.', { cause: result.error });
  }
  const versions = { node: process.versions.node, npm: result.stdout.trim() };
  checkPublishingRuntime(versions);
  console.log(`Trusted Publishing runtime: Node ${versions.node}, npm ${versions.npm}.`);
}
