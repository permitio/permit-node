import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import semver from 'semver';
import { expect, onTestFinished, test } from 'vitest';

import { chooseDistTag, compareVersions, registryDistTags } from '#scripts/npm-dist-tag.mjs';

test.each([
  ['3.0.0', { latest: '2.7.7' }, 'latest'],
  ['3.0.1', { latest: '3.0.0' }, 'latest'],
  ['3.0.0', { latest: '3.0.0-rc.4' }, 'latest'],
  ['2.7.8', { latest: '3.0.0' }, 'latest-2'],
  ['2.7.9', { latest: '3.0.0', 'latest-2': '2.7.8' }, 'latest-2'],
  ['3.0.0', { latest: '3.0.0' }, 'latest-3'],
  ['3.1.0-beta.2', { latest: '3.0.0' }, 'beta'],
  ['3.1.0-alpha.1', { latest: '3.0.0' }, 'alpha'],
  ['3.1.0-rc.1', { latest: '3.0.0' }, 'rc'],
  ['3.1.0-rc.2', { latest: '3.0.0', rc: '3.1.0-rc.1' }, 'rc'],
  ['3.0.0-rc.1', { latest: '2.7.7', rc: '2.7.6-rc' }, 'rc'],
])('%s with dist-tags %j publishes as %s', (version, distTags, tag) => {
  expect(chooseDistTag({ version, distTags })).toBe(tag);
});

test.each([
  ['3.0.1', { latest: '3.1.0' }, /maintainer/u],
  ['2.7.8', { latest: '3.0.0', 'latest-2': '2.7.9' }, /maintainer/u],
  ['3.1.0-rc.1', { latest: '3.1.0' }, /maintainer/u],
  ['3.1.0-rc.1', { latest: '3.0.0', rc: '3.1.0-rc.2' }, /maintainer/u],
  ['3.1.0-beta.1', { latest: '3.0.0', rc: '3.1.0-rc.2' }, /maintainer/u],
  ['2.7.9-rc.1', { latest: '3.0.0', rc: '3.0.0-rc.1' }, /maintainer/u],
  ['3.2.0-rc.1', { latest: '4.0.0', rc: '4.1.0-rc.1' }, /maintainer/u],
  ['3.0.5', { latest: '3.1.0' }, /maintainer/u],
])('refuses %s with dist-tags %j until a maintainer chooses', (version, distTags, message) => {
  expect(() => chooseDistTag({ version, distTags })).toThrow(message);
});

test.each([
  ['3.1.0-next.1', { latest: '3.0.0' }],
  ['3.1.0-1', { latest: '3.0.0' }],
  ['3.1.0-rc1', { latest: '3.0.0' }],
  ['v3.0.0', { latest: '3.0.0' }],
  ['3.0.0+build', { latest: '3.0.0' }],
  ['03.0.0', { latest: '3.0.0' }],
  ['3.0.0', { latest: 'not-a-version' }],
  ['3.0.0', {}],
])('refuses %s with dist-tags %j', (version, distTags) => {
  expect(() => chooseDistTag({ version, distTags })).toThrow();
});

test('precedence matches the semver package across prerelease and numeric edge cases', () => {
  const versions = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.0+build.5',
    '1.0.1',
    '1.2.0',
    '1.10.0',
    '2.0.0-rc.1',
    '2.0.0',
    '10.0.0',
  ];
  for (const left of versions)
    for (const right of versions)
      expect([left, right, compareVersions(left, right)]).toEqual([
        left,
        right,
        semver.compare(left, right),
      ]);
  // Beyond Number.MAX_SAFE_INTEGER, where the semver package refuses to parse.
  expect(compareVersions('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1);
});

test('reads dist-tags with a read-only npm view', () => {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return { status: 0, stdout: '{"latest":"2.7.7","rc":"3.0.0-rc.4"}', stderr: '' };
  };
  expect(registryDistTags({ name: 'permitio', run })).toEqual({
    latest: '2.7.7',
    rc: '3.0.0-rc.4',
  });
  expect(calls).toEqual([['npm', 'view', 'permitio', 'dist-tags', '--json']]);
});

test.each([
  ['a missing package (E404)', { status: 1, stdout: '', stderr: 'npm error code E404' }],
  ['a registry failure', { status: 1, stdout: '', stderr: 'npm error code ETIMEDOUT' }],
  ['a spawn error', { error: new Error('ENOENT') }],
  ['empty dist-tags', { status: 0, stdout: '{}', stderr: '' }],
  ['malformed output', { status: 0, stdout: 'not json', stderr: '' }],
  ['a non-string latest', { status: 0, stdout: '{"latest":3}', stderr: '' }],
  ['a non-string tag', { status: 0, stdout: '{"latest":"3.0.0","rc":null}', stderr: '' }],
])('%s never defaults to latest', (_name, result) => {
  expect(() => registryDistTags({ name: 'permitio', run: () => result })).toThrow();
});

test('the publish workflow passes the chosen tag to npm publish', () => {
  const workflow = readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8');
  expect(workflow).toContain('node scripts/npm-dist-tag.mjs');
  expect(workflow).toContain('id: dist-tag');
  expect(workflow).toContain('DIST_TAG: ${{ steps.dist-tag.outputs.tag }}');
  expect(workflow).toContain('--tag "$DIST_TAG"');
  expect(workflow).not.toMatch(/--tag rc\b/u);
});

/** Reads one value from a GITHUB_OUTPUT file, accepting `key=value` and heredoc forms. */
function outputValue(contents, key) {
  const lines = contents.split('\n');
  const index = lines.findIndex(
    (line) => line.startsWith(`${key}=`) || line.startsWith(`${key}<<`),
  );
  if (index === -1) return undefined;
  const line = lines[index];
  if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  const delimiter = line.slice(`${key}<<`.length);
  const end = lines.indexOf(delimiter, index + 1);
  if (end === -1) throw new Error(`Unterminated heredoc output ${key}.`);
  return lines.slice(index + 1, end).join('\n');
}

/**
 * Runs the CLI with a stub `npm` on PATH. The stub logs each call next to itself, so tests can
 * assert that no registry read happened.
 */
function runCli(env, npmBody) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-dist-tag-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'npm'), `#!/bin/sh\necho called >> "$0.log"\n${npmBody}\n`, {
    mode: 0o700,
  });
  const output = join(directory, 'github-output');
  const result = spawnSync(process.execPath, [resolve('scripts/npm-dist-tag.mjs')], {
    encoding: 'utf8',
    env: { PATH: `${directory}:${process.env.PATH}`, GITHUB_OUTPUT: output, ...env },
  });
  return { result, output, npmCalled: existsSync(join(directory, 'npm.log')) };
}

test('the CLI writes the tag for a 2.x patch after 3.0.0 as latest-2', () => {
  const { result, output } = runCli(
    { RELEASE_VERSION: '2.7.8', IS_PRERELEASE: 'false' },
    `printf '%s' '{"latest":"3.0.0"}'\nexit 0`,
  );
  expect(result.status, result.stderr).toBe(0);
  expect(outputValue(readFileSync(output, 'utf8'), 'tag')).toBe('latest-2');
});

test.each([
  ['E404', 'echo "npm error code E404" >&2\nexit 1'],
  ['an empty dist-tags object', `printf '%s' '{}'\nexit 0`],
])('the CLI writes no tag when the registry answers with %s', (_name, npmBody) => {
  const { result, output, npmCalled } = runCli(
    { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'false' },
    npmBody,
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Cannot choose the npm dist-tag');
  expect(npmCalled).toBe(true);
  expect(existsSync(output)).toBe(false);
});

test.each([
  ['unknown', { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'unknown' }],
  ['unset', { RELEASE_VERSION: '3.0.0' }],
])('the CLI refuses an %s IS_PRERELEASE before any npm call', (_name, env) => {
  const { result, output, npmCalled } = runCli(env, 'exit 0');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('RELEASE_VERSION and IS_PRERELEASE must be set');
  expect(npmCalled).toBe(false);
  expect(existsSync(output)).toBe(false);
});

test('the CLI refuses a prerelease flag that disagrees with the version before any npm call', () => {
  const { result, npmCalled } = runCli(
    { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'true' },
    'exit 1',
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('prerelease setting does not match');
  expect(npmCalled).toBe(false);
});
