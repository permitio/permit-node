import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

/** The repository root, whose package.json names the package `permitio`. */
const PACKAGE_ROOT = path.resolve(__dirname, '../../..');

const PACKAGE_VERSION = (
  JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;

/** The header value the built package must send: `node:` and the package's own version. */
export const expectedSdkHeader = `node:${PACKAGE_VERSION}`;

/** The probe's `npm_package_version`, as a host application's `npm start` would set it. */
const HOST_APPLICATION_VERSION = '0.0.0-host-application';

const MARKER = 'PERMITIO_PROBE ';

// Sends one real check to a local PDP stub and returns the distinct X-Permit-SDK-Version values.
const HEADER_CAPTURE = `
async function capturedSdkHeaders() {
  const seen = [];
  const pdp = createServer((request, response) => {
    seen.push(request.headers['x-permit-sdk-version']);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"allow":true}');
  });
  await new Promise((resolve) => pdp.listen(0, '127.0.0.1', resolve));
  try {
    const url = 'http://127.0.0.1:' + pdp.address().port;
    await new Permit({ token: 'test-token', pdp: url }).check('alice', 'read', 'doc');
  } finally {
    pdp.close();
  }
  return [...new Set(seen)];
}
`;

// Shared by both formats: construct a Permit and print what a consumer would see.
const REPORT = `
const permit = new Permit({ token: 'test-token', pdp: 'http://localhost:7766' });
${HEADER_CAPTURE}
(async () => {
console.log(${JSON.stringify(MARKER)} + JSON.stringify({
  sdkVersionHeaders: await capturedSdkHeaders(),
  resolved: realpathSync(resolved),
  names: { Permit: Permit.name, ApiClient: ApiClient.name, ElementsClient: ElementsClient.name },
  members: {
    check: typeof permit.check,
    api: typeof permit.api,
    elements: typeof permit.elements,
    users: typeof permit.api.users,
    resources: typeof permit.api.resources,
    roles: typeof permit.api.roles,
  },
  config: { token: permit.config.token, pdp: permit.config.pdp },
}));
})();
`;

const ESM_PROBE = `
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ApiClient, ElementsClient, Permit } from 'permitio';
const resolved = fileURLToPath(import.meta.resolve('permitio'));
${REPORT}`;

const CJS_PROBE = `
const { realpathSync } = require('node:fs');
const { createServer } = require('node:http');
const { ApiClient, ElementsClient, Permit } = require('permitio');
const resolved = require.resolve('permitio');
${REPORT}`;

async function runProbe(format: 'esm' | 'cjs'): Promise<unknown> {
  const args = format === 'esm' ? ['--input-type=module', '-e', ESM_PROBE] : ['-e', CJS_PROBE];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    // `pnpm test` sets it to the SDK's own version, which would hide a fallback to it.
    env: { ...process.env, npm_package_version: HOST_APPLICATION_VERSION },
  });
  const report = stdout.split('\n').find((line) => line.startsWith(MARKER));
  if (report === undefined) {
    throw new Error(`The ${format} probe printed no report. Output:\n${stdout}`);
  }
  return JSON.parse(report.slice(MARKER.length));
}

const probes = new Map<'esm' | 'cjs', Promise<unknown>>();

/**
 * Loads the built package in a separate Node process the way a consumer does: by package name,
 * so Node resolves it through the `exports` map. Vitest transforms the `.mjs` files it imports
 * itself, so only a child process exercises Node's own ESM loader. The child runs from the
 * repository root, where Node lets a package import itself by name.
 *
 * Each format is loaded once per test file; every test that awaits a failed load fails with the
 * child's error.
 *
 * @param format - `esm` uses a static `import` in Node's ESM loader, `cjs` uses `require`.
 * @returns The parsed report: the real path Node resolved `permitio` to (`resolved`), the
 *   exported class names (`names`), the `typeof` of Permit members (`members`) and the
 *   constructed Permit's `config` token and pdp, and `sdkVersionHeaders`, the distinct
 *   X-Permit-SDK-Version values the built package sent to a local PDP stub.
 */
export function probePackage(format: 'esm' | 'cjs'): Promise<unknown> {
  let probe = probes.get(format);
  if (probe === undefined) {
    probe = runProbe(format);
    probes.set(format, probe);
  }
  return probe;
}

/** The real path of a file in the package build output. */
export function builtFile(name: string): string {
  return realpathSync(path.join(PACKAGE_ROOT, 'build', name));
}
