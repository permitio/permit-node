import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const actionlintVersion = '1.7.12';
const actionlintBase = 'https://github.com/rhysd/actionlint/releases/download';

export const actionlintRelease = {
  url: `${actionlintBase}/v${actionlintVersion}/actionlint_${actionlintVersion}_linux_amd64.tar.gz`,
  sha256: '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8',
};

/** Throws unless the bytes hash to the expected SHA-256, naming both digests on mismatch. */
export function verifySha256(bytes, expected) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new Error(
      `actionlint archive checksum mismatch: expected ${expected}, received ${actual}.`,
    );
  }
}

/**
 * Downloads the pinned actionlint archive, verifies its checksum before anything is written, and
 * extracts the actionlint binary into destination. Returns the binary's path.
 */
export async function installActionlint({
  destination,
  release = actionlintRelease,
  fetchImpl = fetch,
}) {
  const response = await fetchImpl(release.url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`actionlint download failed with HTTP ${response.status} from ${release.url}.`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  verifySha256(bytes, release.sha256);
  const archive = join(destination, 'actionlint.tar.gz');
  writeFileSync(archive, bytes);
  execFileSync('tar', ['-xzf', archive, '-C', destination, 'actionlint']);
  return join(destination, 'actionlint');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [destination] = process.argv.slice(2);
  if (!destination) throw new Error('Usage: node scripts/install-actionlint.mjs <directory>');
  console.log(await installActionlint({ destination }));
}
