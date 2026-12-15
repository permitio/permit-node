import { execFileSync } from 'node:child_process';
import { createCipheriv } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import {
  inspectReleaseArchive,
  releaseIdentity,
  validatePackageSurface,
  verifyReleaseIdentity,
} from '#scripts/release-artifact.mjs';

const packedLimit = 512 * 1024;
const unpackedLimit = 6 * 1024 * 1024;
const raiseHint =
  'Shrink the package or raise its limit in scripts/release-artifact.mjs in a reviewed change.';

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-package-gate-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fileBytes(directory) {
  let total = 0;
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) total += statSync(join(entry.parentPath, entry.name)).size;
  }
  return total;
}

function incompressibleBytes(size) {
  return createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16)).update(
    Buffer.alloc(size),
  );
}

function padUnpackedTo(candidate, total) {
  const bundle = join(candidate.packed, 'build/index.js');
  const otherFiles = fileBytes(candidate.packed) - statSync(bundle).size;
  writeFileSync(bundle, Buffer.alloc(total - otherFiles, 'a'));
  candidate.pack();
}

function fixture() {
  const directory = temporaryDirectory();
  const root = join(directory, 'source');
  const packed = join(directory, 'package');
  mkdirSync(root);
  mkdirSync(packed);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  const files = [
    'package.json',
    'build/index.js',
    'build/index.mjs',
    'build/index.d.ts',
    'build/index.d.mts',
    'README.md',
    'MIGRATION.md',
    'CHANGELOG.md',
    'LICENSE',
    ...[
      'SKILL.md',
      'package.json',
      'compiler-lock.yaml',
      'pnpm-workspace.yaml',
      'references/changes.md',
      'scripts/scan.mjs',
    ].map((path) => `skills/permit-node-3-migration/${path}`),
  ];
  for (const file of files) {
    const path = join(packed, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file === 'package.json' ? JSON.stringify(manifest) : 'fixture');
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '--quiet');
  git('add', 'package.json');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '--no-gpg-sign',
    '-m',
    'Fixture source',
  );
  const artifact = join(directory, 'candidate.tgz');
  const pack = () => execFileSync('tar', ['-czf', artifact, '-C', directory, 'package']);
  pack();
  return { root, manifest, artifact, packed, pack };
}

test('validates both entrypoints and the whole shipped customer skill', () => {
  const candidate = fixture();
  expect(
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest).fileCount,
  ).toBe(15);
  const identity = releaseIdentity(candidate);
  expect(
    verifyReleaseIdentity({ ...candidate, identity, expectedSha256: identity.sha256 }),
  ).toEqual(identity);
});

test.each(['build/index.d.mts', 'skills/permit-node-3-migration/compiler-lock.yaml'])(
  'rejects missing promised file %s',
  (file) => {
    const candidate = fixture();
    rmSync(join(candidate.packed, file));
    candidate.pack();
    expect(() =>
      validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
    ).toThrow('missing required');
  },
);

test.each([
  '.npmrc',
  '.env',
  'src/index.ts',
  'build/tests/private.d.ts',
  'node_modules/x/index.js',
])('rejects unapproved archive member %s', (file) => {
  const candidate = fixture();
  const path = join(candidate.packed, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'private fixture');
  candidate.pack();
  expect(() =>
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
  ).toThrow('unapproved file');
});

function tarEntry(name, content) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.fill(' ', 148, 156);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

function writeRawArchive(candidate, entries) {
  const endOfArchive = Buffer.alloc(1024);
  writeFileSync(candidate.artifact, gzipSync(Buffer.concat([...entries, endOfArchive])));
}

test.each([
  [
    'version',
    (packed) => ({ ...packed, version: '3.0.1' }),
    'Packed package metadata differs from reviewed version.',
  ],
  [
    'dependencies',
    (packed) => ({ ...packed, dependencies: { ...packed.dependencies, 'left-pad': '1.3.0' } }),
    'Packed package metadata differs from reviewed dependencies.',
  ],
])('rejects packed %s drift from the reviewed manifest', (_name, change, message) => {
  const candidate = fixture();
  writeFileSync(join(candidate.packed, 'package.json'), JSON.stringify(change(candidate.manifest)));
  candidate.pack();
  expect(() =>
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
  ).toThrow(message);
});

test('rejects a non-exact runtime dependency range even when packed and reviewed agree', () => {
  const candidate = fixture();
  const ranged = structuredClone(candidate.manifest);
  ranged.dependencies.pino = '^10.4.0';
  writeFileSync(join(candidate.packed, 'package.json'), JSON.stringify(ranged));
  candidate.pack();
  expect(() => validatePackageSurface(inspectReleaseArchive(candidate.artifact), ranged)).toThrow(
    'Runtime dependencies must use exact versions.',
  );
});

test('rejects an archive member that escapes the package directory', () => {
  const candidate = fixture();
  const manifest = Buffer.from(JSON.stringify(candidate.manifest));
  writeRawArchive(candidate, [
    tarEntry('package/package.json', manifest),
    tarEntry('package/../x', Buffer.from('escape')),
  ]);
  expect(() => inspectReleaseArchive(candidate.artifact)).toThrow(
    'Archive has an unsafe member name.',
  );
});

test('rejects an archive that repeats a member', () => {
  const candidate = fixture();
  const manifest = Buffer.from(JSON.stringify(candidate.manifest));
  writeRawArchive(candidate, [
    tarEntry('package/package.json', manifest),
    tarEntry('package/package.json', manifest),
  ]);
  expect(() => inspectReleaseArchive(candidate.artifact)).toThrow(
    'Archive contains duplicate members.',
  );
});

test('rejects a file member with an empty path segment that would replace a promised file', () => {
  const candidate = fixture();
  const manifest = Buffer.from(JSON.stringify(candidate.manifest));
  writeRawArchive(candidate, [
    tarEntry('package/package.json', manifest),
    tarEntry('package/build/index.d.ts', Buffer.from('export {};')),
    tarEntry('package/build//index.d.ts', Buffer.from('replacement')),
  ]);
  expect(() => inspectReleaseArchive(candidate.artifact)).toThrow(
    'Archive member name is not canonical.',
  );
});

test('rejects wrong loader declaration metadata even when both files are present', () => {
  const candidate = fixture();
  const wrong = structuredClone(candidate.manifest);
  wrong.exports['.'].require.types = './build/index.d.mts';
  writeFileSync(join(candidate.packed, 'package.json'), JSON.stringify(wrong));
  candidate.pack();
  expect(() => validatePackageSurface(inspectReleaseArchive(candidate.artifact), wrong)).toThrow(
    'both promised loader',
  );
});

test('rejects replacement bytes and a different expected source hash', () => {
  const candidate = fixture();
  const identity = releaseIdentity(candidate);
  expect(() =>
    verifyReleaseIdentity({ ...candidate, identity, expectedSha256: '0'.repeat(64) }),
  ).toThrow('successful candidate build');
  writeFileSync(join(candidate.packed, 'build/index.js'), 'replacement');
  candidate.pack();
  expect(() => verifyReleaseIdentity({ ...candidate, identity })).toThrow('differs');
});

test('refuses an uncommitted source change before assigning archive identity', () => {
  const candidate = fixture();
  writeFileSync(join(candidate.root, 'unexpected.txt'), 'changed source');
  expect(() => releaseIdentity(candidate)).toThrow('clean committed');
});

test('accepts a package exactly at its unpacked size limit', () => {
  const candidate = fixture();
  padUnpackedTo(candidate, unpackedLimit);
  expect(() =>
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
  ).not.toThrow();
});

test('rejects a package one byte over its unpacked size limit, naming both sizes', () => {
  const candidate = fixture();
  padUnpackedTo(candidate, unpackedLimit + 1);
  expect(() =>
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
  ).toThrow(
    `Unpacked package is ${unpackedLimit + 1} bytes, over its ${unpackedLimit}-byte limit. ${
      raiseHint
    }`,
  );
});

test('rejects an incompressible package over its packed size limit, naming both sizes', () => {
  const candidate = fixture();
  writeFileSync(join(candidate.packed, 'build/index.js'), incompressibleBytes(packedLimit));
  candidate.pack();
  const packedBytes = statSync(candidate.artifact).size;
  expect(packedBytes).toBeGreaterThan(packedLimit);
  expect(() =>
    validatePackageSurface(inspectReleaseArchive(candidate.artifact), candidate.manifest),
  ).toThrow(
    `Packed package is ${packedBytes} bytes, over its ${packedLimit}-byte limit. ${raiseHint}`,
  );
});

test('inspects a baseline that expands past 64 MiB but stops reading it as a candidate', () => {
  const candidate = fixture();
  writeFileSync(join(candidate.packed, 'build/index.js'), Buffer.alloc(64 * 1024 * 1024 + 1));
  candidate.pack();
  const archive = inspectReleaseArchive(candidate.artifact);
  expect(archive.packedBytes).toBe(statSync(candidate.artifact).size);
  expect(() => validatePackageSurface(archive, candidate.manifest)).toThrow(
    `Unpacked package exceeds the 67108864-byte inspection limit, over its ${unpackedLimit}-byte ` +
      `limit. ${raiseHint}`,
  );
}, 60_000);

test('the current package build fits its packed and unpacked size limits', () => {
  const artifact = join(temporaryDirectory(), 'permitio.tgz');
  execFileSync('pnpm', ['pack', '--ignore-scripts', '--out', artifact], {
    stdio: 'pipe',
    timeout: 120_000,
  });
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const archive = validatePackageSurface(inspectReleaseArchive(artifact), manifest);
  expect(archive.packedBytes).toBe(statSync(artifact).size);
}, 120_000);
