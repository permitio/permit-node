import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import semver from 'semver';
import { expect, onTestFinished, test } from 'vitest';

import {
  chooseDistTag,
  compareVersions,
  publishedDistTag,
  readRegistryPackage,
} from '#scripts/npm-dist-tag.mjs';

test.each([
  ['3.0.0', { latest: '2.7.7' }, 'latest'],
  ['3.0.1', { latest: '3.0.0' }, 'latest'],
  ['3.0.0', { latest: '3.0.0-rc.4' }, 'latest'],
  ['3.1.0-beta.2', { latest: '3.0.0' }, 'beta'],
  ['3.1.0-alpha.1', { latest: '3.0.0' }, 'alpha'],
  ['3.1.0-rc.1', { latest: '3.0.0' }, 'rc'],
  ['3.1.0-rc.2', { latest: '3.0.0', rc: '3.1.0-rc.1' }, 'rc'],
  ['3.0.0-rc.1', { latest: '2.7.7', rc: '2.7.6-rc' }, 'rc'],
])('%s with dist-tags %j publishes as %s', (version, distTags, tag) => {
  expect(chooseDistTag({ version, distTags })).toBe(tag);
});

test.each([
  ['2.7.8', '3.0.0'],
  ['3.0.1', '3.1.0'],
  ['3.0.5', '3.1.0'],
  ['3.0.0', '3.0.0'],
])('refuses the stable %s when latest is %s', (version, latest) => {
  expect(() => chooseDistTag({ version, distTags: { latest } })).toThrow(
    `Refusing to publish ${version}: a stable release must be newer than the registry's latest, ` +
      `which is ${latest}.`,
  );
});

test.each([
  ['3.1.0-rc.1', { latest: '3.1.0' }, /maintainer/u],
  ['3.1.0-rc.1', { latest: '3.0.0', rc: '3.1.0-rc.2' }, /maintainer/u],
  ['3.1.0-beta.1', { latest: '3.0.0', rc: '3.1.0-rc.2' }, /maintainer/u],
  ['2.7.9-rc.1', { latest: '3.0.0', rc: '3.0.0-rc.1' }, /maintainer/u],
  ['3.2.0-rc.1', { latest: '4.0.0', rc: '4.1.0-rc.1' }, /maintainer/u],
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
  for (const left of versions) {
    for (const right of versions) {
      expect([left, right, compareVersions(left, right)]).toEqual([
        left,
        right,
        semver.compare(left, right),
      ]);
    }
  }
  // Beyond Number.MAX_SAFE_INTEGER, where the semver package refuses to parse.
  expect(compareVersions('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1);
});

test.each([
  ['3.0.0', { latest: '3.0.0' }, 'latest'],
  ['3.1.0-rc.1', { latest: '3.0.0', rc: '3.1.0-rc.1' }, 'rc'],
  ['3.0.0', { latest: '3.0.1' }, 'none'],
  ['3.1.0-rc.1', { latest: '3.0.0', rc: '3.1.0-rc.2' }, 'none'],
])('the published %s with dist-tags %j has the dist-tag %s', (version, distTags, tag) => {
  expect(publishedDistTag({ version, distTags })).toBe(tag);
});

const registry = 'https://registry.example/';
const published = { versions: { '2.7.7': {} }, 'dist-tags': { latest: '2.7.7' } };
const answer = (body, init) => () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), init);

test('reads the versions and dist-tags past the registry cache, and writes nothing', async () => {
  const calls = [];
  const request = (url, init) => {
    calls.push([String(url), init.method ?? 'GET']);
    return Response.json({
      versions: { '2.7.7': {}, '3.0.0-rc.4': {} },
      'dist-tags': { latest: '2.7.7', rc: '3.0.0-rc.4' },
    });
  };
  expect(await readRegistryPackage({ name: 'permitio', registry, request })).toEqual({
    versions: ['2.7.7', '3.0.0-rc.4'],
    distTags: { latest: '2.7.7', rc: '3.0.0-rc.4' },
  });
  expect(calls).toEqual([['https://registry.example/permitio?write=true', 'GET']]);
});

test.each([
  ['a missing package', answer(published, { status: 404 })],
  ['a registry failure', answer(published, { status: 503 })],
  ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
  ['malformed output', answer('not json')],
  ['a document that is not an object', answer([])],
  ['no versions', answer({ 'dist-tags': { latest: '2.7.7' } })],
  ['an empty list of versions', answer({ ...published, versions: {} })],
  ['no dist-tags', answer({ versions: { '2.7.7': {} } })],
  ['no latest', answer({ ...published, 'dist-tags': { rc: '3.0.0-rc.4' } })],
  ['a non-string latest', answer({ ...published, 'dist-tags': { latest: 3 } })],
  ['a non-string tag', answer({ ...published, 'dist-tags': { latest: '2.7.7', rc: null } })],
])('%s is an error and never reads as "not published"', async (_name, request) => {
  await expect(readRegistryPackage({ name: 'permitio', registry, request })).rejects.toThrow();
});

test('the publish workflow passes the chosen tag to npm publish', () => {
  const workflow = readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8');
  expect(workflow).toContain('node scripts/npm-dist-tag.mjs');
  expect(workflow).toContain('id: dist-tag');
  expect(workflow).toContain('DIST_TAG: ${{ steps.dist-tag.outputs.tag }}');
  expect(workflow).toContain('--tag "$DIST_TAG"');
  expect(workflow).not.toMatch(/--tag rc\b/u);
  expect(workflow).not.toContain('latest-');
});

/** Reads one value from a GITHUB_OUTPUT file, accepting `key=value` and heredoc forms. */
function outputValue(contents, key) {
  const lines = contents.split('\n');
  const index = lines.findIndex(
    (line) => line.startsWith(`${key}=`) || line.startsWith(`${key}<<`),
  );
  if (index === -1) return;
  const line = lines[index];
  if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  const delimiter = line.slice(`${key}<<`.length);
  const end = lines.indexOf(delimiter, index + 1);
  if (end === -1) throw new Error(`Unterminated heredoc output ${key}.`);
  return lines.slice(index + 1, end).join('\n');
}

/** Runs the CLI against a registry that gives every request the same answer. */
async function runCli(env, { status = 200, body = published } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const directory = mkdtempSync(join(tmpdir(), 'permit-dist-tag-'));
  onTestFinished(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const output = join(directory, 'github-output');
  const result = await new Promise((done) => {
    execFile(
      process.execPath,
      [resolve('scripts/npm-dist-tag.mjs')],
      {
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          NPM_CONFIG_REGISTRY: `http://127.0.0.1:${server.address().port}/`,
          ...env,
        },
      },
      (error, stdout, stderr) => done({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
  const outputs = existsSync(output) ? readFileSync(output, 'utf8') : '';
  return {
    result,
    requests,
    written: { published: outputValue(outputs, 'published'), tag: outputValue(outputs, 'tag') },
  };
}

const nothingWritten = { published: undefined, tag: undefined };

test.each([
  ['3.0.0', 'false', 'latest'],
  ['3.1.0-rc.1', 'true', 'rc'],
])('the CLI chooses a dist-tag for %s, which npm does not have', async (version, pre, tag) => {
  const { result, requests, written } = await runCli({
    RELEASE_VERSION: version,
    IS_PRERELEASE: pre,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(written).toEqual({ published: 'false', tag });
  expect(requests).toEqual(['GET /permitio?write=true']);
});

test.each([
  ['is the latest', { latest: '3.0.0' }, 'latest'],
  ['a newer release replaced', { latest: '3.0.1' }, 'none'],
])('the CLI reports a version that npm has and that %s', async (_name, distTags, tag) => {
  const { result, written } = await runCli(
    { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'false' },
    { body: { versions: { '2.7.7': {}, '3.0.0': {}, '3.0.1': {} }, 'dist-tags': distTags } },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('npm already has permitio 3.0.0');
  expect(written).toEqual({ published: 'true', tag });
});

test.each([
  ['404', { status: 404, body: { error: 'Not found' } }],
  ['503', { status: 503 }],
  ['an empty document', { body: {} }],
  ['a newer latest', { body: { versions: { '3.1.0': {} }, 'dist-tags': { latest: '3.1.0' } } }],
])('the CLI writes no output when the registry answers with %s', async (_name, registryAnswer) => {
  const { result, requests, written } = await runCli(
    { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'false' },
    registryAnswer,
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Cannot choose the npm dist-tag');
  expect(requests).toHaveLength(1);
  expect(written).toEqual(nothingWritten);
});

test.each([
  ['unknown', { RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'unknown' }],
  ['unset', { RELEASE_VERSION: '3.0.0' }],
])('the CLI refuses an %s IS_PRERELEASE before it asks the registry', async (_name, env) => {
  const { result, requests, written } = await runCli(env);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('RELEASE_VERSION and IS_PRERELEASE must be set');
  expect(requests).toEqual([]);
  expect(written).toEqual(nothingWritten);
});

test('the CLI refuses a prerelease flag that disagrees with the version', async () => {
  const { result, requests } = await runCli({ RELEASE_VERSION: '3.0.0', IS_PRERELEASE: 'true' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('prerelease setting does not match');
  expect(requests).toEqual([]);
});
