import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const prek = join(root, 'node_modules/.bin/prek');
// A developer's global excludes file or hooks must not decide what these tests observe.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
// The first run builds the pinned gitleaks hook with Go; later runs reuse prek's cache.
const hookTimeout = 300_000;
const hookFiles = ['.pre-commit-config.yaml', '.gitleaks.toml'];
// Built at runtime so this file never holds a key-shaped literal that the hook would reject.
const fakePermitKey = `permit_key_${'Qw'.repeat(12)}`;

/**
 * Runs Git without the developer's global or system configuration.
 *
 * @param {string} cwd Repository directory.
 * @param {...string} args Git arguments.
 * @returns {string} Standard output.
 * @throws {Error} When Git exits with a non-zero status.
 */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
}

/**
 * Writes a file inside a fixture, creating its parent directories.
 *
 * @param {string} directory Fixture root.
 * @param {string} path Path relative to the fixture root.
 * @param {string | Buffer} contents File contents.
 */
function write(directory, path, contents) {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), contents);
}

/**
 * Creates an empty Git repository holding copies of repository files at the same paths.
 *
 * @param {string[]} files Paths relative to the repository root.
 * @returns {string} The fixture directory, removed when the test finishes.
 */
function repository(files) {
  const prefix = join(tmpdir(), 'permit-secret-scanning-');
  const directory = realpathSync(mkdtempSync(prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  git(directory, 'init', '--quiet');
  for (const file of files) write(directory, file, readFileSync(join(root, file)));
  return directory;
}

/**
 * Stages every fixture file and runs the gitleaks hook from the copied prek configuration.
 *
 * @param {string} directory Fixture root holding `.pre-commit-config.yaml` and `.gitleaks.toml`.
 * @returns {{ status: number | null, output: string, fingerprints: string[] }} The hook's exit
 *   status, its combined output, and the sorted fingerprints of reported findings.
 * @throws {Error} When prek cannot start.
 */
function runGitleaksHook(directory) {
  git(directory, 'add', '--all');
  const result = spawnSync(prek, ['run', 'gitleaks'], {
    cwd: directory,
    env: gitEnv,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  const fingerprints = [...output.matchAll(/^\s*Fingerprint:\s+(\S+)$/gmu)]
    .map((match) => match[1])
    .toSorted();
  return { status: result.status, output, fingerprints };
}

test('the gitignore covers env files, keys, certificates, Terraform state and credentials', () => {
  const expected = {
    '.env': '.env*',
    '.env.local': '.env*',
    'deploy/.env.production': '.env*',
    'key.pem': '*.pem',
    'tls/server.key': '*.key',
    'client.p12': '*.p12',
    'client.pfx': '*.pfx',
    'terraform.tfstate': '*.tfstate*',
    'infra/terraform.tfstate.backup': '*.tfstate*',
    'credentials.json': 'credentials.json',
    'aws/credentials': 'credentials',
  };
  const directory = repository(['.gitignore']);

  const output = git(
    directory,
    'check-ignore',
    '--verbose',
    '--no-index',
    ...Object.keys(expected),
  );

  const matches = Object.fromEntries(
    output
      .trimEnd()
      .split('\n')
      .map((line) => /^(?<source>[^:]+):\d+:(?<pattern>[^\t]*)\t(?<path>.+)$/u.exec(line)?.groups)
      .map((groups) => [groups?.path, `${groups?.source} ${groups?.pattern}`]),
  );
  expect(matches).toEqual(
    Object.fromEntries(
      Object.entries(expected).map(([path, pattern]) => [path, `.gitignore ${pattern}`]),
    ),
  );
});

test('the gitignore leaves credential-named source files tracked', () => {
  const directory = repository(['.gitignore']);
  const result = spawnSync(
    'git',
    ['check-ignore', '--no-index', 'src/credentials.ts', 'src/auth/credentials-store.ts'],
    { cwd: directory, env: gitEnv, encoding: 'utf8' },
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
});

test('the gitignore keeps example env files tracked', () => {
  const directory = repository(['.gitignore']);

  const result = spawnSync(
    'git',
    ['check-ignore', '--no-index', '.env.example', 'examples/.env.example'],
    { cwd: directory, env: gitEnv, encoding: 'utf8' },
  );

  expect(result.error).toBeUndefined();
  expect(result.stdout).toBe('');
  expect(result.status, result.stderr).toBe(1);
});

test('no tracked file matches an ignore pattern, so a force-added credential file fails', () => {
  const tracked = git(
    root,
    'ls-files',
    '--cached',
    '--ignored',
    '--exclude-per-directory=.gitignore',
  );

  expect(tracked).toBe('');
});

test(
  'the pinned gitleaks hook rejects a staged Permit API key and prints it redacted',
  { timeout: hookTimeout },
  () => {
    const directory = repository(hookFiles);
    write(directory, 'notes.md', `The leaked value was ${fakePermitKey} in prose.\n`);

    const { status, output, fingerprints } = runGitleaksHook(directory);

    expect(fingerprints, output).toEqual(['notes.md:permit-api-key:1']);
    expect(output).toContain('REDACTED');
    expect(output).not.toContain(fakePermitKey);
    expect(status, output).toBe(1);
  },
);

test(
  'the gitleaks hook passes the tracked Permit key canaries and the API coverage baseline',
  { timeout: hookTimeout },
  () => {
    const canaries = git(root, 'grep', '--files-with-matches', 'permit_key_').trim().split('\n');
    expect(canaries).toContain('src/config.test.ts');
    const directory = repository([...hookFiles, ...canaries, 'api-coverage/baseline.json']);

    const { status, output, fingerprints } = runGitleaksHook(directory);

    expect(fingerprints, output).toEqual([]);
    expect(status, output).toBe(0);
  },
);

test(
  'the baseline allowlist accepts only sha256 hex values inside the API coverage baseline',
  { timeout: hookTimeout },
  () => {
    const digest = createHash('sha256').update('implementation');
    const hex = digest.copy().digest('hex');
    const encoded = digest.digest('base64url').slice(0, 40);
    const directory = repository(hookFiles);
    write(
      directory,
      'api-coverage/baseline.json',
      `{\n  "src/api/a.ts:ApiClient": "${hex}",\n  "src/api/b.ts:ApiClient": "${encoded}"\n}\n`,
    );
    write(directory, 'src/settings.ts', `export const config = {\n  apiKey: '${hex}',\n};\n`);

    const { status, output, fingerprints } = runGitleaksHook(directory);

    expect(fingerprints, output).toEqual([
      'api-coverage/baseline.json:generic-api-key:3',
      'src/settings.ts:generic-api-key:2',
    ]);
    expect(status, output).toBe(1);
  },
);
