import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { recordReleaseIdentity } from '#scripts/release-identity-output.mjs';

function tempDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-release-identity-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeIdentity(identity) {
  const directory = tempDirectory();
  const identityFile = join(directory, 'identity.json');
  writeFileSync(identityFile, JSON.stringify(identity));
  return { identityFile, output: join(directory, 'output') };
}

test('records the archive sha256 and version as multi-line step outputs', () => {
  const { identityFile, output } = writeIdentity({ sha256: 'a'.repeat(64), version: '3.0.0' });
  writeFileSync(output, '');
  recordReleaseIdentity({ identityFile, output });
  const pattern = new RegExp(
    String.raw`^sha256<<(ghadelimiter_[0-9a-f]{32})\n` +
      String.raw`a{64}\n\1\n` +
      String.raw`version<<(ghadelimiter_[0-9a-f]{32})\n` +
      String.raw`3\.0\.0\n\2\n$`,
    'u',
  );
  expect(readFileSync(output, 'utf8')).toMatch(pattern);
});

test('a missing version is refused and writes no output', () => {
  const { identityFile, output } = writeIdentity({ sha256: 'a'.repeat(64) });
  writeFileSync(output, '');
  expect(() => recordReleaseIdentity({ identityFile, output })).toThrow('has no string version');
  expect(readFileSync(output, 'utf8')).toBe('');
});

test('an unset GITHUB_OUTPUT is refused', () => {
  const { identityFile } = writeIdentity({ sha256: 'a'.repeat(64), version: '3.0.0' });
  expect(() => recordReleaseIdentity({ identityFile, output: undefined })).toThrow(
    'GITHUB_OUTPUT is not set',
  );
});
