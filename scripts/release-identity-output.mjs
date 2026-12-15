import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { appendGithubOutput } from '#scripts/github-output.mjs';

/**
 * Records the candidate archive's sha256 and version as step outputs for the release jobs.
 * @param options - Path to the identity.json written by release-artifact.mjs and the step output
 * file path.
 * @throws When the identity file lacks a string sha256 or version, or the output file is not set.
 */
export function recordReleaseIdentity({ identityFile, output }) {
  const identity = JSON.parse(readFileSync(identityFile, 'utf8'));
  for (const key of ['sha256', 'version']) {
    if (typeof identity[key] !== 'string') {
      throw new TypeError(`${identityFile} has no string ${key}; rebuild the release candidate.`);
    }
  }
  appendGithubOutput({ file: output, name: 'sha256', value: identity.sha256 });
  appendGithubOutput({ file: output, name: 'version', value: identity.version });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [identityFile] = process.argv.slice(2);
  if (!identityFile) throw new Error('Usage: node scripts/release-identity-output.mjs <identity>');
  recordReleaseIdentity({ identityFile, output: process.env['GITHUB_OUTPUT'] });
}
