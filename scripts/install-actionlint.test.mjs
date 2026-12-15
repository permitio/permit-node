import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { installActionlint, verifySha256 } from '#scripts/install-actionlint.mjs';

function tempDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-actionlint-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function archiveOfBinary(content) {
  const source = tempDirectory();
  writeFileSync(join(source, 'actionlint'), content);
  const archive = join(source, 'release.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', source, 'actionlint']);
  return readFileSync(archive);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

test('a checksum match is accepted', () => {
  const bytes = Buffer.from('archive');
  expect(() => verifySha256(bytes, digest(bytes))).not.toThrow();
});

test('a checksum mismatch names the expected and received digests', () => {
  const bytes = Buffer.from('archive');
  expect(() => verifySha256(bytes, '0'.repeat(64))).toThrow(
    `expected ${'0'.repeat(64)}, received ${digest(bytes)}`,
  );
});

test('installs the verified binary from the archive', async () => {
  const archive = archiveOfBinary('#!/bin/sh\necho actionlint\n');
  const destination = tempDirectory();
  const path = await installActionlint({
    destination,
    release: { url: 'https://example.invalid/actionlint.tar.gz', sha256: digest(archive) },
    fetchImpl: async () => new Response(archive),
  });
  expect(path).toBe(join(destination, 'actionlint'));
  expect(readFileSync(path, 'utf8')).toBe('#!/bin/sh\necho actionlint\n');
});

test('a tampered archive is refused before any file is written', async () => {
  const archive = archiveOfBinary('#!/bin/sh\necho actionlint\n');
  const destination = tempDirectory();
  await expect(
    installActionlint({
      destination,
      release: { url: 'https://example.invalid/actionlint.tar.gz', sha256: '0'.repeat(64) },
      fetchImpl: async () => new Response(archive),
    }),
  ).rejects.toThrow('checksum mismatch');
  expect(existsSync(join(destination, 'actionlint.tar.gz'))).toBe(false);
  expect(existsSync(join(destination, 'actionlint'))).toBe(false);
});

test('a failed download fails the install with its HTTP status', async () => {
  await expect(
    installActionlint({
      destination: tempDirectory(),
      release: { url: 'https://example.invalid/actionlint.tar.gz', sha256: '0'.repeat(64) },
      fetchImpl: async () => new Response('', { status: 503 }),
    }),
  ).rejects.toThrow('HTTP 503');
});
