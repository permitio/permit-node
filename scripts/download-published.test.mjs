import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { downloadPublished } from '#scripts/download-published.mjs';

const version = '3.0.0';

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-published-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Packs a small permitio package, as the bytes npm serves for the release. */
function archiveBytes() {
  const directory = temporaryDirectory();
  mkdirSync(join(directory, 'package'));
  writeFileSync(
    join(directory, 'package/package.json'),
    JSON.stringify({ name: 'permitio', version }),
  );
  const packed = spawnSync('tar', ['-czf', 'permitio.tgz', 'package'], { cwd: directory });
  expect(packed.status).toBe(0);
  return readFileSync(join(directory, 'permitio.tgz'));
}

/**
 * Runs an npm registry that lists the release from the given read of the package on, and lets the
 * caller answer a request first. Its answers may be cached for 300 seconds, as npm's may.
 */
async function startRegistry({ listedFromRead = 1, answerFirst = () => false } = {}) {
  const bytes = archiveBytes();
  const reads = { document: 0, archive: 0 };
  const server = createServer((request, response) => {
    const base = `http://127.0.0.1:${server.address().port}/permitio`;
    const kind = request.url.endsWith('.tgz') ? 'archive' : 'document';
    reads[kind] += 1;
    if (answerFirst({ kind, read: reads[kind], response })) return;
    if (kind === 'archive') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
      return;
    }
    const listed = reads.document < listedFromRead ? ['2.7.7'] : ['2.7.7', version];
    const body = JSON.stringify({
      name: 'permitio',
      'dist-tags': { latest: listed.at(-1) },
      versions: Object.fromEntries(
        listed.map((release) => [
          release,
          {
            name: 'permitio',
            version: release,
            dist: {
              tarball: `${base}/-/permitio-${release}.tgz`,
              integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
            },
          },
        ]),
      ),
    });
    response
      .writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=300',
        etag: `"${createHash('sha256').update(body).digest('hex')}"`,
      })
      .end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => server.close());
  return { bytes, reads, url: `http://127.0.0.1:${server.address().port}/` };
}

/** Downloads with the npm on PATH, its own retries off, and records the waits between tries. */
async function download({ url, ...options }) {
  const directory = temporaryDirectory();
  const destination = join(directory, 'published');
  const waits = [];
  const outcome = await downloadPublished({
    version,
    destination,
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      NPM_CONFIG_REGISTRY: url,
      NPM_CONFIG_USERCONFIG: join(directory, 'npmrc'),
      NPM_CONFIG_CACHE: join(directory, 'cache'),
      NPM_CONFIG_FETCH_RETRIES: '0',
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    },
    sleep: (milliseconds) => {
      waits.push(milliseconds);
    },
    log: () => {},
    ...options,
  }).then(
    () => 'downloaded',
    (error) => error.message,
  );
  return { outcome, waits, file: join(destination, `permitio-${version}.tgz`) };
}

test('npm pack is tried again until the registry lists the version', async () => {
  const registry = await startRegistry({ listedFromRead: 3 });
  const { outcome, waits, file } = await download(registry);
  expect(outcome).toBe('downloaded');
  expect(waits).toEqual([15_000, 15_000]);
  expect(readFileSync(file).equals(registry.bytes)).toBe(true);
}, 60_000);

test.each([
  ['an archive that is not there yet', 'archive', ({ response }) => response.writeHead(404).end()],
  ['a 503', 'document', ({ response }) => response.writeHead(503).end()],
  ['a dropped connection', 'document', ({ response }) => response.destroy()],
])(
  'npm pack is tried again after %s',
  async (_name, kind, answer) => {
    const registry = await startRegistry({
      answerFirst: (request) => {
        if (request.kind !== kind || request.read !== 1) return false;
        answer(request);
        return true;
      },
    });
    const { outcome, waits } = await download(registry);
    expect(outcome).toBe('downloaded');
    expect(waits).toEqual([15_000]);
  },
  60_000,
);

test('an archive whose bytes differ from what the registry lists fails at once', async () => {
  const registry = await startRegistry({
    answerFirst: ({ kind, response }) => {
      if (kind !== 'archive') return false;
      response.writeHead(200).end('replaced bytes');
      return true;
    },
  });
  const { outcome, waits } = await download(registry);
  expect(outcome).toContain('EINTEGRITY');
  expect(waits).toEqual([]);
}, 60_000);

test('a refusal by the registry fails at once', async () => {
  const registry = await startRegistry({
    answerFirst: ({ response }) => {
      response.writeHead(403).end('{}');
      return true;
    },
  });
  const { outcome, waits } = await download(registry);
  expect(outcome).toContain('E403');
  expect(waits).toEqual([]);
}, 60_000);

/** Puts an npm on PATH that runs the given shell lines and counts its calls. */
function stubNpm(lines) {
  const directory = temporaryDirectory();
  writeFileSync(join(directory, 'npm'), `#!/bin/sh\necho called >> "$0.log"\n${lines}\n`, {
    mode: 0o700,
  });
  return {
    env: { PATH: directory + delimiter + process.env.PATH },
    calls: () => readFileSync(join(directory, 'npm.log'), 'utf8').trim().split('\n').length,
  };
}

test('the wait ends after ten minutes, which is longer than the registry cache', async () => {
  const npm = stubNpm('echo "npm error code ETARGET" >&2\nexit 1');
  let clock = 0;
  const { outcome } = await download({
    env: npm.env,
    now: () => clock,
    sleep: (milliseconds) => {
      clock += milliseconds;
    },
  });
  expect(outcome).toContain('npm still does not serve permitio 3.0.0 after 10 minutes');
  expect(outcome).toContain('Re-run failed jobs');
  expect(clock).toBe(600_000);
  expect(npm.calls()).toBe(41);
}, 60_000);

test('an npm that hangs is stopped and tried again', async () => {
  const npm = stubNpm(
    'if [ "$(wc -l < "$0.log")" -eq 1 ]; then exec sleep 30; fi\ntouch "$4/permitio-3.0.0.tgz"',
  );
  const { outcome, waits } = await download({ env: npm.env, attemptMs: 500 });
  expect(outcome).toBe('downloaded');
  expect(waits).toEqual([15_000]);
}, 20_000);

test('an npm that cannot start, or names no error code, fails at once', async () => {
  const missing = await download({ env: { PATH: temporaryDirectory() } });
  expect(missing.outcome).toContain('ENOENT');
  expect(missing.waits).toEqual([]);
  const silent = await download({ env: stubNpm('exit 1').env });
  expect(silent.outcome).toContain('npm pack failed');
  expect(silent.waits).toEqual([]);
});

test('the CLI needs a version and a destination', () => {
  const script = resolve('scripts/download-published.mjs');
  const result = spawnSync(process.execPath, [script, version], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Usage: node scripts/download-published.mjs');
  expect(existsSync('undefined')).toBe(false);
});
