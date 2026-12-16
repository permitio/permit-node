import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const sourceScript = resolve('skills/permit-node-3-migration/scripts/scan.mjs');
const skillSource = resolve('skills/permit-node-3-migration');
let script;
let scan;
let NOT_DETECTED;
let decoyRoot;
let toolDirectory;
const directories = [];

// Packages named like the scanner's prerequisites in an ancestor node_modules, where Node's
// default resolution would find them if the skill's own install were missing. Loading one
// writes the marker file and throws.
async function plantDecoys(root) {
  for (const name of ['typescript', 'semver']) {
    const directory = join(root, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    const version = name === 'typescript' ? '6.0.3' : '7.8.6';
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name, version, main: 'index.js' }),
    );
    await writeFile(
      join(directory, 'index.js'),
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', '..', " +
        "'DECOY_LOADED'), 'yes'); throw new Error('DECOY_LOADED');\n",
    );
  }
}

async function copySkill(target) {
  await mkdir(join(target, 'scripts'), { recursive: true });
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'compiler-lock.yaml']) {
    await cp(join(skillSource, name), join(target, name));
  }
  await cp(sourceScript, join(target, 'scripts/scan.mjs'));
}

// A loadable compiler at the pinned version, so the semver check is the one that fails.
async function stubCompiler(skill) {
  const directory = join(skill, 'node_modules', 'typescript');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'package.json'),
    JSON.stringify({ name: 'typescript', version: '6.0.3', main: 'index.js' }),
  );
  await writeFile(join(directory, 'index.js'), "module.exports = { version: '6.0.3' };\n");
}

/**
 * Copies the skill with its installed prerequisites behind packages of the same name and version,
 * where the compiler counts the files it parses in `parsed`. The real compiler's exports are
 * read-only, so its createSourceFile cannot be replaced in place.
 */
async function countingSkill() {
  const skill = join(decoyRoot, 'counting');
  await copySkill(skill);
  const installed = createRequire(join(toolDirectory, 'package.json'));
  const sources = {
    semver: 'module.exports = real;\n',
    typescript: `module.exports = {
  ...real,
  parsed: 0,
  createSourceFile(...args) {
    module.exports.parsed += 1;
    return real.createSourceFile(...args);
  },
};
`,
  };
  for (const [name, source] of Object.entries(sources)) {
    const directory = join(skill, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    const { version } = installed(`${name}/package.json`);
    await writeFile(
      join(directory, 'package.json'),
      JSON.stringify({ name, version, main: 'index.js' }),
    );
    const real = JSON.stringify(installed.resolve(name));
    await writeFile(join(directory, 'index.js'), `const real = require(${real});\n${source}`);
  }
  const compiler = createRequire(join(skill, 'package.json'))('typescript');
  const scanner = await import(pathToFileURL(join(skill, 'scripts/scan.mjs')).href);
  return { compiler, scan: scanner.scan };
}

beforeAll(async () => {
  decoyRoot = await mkdtemp(join(tmpdir(), 'permit-migration-scanner-root-'));
  await plantDecoys(decoyRoot);
  toolDirectory = join(decoyRoot, 'skill');
  const skill = skillSource;
  await mkdir(toolDirectory);
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'compiler-lock.yaml']) {
    await cp(join(skill, name), join(toolDirectory, name));
  }
  await cp(join(skill, 'compiler-lock.yaml'), join(toolDirectory, 'pnpm-lock.yaml'));
  await mkdir(join(toolDirectory, 'scripts'));
  script = join(toolDirectory, 'scripts/scan.mjs');
  await cp(sourceScript, script);
  const install = spawnSync('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
    cwd: toolDirectory,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (install.error || install.status !== 0) {
    throw new Error(
      `Copied scanner dependency install failed: ` +
        `${install.error?.message ?? install.stderr + install.stdout}`,
    );
  }
  ({ scan, NOT_DETECTED } = await import(pathToFileURL(script).href));
}, 125_000);

afterAll(async () => {
  if (decoyRoot) {
    // Every scan in this file ran beneath the decoys; none may have been loaded.
    await expect(readFile(join(decoyRoot, 'DECOY_LOADED'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await rm(decoyRoot, { recursive: true });
  }
});

async function project(files) {
  const path = await mkdtemp(join(tmpdir(), 'permit-migration-scan-'));
  directories.push(path);
  for (const [name, text] of Object.entries(files)) {
    const target = join(path, name);
    await mkdir(resolve(target, '..'), { recursive: true });
    await writeFile(target, text);
  }
  return path;
}

afterEach(async () => {
  for (const path of directories.splice(0)) await rm(path, { recursive: true });
});

const construct = "import { Permit } from 'permitio'; const p = new Permit({ token: 'opaque' });";

describe('customer migration scanner', () => {
  it.each([
    "import Permit from 'permitio'; const p = new Permit({ token: 'opaque' });",
    "import { Permit as Auth } from 'permitio'; const p = new Auth({ token: 'opaque' });",
    "import * as SDK from 'permitio'; const p = new SDK.Permit({ token: 'opaque' });",
    "const { Permit: Auth } = require('permitio'); const p = new Auth({ token: 'opaque' });",
    "const SDK = require('permitio'); const p = new SDK.Permit({ token: 'opaque' });",
    "const SDK = await import('permitio'); const p = new SDK.Permit({ token: 'opaque' });",
    "import SDK = require('permitio'); const p = new SDK.Permit({ token: 'opaque' });",
  ])('recognizes SDK construction provenance: %s', async (prefix) => {
    const path = await project({ 'customer.ts': `${prefix} p.api.getUser('u');` });
    const report = await scan(path);
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({ id: 'A1', line: 1 }));
  });

  it.each([
    "const client = p; const api = client.api; api.getUser('u');",
    "const { api: a } = p; a['getUser']('u');",
    "const { getUser: get } = p.api; get('u');",
    "p.api?.['getUser']?.('u');",
    "const methods = p.api.getMethods(); methods.getUser('u');",
    "const a = p.api; const other = a; other.getUser('u');",
    'const {api:{listUsers}} = p; await listUsers();',
    'const groups = p.api.actionGroups; useElsewhere(groups);',
  ])('preserves local alias and literal member provenance: %s', async (source) => {
    const report = await scan(await project({ 'customer.mts': `${construct} ${source}` }));
    expect(report.findings.some((item) => item.id === 'A1')).toBe(true);
    expect(report.exitCode).toBe(1);
  });

  it('tracks nested grouped results without labeling the supported call removed', async () => {
    const source = `${construct}
      const {api:{users:{unassignRole}}} = p;
      const result = await unassignRole({}); result.data;`;
    const report = await scan(await project({ 'customer.ts': source }));
    expect(report.findings.some((item) => item.id === 'A3')).toBe(true);
    expect(report.findings.some((item) => item.id === 'A1')).toBe(false);
    expect(report.exitCode).toBe(1);
  });

  it.each([
    "import { IPermitClient } from 'permitio';" +
      " function f(p: IPermitClient) { p.api.getUser('u'); }",
    "import { IPermitApi } from 'permitio'; function f(a: IPermitApi) { a.getUser('u'); }",
    "import { ApiClient } from 'permitio'; const a = new ApiClient(c, l); a.getUser('u');",
    "import { IPermitApi } from 'permitio'; function f({getUser}: IPermitApi) { getUser('u'); }",
    "import * as SDK from 'permitio'; function f(p: SDK.Permit) { p.api.getUser('u'); }",
    "import { Permit } from 'permitio'; (unknown as Permit).api.getUser('u');",
    "import { Permit } from 'permitio'; let p; p = new Permit(); p.api.getUser('u');",
    "function app(p: import('permitio').Permit) { p.api.listUsers(); }",
    "import type { Permit } from 'permitio';" +
      ' function app(p: Permit | undefined) { p?.api.listUsers(); }',
    "import * as SDK from 'permitio'; import P = SDK.Permit; new P().api.listUsers();",
  ])('recognizes SDK typed/direct clients: %s', async (source) => {
    const report = await scan(await project({ 'customer.ts': source }));
    expect(report.findings.some((item) => item.id === 'A1')).toBe(true);
  });

  it.each([
    "p.api[key]('u');",
    "let client = p; client = unrelated; client.api.getUser('u');",
    'sendElsewhere(p);',
    'export default p;',
    'export const api = p.api;',
    'const client = flag ? p : unrelated; client.api.getUser();',
    'const client = p || unrelated; client.api.getUser();',
    'let client; client = p; client = unrelated; client.api.getUser();',
    'const {...rest} = p.api; rest.getUser();',
    'returnValue({ client: p });',
    'returnValue([p.api]);',
    'returnValue({ ...p.api });',
    'function getUsers() { return p.api.users; }' +
      ' const result = await getUsers().unassignRole({}); result.data;',
    'const box = {}; box.client = p; box.client.api.getUser();',
    'const box = []; box[0] = p.api; box[0].getUser();',
    'class App { constructor() { this.client = p; } run() { this.client.api.getUser(); } }',
    "class App { client = new Permit({token:'opaque'}); run() {this.client.api.getUser();} }",
    'let a; ({api:a}=p); a.getUser();',
    'let a; a??=p.api; a.getUser();',
    'throw p.api;',
    'function* stream() { yield p.api; }',
    'class Child extends Permit {}; new Child().api.getUser();',
  ])('requires review for known unresolved/dynamic/escaped SDK sites: %s', async (source) => {
    const report = await scan(await project({ 'customer.ts': `${construct} ${source}` }));
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        id: 'A1',
        classification: 'REVIEW_REQUIRED',
      }),
    );
  });

  it.each([
    "import type { Permit } from 'permitio';" +
      " function app(p: Pick<Permit, 'api'>) { p.api.getUser(); }",
    "import type { Permit } from 'permitio';" +
      ' function app<T extends Permit>(p: T) { p.api.getUser(); }',
    "import('permitio').then(({Permit}) => {new Permit({token:'opaque'}).api.getUser();});",
    "import { Permit } from 'permitio';" +
      " class App { constructor() {this.client = new Permit({token:'opaque'});} }",
    "import type { Permit } from 'permitio'; function app(p: Holder<Permit>) {p.api.getUser();}",
    "import type { Permit } from 'permitio'; function app(p: Permit[]) {p[0].api.getUser();}",
    "import type { Permit } from 'permitio'; function app(p: Permit['api']) {p.getUser();}",
  ])('qualifies known unsupported SDK type/import boundaries: %s', async (source) => {
    const report = await scan(await project({ 'customer.ts': source }));
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(1);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', classification: 'REVIEW_REQUIRED' }),
    );
  });

  it('ignores unrelated lookalikes, strings, comments and shadowed imported bindings', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct}
      p.api.users.get('u');
      function other(Permit: any) { new Permit().api.getUser('u'); }
      function local(p: any) { p.api.getUser('u'); }
      const unrelated = { api: { getUser() {} } }; unrelated.api.getUser();
      const box = {}; box.client = unrelated; box.client.api.getUser();
      class App { client = unrelated; run() {this.client.api.getUser();} }
      function typed<T extends Other>(x: Pick<Other, 'api'>) {x.api.getUser();}
      function collections(x: Other[], y: Other['api']) {x[0].api.getUser();y.getUser();}
      class Derived extends Other {}; new Derived().api.getUser();
      let alias; ({api:alias} = unrelated); alias ??= unrelated.api;
      function* stream() {yield unrelated.api;} function fail() {throw unrelated.api;}
      import('permitio-other').then(({Permit}) => {new Permit().api.getUser();});
      const text = 'p.api.getMethods()'; // p.api.getUser('u');
    `,
      }),
    );
    expect(report.findings).toEqual([]);
    expect(report.exitCode).toBe(0);
  });

  it('ignores shadowed require and similarly named packages', async () => {
    const report = await scan(
      await project({
        'customer.js': `
      function other(require) { const SDK = require('permitio'); new SDK.Permit().api.getUser(); }
      import { Permit } from 'permitio-other'; new Permit().api.getUser();
      import { createRequire } from 'other-loader'; const load = createRequire(import.meta.url);
      new (load('permitio').Permit)().api.getUser();
      import { Permit as Remote } from 'https://esm.sh/permitio-other@1';
      new Remote().api.getUser();
    `,
      }),
    );
    expect(report.findings).toEqual([]);
  });

  it.each([
    'users.unassignRole',
    'roleAssignments.unassign',
    'relationshipTuples.delete',
    'conditionSetRules.delete',
    'resourceRoles.deleteRoleDerivation',
  ])('reports a read of the result %s no longer returns', async (method) => {
    const call = `const result = await p.api.${method}({});`;
    const unread = await scan(await project({ 'customer.ts': `${construct} ${call}` }));
    expect(unread.findings).toEqual([]);
    const read = await scan(await project({ 'customer.ts': `${construct} ${call} result.data;` }));
    expect(read.findings).toEqual([expect.objectContaining({ id: 'A3' })]);
  });

  it('reports selected result/config/error migrations on actual SDK-derived values', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct}
      import { PermitApiError, EnvironmentCopyConflictStrategyEnum, Statistics } from 'permitio';
      const page = await p.api.users.list(); page.length;
      const result = await p.api.users.unassignRole({}); result.data;
      const bulk = await p.api.users.bulkUserCreate([]); bulk.operations;
      const config = p.config; config.token = 'new';
      const context = config.apiContext; context.level;
      function failure(error: PermitApiError<{secret: string}>) { error.originalError.request; }
    `,
      }),
    );
    expect(new Set(report.findings.map((item) => item.id))).toEqual(
      new Set(['A3', 'T2', 'F2', 'A2', 'E2', 'T1', 'T3']),
    );
  });

  it.each([
    [
      'p.api.listTenants(2);',
      'api.tenants.list({ ...(page !== undefined && { page }), perPage: 30 })',
    ],
    ['p.api.listTenants();', 'api.tenants.list({ perPage: 30 })'],
    [
      'const { listTenants } = p.api; listTenants(2);',
      'api.tenants.list({ ...(page !== undefined && { page }), perPage: 30 })',
    ],
  ])('hints a replacement that keeps the 2.x request for %s', async (call, replacement) => {
    const report = await scan(await project({ 'customer.ts': `${construct} ${call}` }));
    expect(report.findings.filter((item) => item.id === 'A1')).toEqual([
      expect.objectContaining({
        classification: 'MECHANICAL',
        action: `Use ${replacement}; verify arguments and result shape.`,
      }),
    ]);
  });

  it.each([
    ['p.api.listRoles();', 'api.roles.list()'],
    [
      "p.api.getAssignedRoles('u', tenant);",
      'api.users.getAssignedRoles({ user, ...(tenant !== undefined && { tenant }) })',
    ],
  ])('reviews the larger first page of the replacement for %s', async (call, replacement) => {
    const report = await scan(await project({ 'customer.ts': `${construct} ${call}` }));
    expect(report.findings.filter((item) => ['A1', 'A3'].includes(item.id))).toEqual([
      expect.objectContaining({
        id: 'A1',
        classification: 'MECHANICAL',
        action: `Use ${replacement}; verify arguments and result shape.`,
      }),
      expect.objectContaining({
        id: 'A3',
        classification: 'REVIEW_REQUIRED',
        action: expect.stringContaining('pass perPage explicitly'),
      }),
    ]);
  });

  it.each([
    ['users.list()', 1],
    ["users.list({ search: 'a' })", 1],
    ['users.list({ perPage: 30 })', 0],
    ['tenants.list()', 1],
    ['tenants.list({ page: 2, perPage: 30 })', 0],
    ["tenants.listTenantUsers({ tenantKey: 't' })", 1],
    ["tenants.listTenantUsers({ tenantKey: 't', perPage: 30 })", 0],
    ['resourceInstances.list()', 1],
    ['resourceInstances.list({ perPage })', 0],
    ['relationshipTuples.list({ ...filters })', 1],
    ['relationshipTuples.list({ ...filters, perPage: 30 })', 0],
    ['relationshipTuples.list(filters)', 1],
    ['users.list({ perPage: undefined })', 1],
    ['resourceInstances.listDetailed()', 0],
    ['roles.list()', 0],
  ])('reviews the omitted page size of grouped %s', async (call, count) => {
    const report = await scan(
      await project({
        'customer.ts': `${construct} const filters = {}; const perPage = 30; await p.api.${call};`,
      }),
    );
    expect(report.findings.filter((item) => item.id === 'A3')).toEqual(
      Array.from({ length: count }, () =>
        expect.objectContaining({
          classification: 'REVIEW_REQUIRED',
          action: expect.stringContaining('perPage'),
        }),
      ),
    );
  });

  it('reviews the omitted page size through a destructured grouped method', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct} const { list } = p.api.tenants; await list();`,
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A3', action: expect.stringContaining('perPage') }),
    );
  });

  it('finds removed named/CJS exports and deep entry imports', async () => {
    const report = await scan(
      await project({
        'customer.ts': `
      import { DeprecatedApiClient, ContextTransform } from 'permitio';
      import model from 'permitio/build/openapi';
      const { IDeprecatedPermitApi } = require('permitio');
    `,
      }),
    );
    expect(report.findings.filter((item) => item.id === 'A2')).toHaveLength(3);
    expect(report.findings.filter((item) => item.id === 'C2')).toHaveLength(1);
  });

  it('reports constructor, OPA hook and all-tenants review sites', async () => {
    const report = await scan(
      await project({
        'customer.ts': `
      import { Permit } from 'permitio';
      const p = new Permit({ token: '', opaAxiosInstance: transport });
      p.checkAllTenants('u', 'read', 'document');
    `,
      }),
    );
    expect(new Set(report.findings.map((item) => item.id))).toEqual(new Set(['F1', 'W2', 'W3']));
  });

  it('detects old dependency and runtime metadata separately from source', async () => {
    const report = await scan(
      await project({
        'customer.ts': "import { Permit } from 'npm:permitio';",
        'package.json': JSON.stringify({
          dependencies: { permitio: '^2.7.5' },
          engines: { node: '>=18' },
        }),
        '.node-version': '22.12.0',
        Dockerfile: 'FROM node:20.0.0-alpine',
        '.tool-versions': 'nodejs 21.0.0',
      }),
    );
    expect(report.findings.filter((item) => item.id === 'P1')).toHaveLength(1);
    expect(report.findings.filter((item) => item.id === 'C1')).toHaveLength(4);
  });

  it('keeps explicit target metadata and exact supported runtime pins clean', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct} p.api.users.get('u');`,
        'package.json': JSON.stringify({
          dependencies: { permitio: '^3.0.0' },
          engines: { node: '>=22.13.0' },
        }),
        '.nvmrc': '22.13.0',
        Dockerfile: 'FROM node:24.0.0-alpine',
      }),
    );
    expect(report.exitCode).toBe(0);
  });

  it.each(['^22.13.0 || ^24.0.0', '^23.0.0', '>=25.0.0', '26.x', '>=22.13.0 <27'])(
    'accepts customer engine ranges contained in the supported Node range: %s',
    async (node) => {
      const report = await scan(
        await project({
          'customer.ts': 'const value = 1;',
          'package.json': JSON.stringify({ engines: { node } }),
        }),
      );
      expect(report.exitCode).toBe(0);
      expect(report.findings).toEqual([]);
    },
  );

  it.each(['>=22', '22.x', '>=20 || >=25', '<22.13.0', '*', 'not-a-range', 26])(
    'requires review for engines admitting unsupported or unspecified Node versions: %s',
    async (node) => {
      const report = await scan(
        await project({
          'customer.ts': 'const value = 1;',
          'package.json': JSON.stringify({ engines: { node } }),
        }),
      );
      expect(report.exitCode).toBe(1);
      expect(report.findings).toContainEqual(
        expect.objectContaining({ id: 'C1', classification: 'REVIEW_REQUIRED' }),
      );
    },
  );

  it.each(['22.13.0', '23.0.0', '25.0.0', '26.11.0', '27.0.0'])(
    'accepts literal pins across supported Node majors: %s',
    async (node) => {
      const report = await scan(
        await project({
          'customer.ts': 'const value = 1;',
          '.node-version': node,
          '.nvmrc': `v${node}`,
          '.tool-versions': `nodejs ${node}`,
          Dockerfile: `FROM node:${node}-alpine`,
        }),
      );
      expect(report.exitCode).toBe(0);
      expect(report.findings).toEqual([]);
    },
  );

  it.each(['22.12.9', '20.0.0', '026.0.0', '26', '26.0.0-rc.1'])(
    'requires review for unsupported or ambiguous literal runtime pins: %s',
    async (node) => {
      const report = await scan(
        await project({ 'customer.ts': 'const value = 1;', '.node-version': node }),
      );
      expect(report.exitCode).toBe(1);
      expect(report.findings).toContainEqual(expect.objectContaining({ id: 'C1' }));
    },
  );

  it.each([
    '22.13.0-rc.1',
    '26.11.0-beta.1',
    '26.11.0-alpine-rc.1',
    '26.11.0-custom',
    '26.11.0@sha256:invalid',
    `22.13.0-rc.1@sha256:${'a'.repeat(64)}`,
  ])('requires review for prerelease or ambiguous Docker tags: %s', async (tag) => {
    const report = await scan(
      await project({ 'customer.ts': 'const value = 1;', Dockerfile: `FROM node:${tag}` }),
    );
    expect(report.exitCode).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({ id: 'C1' }));
  });

  it.each([
    '22.13.0',
    '26.11.0-alpine',
    '26.11.0-alpine3.23',
    '26.11.0-bookworm',
    '26.11.0-bookworm-slim',
    '26.11.0-trixie-slim',
    '26.11.0-slim',
    `26.11.0@sha256:${'a'.repeat(64)}`,
    `26.11.0-alpine@sha256:${'b'.repeat(64)}`,
  ])('accepts stable Docker tags with recognized distributions and digests: %s', async (tag) => {
    const report = await scan(
      await project({ 'customer.ts': 'const value = 1;', Dockerfile: `FROM node:${tag}` }),
    );
    expect(report.exitCode).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it.each([
    'FROM --platform=linux/arm64 node:20.0.0-alpine AS final',
    'from --platform=linux/amd64 node:22.12.9',
    'FROM --platform=$BUILDPLATFORM node:26.11.0',
    'FROM --platform=${TARGETPLATFORM} node:26.11.0',
    'FROM --platform=linux/arm64 ${BASE_IMAGE} AS final',
    'FROM --platform=linux/arm64 node:${NODE_VERSION}',
    'FROM --platform linux/arm64 node:26.11.0',
    'FROM --platform=linux/arm64 docker.io/library/node:20.0.0',
  ])('reviews every unsupported or ambiguous Docker stage: %s', async (stage) => {
    const report = await scan(
      await project({
        'customer.ts': 'const value = 1;',
        Dockerfile: `FROM node:26.11.0 AS build\n${stage}\n`,
      }),
    );
    expect(report.exitCode).toBe(1);
    expect(report.findings).toContainEqual(expect.objectContaining({ id: 'C1' }));
  });

  it('accepts supported literal Node pins across platform-qualified Docker stages', async () => {
    const report = await scan(
      await project({
        'customer.ts': 'const value = 1;',
        Dockerfile: `FROM --platform=linux/arm64 node:22.13.0-alpine AS build
from --platform=linux/amd64 docker.io/library/node:26.11.0-bookworm-slim AS final`,
      }),
    );
    expect(report.exitCode).toBe(0);
    expect(report.findings).toEqual([]);
  });

  it.each([
    'FROM node AS final',
    'from library/node AS final',
    'FROM docker.io/node AS final',
    'FROM --platform=linux/amd64 docker.io/library/node AS final',
    `FROM node@sha256:${'a'.repeat(64)} AS final`,
    `from --platform=linux/arm64 node@sha256:${'a'.repeat(64)} AS final`,
    `FROM library/node@sha256:${'a'.repeat(64)} AS final`,
    `FROM --platform=linux/amd64 docker.io/library/node@sha256:${'a'.repeat(64)} AS final`,
    'FROM node: AS final',
    'FROM --platform=linux/amd64 node@ AS final',
  ])('reviews official Node stages without a literal stable version: %s', async (stage) => {
    const report = await scan(
      await project({
        'customer.ts': 'const value = 1;',
        Dockerfile: `FROM node:26.11.0 AS build\n${stage}\n`,
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(1);
    expect(report.failures).toEqual([]);
    expect(report.findings).toEqual([
      expect.objectContaining({ id: 'C1', classification: 'REVIEW_REQUIRED' }),
    ]);
  });

  it.each([
    'FROM node:26.11.0 AS node\nFROM node AS final',
    'FROM node:26.11.0 AS Node\nfrom --platform=linux/arm64 node AS final',
    'FROM node:26.11.0 AS build\nFROM build AS final',
    'FROM node:26.11.0 AS build\nFROM alpine:3.23 AS final',
    'FROM node:26.11.0 AS build\nFROM example/node:latest AS final',
  ])('keeps prior stage aliases and non-Node images clean: %s', async (dockerfile) => {
    const report = await scan(
      await project({ 'customer.ts': 'const value = 1;', Dockerfile: dockerfile }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(0);
    expect(report.failures).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it('makes partial parse failure incomplete even when migration findings exist', async () => {
    const report = await scan(
      await project({
        'old.ts': `${construct} p.api.getUser('u');`,
        'broken.ts': 'function broken( {',
      }),
    );
    expect(report.findings.some((item) => item.id === 'A1')).toBe(true);
    expect(report.status).toBe('INCOMPLETE');
    expect(report.exitCode).toBe(2);
    expect(report.failures).not.toEqual([]);
  });

  it.each([
    { 'component.vue': '<script>new Permit()</script>', 'ok.ts': 'const x = 1;' },
    { 'package.json': '{invalid', 'ok.ts': 'const x = 1;' },
    { 'README.md': 'No source in this project.' },
    { 'package.json': '{"dependencies": []}', 'ok.ts': 'const x = 1;' },
    { 'package.json': '{"engines": "node22"}', 'ok.ts': 'const x = 1;' },
    { 'package.json': '{"peerDependencies": null}', 'ok.ts': 'const x = 1;' },
  ])('does not report clean for unsupported/malformed/empty inputs', async (files) => {
    const report = await scan(await project(files));
    expect(report.status).toBe('INCOMPLETE');
    expect(report.exitCode).toBe(2);
  });

  it('does not follow symlinks or dependency/build exclusions', async () => {
    const path = await project({
      'customer.ts': 'const x = 1;',
      'package.json': '{}',
      'node_modules/dep.ts': `${construct} p.api.getUser('u');`,
      'dist/bundle.js': `${construct} p.api.getUser('u');`,
    });
    await symlink(path, join(path, 'loop'));
    await symlink(tmpdir(), join(path, 'escape'));
    const report = await scan(path);
    expect(report.findings).toEqual([]);
    expect(report.exitCode).toBe(2);
    expect(report.excluded.map((item) => item.path)).toEqual([
      'dist',
      'escape',
      'loop',
      'node_modules',
    ]);
    expect(report.failures[0].reason).toContain('escapes');
  });

  it('does not execute target code, scripts or target dependencies', async () => {
    const path = await project({
      'customer.js': `throw new Error('MUST NOT EXECUTE');
      const { Permit } = require('permitio'); new Permit().api.getUser('u');`,
      'package.json': JSON.stringify({ scripts: { prepare: 'touch EXECUTED' } }),
      'node_modules/permitio/index.js': "throw new Error('MUST NOT LOAD');",
    });
    const report = await scan(path);
    expect(report.findings.some((item) => item.id === 'A1')).toBe(true);
    await expect(readFile(join(path, 'EXECUTED'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns an actionable incomplete result for an unavailable root', async () => {
    const report = await scan(join(await project({}), 'missing'));
    expect(report.exitCode).toBe(2);
    expect(report.failures[0].reason).toContain('Cannot read scan root');
  });

  it('qualifies known SDK local-module indirection instead of declaring it clean', async () => {
    const report = await scan(
      await project({
        'client.ts': `${construct} export { p };`,
        'forward.ts': "export { p } from './client.js';",
        'use.ts': "import { p } from './forward.js'; p.api.getUser('u');",
      }),
    );
    expect(report.findings.map((item) => item.path)).toEqual(
      expect.arrayContaining(['client.ts', 'forward.ts', 'use.ts']),
    );
    expect(report.findings.every((item) => item.classification === 'REVIEW_REQUIRED')).toBe(true);
  });

  it.each([
    'function factory() { return p; } const value = factory(); value.api.getUser();',
    'module.exports = p;',
    'export { p };',
  ])('qualifies known SDK returns and exports: %s', async (source) => {
    const report = await scan(await project({ 'customer.ts': `${construct} ${source}` }));
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        id: 'A1',
        classification: 'REVIEW_REQUIRED',
      }),
    );
  });

  it('detects nested settings writes but permits live caller transport defaults', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct}
      p.config.log.level = 'silent';
      p.config.multiTenancy.defaultTenant = 'other';
      p.config = unrelated;
      p.config.axiosInstance.defaults.headers.common['X-Caller'] = 'live';
    `,
      }),
    );
    expect(report.findings.filter((item) => item.id === 'F2')).toHaveLength(3);
  });

  it('does not merge unrelated globals across independent source files', async () => {
    const report = await scan(
      await project({
        'sdk.js':
          "const { Permit } = require('permitio'); const p = new Permit(); p.api.users.get('u');",
        'other.js': "const p = { api: { getUser() {} } }; p.api.getUser('u');",
      }),
    );
    expect(report.findings).toEqual([]);
  });

  it.each(['latest', 'workspace:*', '^3.malformed', '>=2 <4'])(
    'reviews ambiguous dependency %s',
    async (version) => {
      const report = await scan(
        await project({
          'source.ts': 'const x = 1;',
          'package.json': JSON.stringify({ dependencies: { permitio: version } }),
        }),
      );
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          id: 'P1',
          classification: 'REVIEW_REQUIRED',
        }),
      );
    },
  );

  it('uses the documented real CLI status and parseable report', async () => {
    const path = await project({ 'customer.ts': `${construct} p.api.getUser('u');` });
    const result = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).status).toBe('COMPLETE');
    expect(result.stderr).toBe('');
  });

  const title = 'excludes build output only at a package root and scans same-named source folders';
  it(title, async () => {
    const sdk = `${construct} p.api.getUser('u');`;
    const report = await scan(
      await project({
        'package.json': '{}',
        'dist/bundle.js': sdk,
        'src/build/helper.ts': sdk,
        'packages/app/package.json': '{}',
        'packages/app/coverage/report.js': sdk,
        'packages/app/src/dist/tool.ts': sdk,
      }),
    );
    expect(report.excluded.map((item) => item.path)).toEqual(['dist', 'packages/app/coverage']);
    expect(new Set(report.findings.map((item) => item.path))).toEqual(
      new Set(['src/build/helper.ts', 'packages/app/src/dist/tool.ts']),
    );
    const bare = await scan(await project({ 'dist/bundle.js': sdk }));
    expect(bare.scanned).toEqual(['dist/bundle.js']);
    expect(bare.findings.some((item) => item.id === 'A1')).toBe(true);
  });

  it('scans extensionless Node shebang scripts under their real path', async () => {
    const report = await scan(
      await project({
        'bin/cli':
          "#!/usr/bin/env node\nconst { Permit } = require('permitio');\n" +
          "new Permit({ token: 'opaque' }).api.getUser('u');\n",
        'bin/tool':
          "#!/usr/bin/env -S npx tsx\nimport { Permit } from 'permitio';\n" +
          "const p: Permit = new Permit({ token: 'opaque' }); p.api.listUsers();\n",
        'bin/notes': 'plain text\n',
        '.env': '#!/usr/bin/env node\nTOKEN=never-read\n',
        LICENSE: 'MIT\n',
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.scanned).toEqual(['bin/cli', 'bin/tool']);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', path: 'bin/cli', line: 3 }),
    );
    expect(report.findings).toContainEqual(expect.objectContaining({ id: 'A1', path: 'bin/tool' }));
    expect(report.excluded.map((item) => item.path)).toEqual(['.env', 'bin/notes', 'LICENSE']);
  });

  it.each([
    ['an MDX document', 'docs/page.mdx', "import { Permit } from 'permitio';\n\n# Page\n"],
    ['inline HTML script', 'index.html', '<html><script type="module">run()</script></html>'],
  ])('reports %s it cannot parse as incomplete coverage', async (_name, file, text) => {
    const report = await scan(await project({ 'customer.ts': 'const x = 1;', [file]: text }));
    expect(report.status).toBe('INCOMPLETE');
    expect(report.exitCode).toBe(2);
    expect(report.failures).toContainEqual(expect.objectContaining({ path: file }));
  });

  it('keeps HTML that only references external scripts out of the coverage status', async () => {
    const report = await scan(
      await project({
        'customer.ts': 'const x = 1;',
        'index.html': '<html><script type="module" src="./customer.js"></script></html>',
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.excluded).toContainEqual(expect.objectContaining({ path: 'index.html' }));
  });

  it('records files over the size cap as incomplete without reading them', async () => {
    const report = await scan(
      await project({
        'customer.ts': `${construct} p.api.getUser('u');`,
        'large.ts': `const x = '${'x'.repeat(200)}';`,
        'large-notes': 'y'.repeat(200),
        'bin/large-cli': `#!/usr/bin/env node\n// ${'z'.repeat(200)}\n`,
      }),
      { maxFileBytes: 128 },
    );
    expect(report.status).toBe('INCOMPLETE');
    expect(report.exitCode).toBe(2);
    expect(report.failures.map((item) => item.path)).toEqual(['bin/large-cli', 'large.ts']);
    expect(report.failures[0].reason).toContain('128-byte scan limit');
    expect(report.excluded).toContainEqual(expect.objectContaining({ path: 'large-notes' }));
    expect(report.scanned).toEqual(['customer.ts']);
    expect(report.limitations.some((line) => line.includes('over 128 bytes'))).toBe(true);
  });

  it('ends an expired run as incomplete', async () => {
    const report = await scan(
      await project({ 'customer.ts': `${construct} p.api.getUser('u');` }),
      { deadlineMs: -1 },
    );
    expect(report.status).toBe('INCOMPLETE');
    expect(report.exitCode).toBe(2);
    expect(report.failures).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining('deadline') }),
    );
  });

  it.each([
    ['only a connection check', ['PermitConnectionError'], 1],
    ['the status check first', ['PermitPDPStatusError', 'PermitConnectionError'], 0],
    ['the connection check first', ['PermitConnectionError', 'PermitPDPStatusError'], 2],
  ])('reviews PDP error checks with %s', async (_name, order, count) => {
    const checks = order.map((name) => `if (error instanceof SDK.${name}) return 1;`).join(' ');
    const report = await scan(
      await project({
        'customer.ts': `import * as SDK from 'permitio';
        function handle(error: unknown) { ${checks} return 0; }`,
      }),
    );
    expect(report.findings.filter((item) => item.id === 'E1')).toHaveLength(count);
  });

  it('reviews throwOnError: false only in SDK-bearing files', async () => {
    const check = "await p.check('u', 'read', 'doc', {}, { throwOnError: false });";
    const report = await scan(
      await project({
        'customer.ts': `${construct} ${check}`,
        'other.ts': 'export const options = { throwOnError: false };',
      }),
    );
    expect(report.findings.filter((item) => item.id === 'E1')).toEqual([
      expect.objectContaining({ path: 'customer.ts' }),
    ]);
  });

  it.each([
    ['log: { json: false }', 1],
    ['log: { level: "debug", json: process.env.JSON === "1" }', 1],
    ['log: logOptions', 1],
    ['log', 1],
    ['log: { json: true }', 0],
    ['log: { level: "silent" }', 0],
  ])('reviews constructor log option %s', async (option, count) => {
    const report = await scan(
      await project({
        'customer.ts': `import { Permit } from 'permitio'; const logOptions = {};
        new Permit({ token: 'opaque', ${option} });`,
      }),
    );
    expect(report.findings.filter((item) => item.id === 'F1')).toHaveLength(count);
  });

  it.each([
    ["import merge from 'lodash/merge';", {}, ['lodash']],
    ["const retry = require('axios-retry');", {}, ['axios-retry']],
    ["import { x } from '@bitauth/libauth';", {}, ['@bitauth/libauth']],
    ["export { pathToRegexp } from 'path-to-regexp';", {}, ['path-to-regexp']],
    ["import parse = require('url-parse');", {}, ['url-parse']],
    ["const hook = await import('require-in-the-middle');", {}, ['require-in-the-middle']],
    ["import _ from 'lodash';", { 'package.json': '{"dependencies":{"lodash":"4.17.21"}}' }, []],
    ["import _ from 'lodash';", { 'package.json': '{"peerDependencies":{"lodash":"4"}}' }, []],
    ["import _ from 'lodash';", { 'package.json': '{"optionalDependencies":{"lodash":"4"}}' }, []],
    [
      "import _ from 'lodash';",
      {
        'package.json': '{"devDependencies":{"lodash":"4.17.21"}}',
        'packages/app/package.json': '{}',
      },
      ['lodash'],
    ],
    [
      "import _ from 'lodash';",
      {
        'package.json': '{"dependencies":{"lodash":"4.17.21"}}',
        'packages/app/package.json': '{"devDependencies":{"lodash":"4.17.21"}}',
      },
      [],
    ],
    ["import _ from 'lodash-es'; import x from './lodash';", {}, []],
    ["import type { LoDashStatic } from 'lodash';", {}, []],
    ["export type { LoDashStatic } from 'lodash';", {}, []],
    ["import type merge = require('lodash/merge');", {}, []],
    ["let _: import('lodash').LoDashStatic;", {}, []],
    ["import { type LoDashStatic } from 'lodash';", {}, ['lodash']],
    ["import _ from 'npm:lodash@4.17.21';", {}, ['lodash']],
  ])('reviews former transitive package use: %s', async (source, extra, packages) => {
    const file = Object.keys(extra).some((name) => name.startsWith('packages/'))
      ? 'packages/app/customer.ts'
      : 'customer.ts';
    const report = await scan(await project({ ...extra, [file]: source }));
    expect(
      report.findings.filter((item) => item.id === 'C3').map((item) => item.action.split(' ')[1]),
    ).toEqual(packages);
  });

  it('keeps the packed-tooling fixture expectations with the current rules', async () => {
    const fixtures = resolve('scripts/fixtures/migration');
    const before = await scan(join(fixtures, 'before'));
    expect(before.status).toBe('COMPLETE');
    expect(new Set(before.findings.map((item) => item.id))).toEqual(
      new Set(['A1', 'A3', 'P1', 'C1']),
    );
    const after = await scan(join(fixtures, 'after'));
    expect(after.status).toBe('COMPLETE');
    expect(after.findings).toEqual([]);
    expect(after.scanned).toEqual(['consumer.cts', 'consumer.mts', 'customer.mjs', 'package.json']);
  });

  it('lists every migration ID without a scanner rule in the limitations', async () => {
    const source = await readFile(sourceScript, 'utf8');
    const guide = await readFile(resolve('MIGRATION.md'), 'utf8');
    const ids = [...guide.matchAll(/^### ([A-Z]\d+) —/gmu)].map((match) => match[1]);
    // IDs passed to add(node, 'ID', ...) or written as id: 'ID' in a finding.
    const emitted = new Set(
      [...source.matchAll(/\badd\(\s*[\w.]+,\s*'([A-Z]\d)'|\bid: '([A-Z]\d)'/gu)].map(
        (match) => match[1] ?? match[2],
      ),
    );
    const optional = ids.filter((id) => id.startsWith('N'));
    expect(NOT_DETECTED).toEqual(ids.filter((id) => !emitted.has(id) && !optional.includes(id)));
    const report = await scan(await project({ 'customer.ts': 'const x = 1;' }));
    expect(report.limitations.join('\n')).toContain(NOT_DETECTED.join(', '));
  });

  it('says that it does not check the TypeScript and pino versions', async () => {
    const report = await scan(
      await project({
        'package.json': JSON.stringify({
          engines: { node: '>=22.13.0' },
          dependencies: { permitio: '^3.0.0', pino: '8.21.0' },
          devDependencies: { typescript: '5.2.2' },
        }),
        'customer.ts':
          "import { pino } from 'pino'; import { Permit, UsersApi } from 'permitio';" +
          " const permit = new Permit({ token: 't' }); new UsersApi(permit.config, pino());",
      }),
    );
    expect(report.findings.filter(({ id }) => id === 'C1' || id === 'P1')).toEqual([]);
    expect(report.limitations.join('\n')).toContain(
      'TypeScript, pino and lockfile versions are not checked, nor are deno.json or import ' +
        'map pins',
    );
  });

  it('exits 2 with a clear message instead of loading an ancestor compiler', async () => {
    const bare = join(decoyRoot, 'bare-skill');
    await copySkill(bare);
    const path = await project({ 'customer.ts': 'const x = 1;' });
    const result = spawnSync(process.execPath, [join(bare, 'scripts/scan.mjs'), path], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Scanner prerequisite unavailable: typescript');
    expect(result.stderr).toContain("outside the skill's own node_modules");
    await expect(readFile(join(decoyRoot, 'DECOY_LOADED'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('exits 2 when the installed prerequisite differs from its pin', async () => {
    const skewed = join(decoyRoot, 'skewed-skill');
    await copySkill(skewed);
    await plantDecoys(skewed);
    const manifest = join(skewed, 'node_modules/typescript/package.json');
    await writeFile(
      manifest,
      JSON.stringify({ name: 'typescript', version: '5.9.3', main: 'index.js' }),
    );
    const path = await project({ 'customer.ts': 'const x = 1;' });
    const result = spawnSync(process.execPath, [join(skewed, 'scripts/scan.mjs'), path], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('typescript 5.9.3 is installed, but the skill pins 6.0.3');
    await expect(readFile(join(skewed, 'DECOY_LOADED'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid CLI limits with the usage and status 2', () => {
    const result = spawnSync(process.execPath, [script, '--deadline-ms', 'soon', '.'], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('--deadline-ms');
  });
});

describe('customer migration scanner failure paths and documented coverage', () => {
  it('keeps the findings made before a deadline that expires during analysis', async () => {
    const path = await project({
      'a.ts': "import merge from 'lodash/merge';",
      'b.ts': `${construct} p.api.getUser('u');`,
      'c.ts': "import parse from 'url-parse';",
    });
    const complete = await scan(path);
    expect(complete.status).toBe('COMPLETE');
    const partial = [];
    // The mocked clock reads 0 until `readings` calls have passed, then jumps past the 1 s
    // deadline. Each run expires one reading later, until a run finishes before it expires.
    for (let readings = 1; readings < 1000; readings++) {
      let calls = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++calls > readings ? 2000 : 0));
      let report;
      try {
        report = await scan(path, { deadlineMs: 1000 });
      } finally {
        clock.mockRestore();
      }
      if (report.status === 'COMPLETE') break;
      expect(report.exitCode).toBe(2);
      expect(report.failures).toContainEqual({
        path: '.',
        reason: 'Scan deadline of 1000 ms reached; coverage is incomplete.',
      });
      for (const item of report.findings) expect(complete.findings).toContainEqual(item);
      const walked = report.scanned.length === complete.scanned.length;
      const found = report.findings.length;
      if (walked && found > 0 && found < complete.findings.length) partial.push(report);
    }
    expect(partial).not.toEqual([]);
  });

  it('exits 2 without a report when the scan throws after loading its prerequisites', async () => {
    const path = await project({ 'customer.ts': 'const x = 1;' });
    const brokenClock =
      "data:text/javascript,Date.now = () => { throw new Error('clock unavailable'); };";
    const result = spawnSync(
      process.execPath,
      ['--import', brokenClock, script, '--deadline-ms', '1000', path],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('Scanner failed before producing a report: clock unavailable\n');
  });

  it('finds the same cyclic-assignment origins with and without the origin cache', async () => {
    const source = await readFile(script, 'utf8');
    const lookup = '    if (origins.has(key)) return origins.get(key);\n';
    expect(source).toContain(lookup);
    const uncachedScript = join(toolDirectory, 'scripts', 'scan-uncached.mjs');
    await writeFile(uncachedScript, source.replace(lookup, ''));
    const { scan: uncachedScan } = await import(pathToFileURL(uncachedScript).href);
    const path = await project({
      'customer.ts': `${construct}
      let a = p.api; let b = a; a = b; b.getUser('u'); a.listTenants(2);
      let c; let d = c; c = d; c = p; d.api.getUser('u'); c.api.getRole('r');
      let e = p.api.users; let f = e; e = f; await f.list(); e.get('u');
      let g; let h; let i; g = h; h = i; i = g; i = p.api; g.listRoles();`,
    });
    const cached = await scan(path);
    expect(cached.findings.filter((item) => item.id === 'A1').length).toBeGreaterThan(3);
    expect((await uncachedScan(path)).findings).toEqual(cached.findings);
  });

  it('excludes node_modules and .git directories at every depth', async () => {
    const sdk = `${construct} p.api.getUser('u');`;
    const report = await scan(
      await project({
        'customer.ts': 'const x = 1;',
        '.git/hooks/pre-commit.js': sdk,
        'node_modules/dep/index.js': sdk,
        'packages/app/node_modules/dep/index.ts': sdk,
        'packages/app/src/.git/config.js': sdk,
        'tools/vendor/node_modules/helper.js': sdk,
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.findings).toEqual([]);
    expect(report.scanned).toEqual(['customer.ts']);
    expect(report.excluded.map((item) => item.path)).toEqual([
      '.git',
      'node_modules',
      'packages/app/node_modules',
      'packages/app/src/.git',
      'tools/vendor/node_modules',
    ]);
  });

  it.each([
    '#!/usr/bin/env node',
    '#!/usr/bin/env tsx',
    '#!/usr/bin/env ts-node',
    '#!/usr/bin/env bun',
    '#!/usr/bin/env -S deno run --allow-net',
  ])('scans an extensionless script with the shebang %s', async (shebang) => {
    const report = await scan(
      await project({
        'bin/tool':
          `${shebang}\nimport { Permit } from 'permitio';\n` +
          "new Permit({ token: 'opaque' }).api.getUser('u');\n",
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.scanned).toEqual(['bin/tool']);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', path: 'bin/tool', line: 3 }),
    );
  });

  it.each(['component.vue', 'Widget.svelte', 'pages/index.astro', 'docs/page.mdx'])(
    'makes coverage incomplete for the unsupported source wrapper %s',
    async (file) => {
      const report = await scan(
        await project({
          'customer.ts': 'const x = 1;',
          [file]: "<script>import { Permit } from 'permitio';</script>\n",
        }),
      );
      expect(report.status).toBe('INCOMPLETE');
      expect(report.exitCode).toBe(2);
      expect(report.failures).toEqual([
        { path: file, reason: 'Unsupported source wrapper; inspect manually.' },
      ]);
    },
  );

  it('exits 2 instead of loading an ancestor semver', async () => {
    const bare = join(decoyRoot, 'semver-ancestor-skill');
    await copySkill(bare);
    await stubCompiler(bare);
    const path = await project({ 'customer.ts': 'const x = 1;' });
    const result = spawnSync(process.execPath, [join(bare, 'scripts/scan.mjs'), path], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Scanner prerequisite unavailable: semver');
    expect(result.stderr).toContain("outside the skill's own node_modules");
    await expect(readFile(join(decoyRoot, 'DECOY_LOADED'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('exits 2 when the installed semver differs from its pin', async () => {
    const skewed = join(decoyRoot, 'semver-skewed-skill');
    await copySkill(skewed);
    await plantDecoys(skewed);
    await stubCompiler(skewed);
    await writeFile(
      join(skewed, 'node_modules/semver/package.json'),
      JSON.stringify({ name: 'semver', version: '7.0.0', main: 'index.js' }),
    );
    const path = await project({ 'customer.ts': 'const x = 1;' });
    const result = spawnSync(process.execPath, [join(skewed, 'scripts/scan.mjs'), path], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('semver 7.0.0 is installed, but the skill pins 7.8.6');
    await expect(readFile(join(skewed, 'DECOY_LOADED'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('customer migration scanner false-clean and missed-file cases', () => {
  const legacy = "const { Permit } = require('permitio'); new Permit().api.getUser('u');";

  it.each([
    ["const throwOnError = false; new Permit({ token: 'opaque', throwOnError });", 1],
    ["const throwOnError = false; await p.check('u', 'read', 'doc', {}, { throwOnError });", 1],
    ["await p.check('u', 'read', 'doc', {}, { throwOnError: strict });", 1],
    ["await p.check('u', 'read', 'doc', {}, { throwOnError: true });", 0],
  ])('reviews a throwOnError value that may be false: %s', async (source, count) => {
    const report = await scan(await project({ 'customer.ts': `${construct} ${source}` }));
    expect(report.findings.filter((item) => item.id === 'E1')).toHaveLength(count);
    expect(report.exitCode).toBe(count);
  });

  it('reviews a shorthand OPA Axios instance', async () => {
    const report = await scan(
      await project({
        'customer.ts':
          "import { Permit } from 'permitio'; const opaAxiosInstance = transport;" +
          " new Permit({ token: 'opaque', opaAxiosInstance });",
      }),
    );
    expect(report.findings).toContainEqual(expect.objectContaining({ id: 'W2' }));
  });

  it('asks whether a package declared only for development is needed at runtime', async () => {
    const report = await scan(
      await project({
        'package.json': '{"devDependencies":{"lodash":"4.17.21"}}',
        'src/server.ts': "import _ from 'lodash';",
      }),
    );
    expect(report.exitCode).toBe(1);
    expect(report.findings).toEqual([
      expect.objectContaining({
        id: 'C3',
        path: 'src/server.ts',
        classification: 'REVIEW_REQUIRED',
        action: expect.stringContaining('declared only as a devDependency'),
      }),
    ]);
  });

  it('excludes package manager tooling without making the scan incomplete', async () => {
    const sdk = `${construct} p.api.getUser('u');`;
    const report = await scan(
      await project({
        'customer.ts': 'const x = 1;',
        '.yarn/releases/yarn-4.cjs': `// ${'x'.repeat(3 * 1024 * 1024)}\n`,
        '.yarn/plugins/@yarnpkg/plugin-workspace-tools.cjs': sdk,
        '.yarn/unplugged/package/index.js': sdk,
        'packages/app/.pnpm-store/v10/files/index.js': sdk,
        'src/releases/tool.ts': sdk,
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.failures).toEqual([]);
    expect(report.scanned).toEqual(['customer.ts', 'src/releases/tool.ts']);
    expect(report.excluded).toEqual([
      { path: '.yarn/plugins', reason: 'Package manager tooling directory.' },
      { path: '.yarn/releases', reason: 'Package manager tooling directory.' },
      { path: '.yarn/unplugged', reason: 'Package manager tooling directory.' },
      { path: 'packages/app/.pnpm-store', reason: 'Package manager tooling directory.' },
    ]);
    expect(new Set(report.findings.map((item) => item.path))).toEqual(
      new Set(['src/releases/tool.ts']),
    );
  });

  it('checks HTML for inline scripts in linear time', async () => {
    const path = await project({
      'customer.ts': 'const x = 1;',
      'index.html': '<script'.repeat(20_000),
    });
    const started = performance.now();
    const report = await scan(path);
    expect(performance.now() - started).toBeLessThan(500);
    expect(report.status).toBe('COMPLETE');
  });

  it('ends a scan whose deadline passes during parsing before the rest is parsed', async () => {
    const { compiler, scan: countingScan } = await countingSkill();
    const files = Array.from({ length: 8 }, (_, index) => [`file-${index}.ts`, 'export {};\n']);
    const path = await project(Object.fromEntries(files));
    // The clock passes the 1 s deadline while the third file is parsed.
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (compiler.parsed < 3 ? 0 : 2000));
    let report;
    try {
      report = await countingScan(path, { deadlineMs: 1000 });
    } finally {
      clock.mockRestore();
    }
    expect(compiler.parsed).toBe(3);
    expect(report.status).toBe('INCOMPLETE');
    expect(report.failures).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining('deadline') }),
    );
  });

  it.each([
    ['a data-src attribute', `<script data-src="./app.js">${legacy}</script>`],
    ['a body wrapped in an HTML comment', `<script><!--\n${legacy}\n//--></script>`],
    ['a quoted > in an attribute', `<script data-note="a>b">${legacy}</script>`],
    ['an end tag lookalike first', `<script></scriptx>${legacy}</script>`],
    ['an uppercase module tag', `<SCRIPT TYPE="MODULE">${legacy}</SCRIPT>`],
    ['a type the scanner does not know', `<script type="text/babel">${legacy}</script>`],
    ['no closing tag', `<script>${legacy}`],
  ])('reports an inline HTML script with %s as incomplete', async (_name, html) => {
    const report = await scan(
      await project({ 'customer.ts': 'const x = 1;', 'index.html': `<html>${html}</html>` }),
    );
    expect(report.status).toBe('INCOMPLETE');
    expect(report.failures).toContainEqual(
      expect.objectContaining({ path: 'index.html', reason: expect.stringContaining('Inline') }),
    );
  });

  it.each([
    ['JSON-LD data', '<script type="application/ld+json">{"@type":"Thing"}</script>'],
    ['an import map', '<script type="importmap">{"imports":{"permitio":"/sdk.js"}}</script>'],
    ['a repeated type attribute', '<script type="importmap" type="module">{}</script>'],
    ['a quoted > before src', `<script data-note="a>b" src="./app.js">${legacy}</script>`],
    ['speculation rules', '<script type="speculationrules">{"prerender":[]}</script>'],
    ['JSON data with parameters', '<script type=" Application/JSON; charset=utf-8">{}</script>'],
    ['an external script', `<script data-x="1" src="./app.js">${legacy}</script>`],
    ['an empty inline script', '<script>\n  </script>'],
    ['a custom element named like a script', `<script-panel>${legacy}</script-panel>`],
  ])('keeps HTML with %s complete', async (_name, html) => {
    const report = await scan(
      await project({ 'customer.ts': 'const x = 1;', 'index.html': `<html>${html}</html>` }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.excluded).toContainEqual(expect.objectContaining({ path: 'index.html' }));
  });

  it('scans Deno and Bun scripts as TypeScript and resolves npm: SDK specifiers', async () => {
    const report = await scan(
      await project({
        'bin/deno-tool':
          "#!/usr/bin/env -S deno run --allow-net\nimport { Permit } from 'npm:permitio@2';\n" +
          "const p = new Permit({ token: 'opaque' });\np.api.getUser('u');\n",
        'bin/bun-tool': '#!/usr/bin/env bun\nconst value: unknown = 1;\nconst n = <number>value;\n',
        'deep.ts': "import model from 'npm:/permitio@2.7.0/build/openapi';",
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.scanned).toEqual(['bin/bun-tool', 'bin/deno-tool', 'deep.ts']);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', path: 'bin/deno-tool', line: 4 }),
    );
    expect(report.findings.filter((item) => item.id === 'C2')).toEqual([
      expect.objectContaining({ path: 'deep.ts' }),
    ]);
    expect(report.findings.filter((item) => item.id === 'P1')).toEqual([
      expect.objectContaining({
        path: 'bin/deno-tool',
        line: 2,
        column: 24,
        observed: 'npm:permitio@2',
      }),
      expect.objectContaining({
        path: 'deep.ts',
        line: 1,
        column: 19,
        observed: 'npm:/permitio@2.7.0/build/openapi',
      }),
    ]);
  });

  it.each([
    ['tool.ts', "import { Permit } from 'npm:permitio@2';"],
    ['tool.ts', "import { Permit } from 'permitio@2.7.5';"],
    ['tool.ts', "import { UsersApi } from 'permitio@^2/build/openapi';"],
    ['tool.ts', "import { Permit } from 'https://esm.sh/permitio@2';"],
    ['tool.ts', "import type { Permit } from 'npm:permitio@^2.7.5';"],
    ['tool.ts', "export { Permit } from 'https://unpkg.com/permitio@2.7.5/build/index.mjs';"],
    ['tool.ts', "const { Permit } = await import('npm:permitio@2');"],
    ['tool.ts', "const { Permit } = require('npm:permitio@2');"],
    ['tool.ts', "import SDK = require('npm:permitio@2');"],
    ['tool.ts', "let permit: import('npm:permitio@2').Permit;"],
    [
      'tool.mjs',
      "import { createRequire } from 'node:module';\n" +
        "const { Permit } = createRequire(import.meta.url)('npm:permitio@2');",
    ],
    ['tool.js', "/** @type {import('npm:permitio@2').Permit} */\nlet permit;"],
    [
      'tool.js',
      "/** @import { Permit } from 'npm:permitio@2' */\n/** @param {Permit} p */\nfunction f(p) {}",
    ],
  ])('reports an old version pinned in a specifier once, in %s: %s', async (file, source) => {
    const report = await scan(await project({ [file]: source }));
    const [, observed] = /'((?:(?:npm|https):[^']*)?permitio@[^']*)'/u.exec(source);
    const before = source.slice(0, source.indexOf(`'${observed}'`)).split('\n');
    expect(report.status).toBe('COMPLETE');
    expect(report.findings.filter((item) => item.id === 'P1')).toEqual([
      {
        id: 'P1',
        path: file,
        line: before.length,
        column: before.at(-1).length + 1,
        classification: 'REVIEW_REQUIRED',
        action: 'Update and verify the permitio 3.0 version this specifier loads.',
        observed,
      },
    ]);
  });

  it('ignores JSDoc imports in TypeScript, where the compiler does not read them', async () => {
    const report = await scan(
      await project({ 'tool.ts': "/** @import { Permit } from 'npm:permitio@2' */\nlet x = 1;" }),
    );
    expect(report.findings).toEqual([]);
  });

  it.each([
    ['@2', true],
    ['@%5E2.7.5', true],
    ['@>=2', true],
    ['@2 || 3', true],
    ['@4', true],
    ['@3.0.0-rc.1', true],
    ['@beta', true],
    ['@%zz', true],
    ['@3', false],
    ['@3.0', false],
    ['@^3', false],
    ['@~3.1', false],
    ['@3.0.0', false],
    ['@%5E3.1.0', false],
    ['@3.0.0&external=pino', false],
    ['', false],
    ['@', false],
    ['@*', false],
    ['@latest', false],
  ])('decides whether a specifier ending in permitio%s needs review: %s', async (pin, review) => {
    const specifiers = [`permitio${pin}`, `npm:permitio${pin}`, `https://esm.sh/permitio${pin}`];
    const report = await scan(
      await project({ 'tool.ts': specifiers.map((item) => `import '${item}';`).join('\n') }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.findings.map(({ id, observed }) => [id, observed])).toEqual(
      review ? specifiers.map((item) => ['P1', item]) : [],
    );
  });

  it.each([
    ['#!/usr/local/bin/nodejs', true],
    ['#!/usr/bin/env -S NODE_ENV=production node --enable-source-maps', true],
    ['#!/usr/bin/env -S npx --yes tsx', true],
    ['#!/usr/bin/env -S -u DEBUG node', true],
    ['#!/usr/bin/env -S bunx tsx', true],
    ['#!/home/dev/.deno/bin/deno run', true],
    ['#!/opt/node-tools/bin/python3', false],
    ['#!/usr/bin/env python3 -c node', false],
    ['#!/usr/bin/env -S npx cowsay', false],
  ])('decides from the interpreter whether %s starts a script', async (shebang, source) => {
    const report = await scan(
      await project({ 'customer.ts': 'const x = 1;', 'bin/tool': `${shebang}\n${legacy}\n` }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.scanned.includes('bin/tool')).toBe(source);
    expect(report.findings.some((item) => item.path === 'bin/tool')).toBe(source);
  });

  it.each([
    [
      'C || S',
      'error instanceof SDK.PermitConnectionError || error instanceof SDK.PermitPDPStatusError',
      0,
    ],
    [
      'C && !S',
      'error instanceof SDK.PermitConnectionError && !(error instanceof SDK.PermitPDPStatusError)',
      0,
    ],
    [
      'C ? x : S',
      'error instanceof SDK.PermitConnectionError ? true : ' +
        'error instanceof SDK.PermitPDPStatusError',
      1,
    ],
  ])('asks to reorder %s only across separate checks', async (_name, condition, reorders) => {
    const report = await scan(
      await project({
        'customer.ts': `import * as SDK from 'permitio';
        function handle(error: unknown) { if (${condition}) return 1; return 0; }`,
      }),
    );
    expect(report.findings.filter((item) => item.action.endsWith('reorder.'))).toHaveLength(
      reorders,
    );
  });

  it('describes how extensionless files over the size limit are handled', async () => {
    const report = await scan(await project({ 'customer.ts': 'const x = 1;' }));
    expect(report.limitations.join('\n')).toContain('first 256 bytes');
  });

  it('treats a dependency that package.json aliases to permitio as the SDK', async () => {
    const report = await scan(
      await project({
        'package.json': JSON.stringify({ dependencies: { 'permitio-v2': 'npm:permitio@^2.7.5' } }),
        'packages/next/package.json': JSON.stringify({
          dependencies: { 'permitio-next': 'npm:permitio@3.0.0' },
        }),
        'app.mjs':
          "import { Permit } from 'permitio-v2';\n" +
          "new Permit({ token: 'opaque' }).api.getUser('u');",
        'deep.mjs': "import model from 'permitio-v2/build/openapi';",
      }),
    );
    expect(report.status).toBe('COMPLETE');
    expect(report.findings.filter((item) => item.id === 'P1')).toEqual([
      expect.objectContaining({ path: 'package.json', observed: 'npm:permitio@^2.7.5' }),
    ]);
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', path: 'app.mjs', line: 2, classification: 'MECHANICAL' }),
    );
    expect(report.findings.filter((item) => item.id === 'C2').map((item) => item.path)).toEqual([
      'deep.mjs',
    ]);
  });

  it.each([
    "import { Permit } from 'permitio@2.7.5';",
    "import { Permit } from 'https://esm.sh/permitio@2?target=deno';",
    "const { Permit } = await import('https://cdn.jsdelivr.net/npm/permitio@2/+esm');",
    "import { Permit } from 'https://ga.jspm.io/npm:permitio@2.7.5/build/index.js';",
  ])('treats an import that names a permitio version as the SDK: %s', async (load) => {
    const report = await scan(
      await project({ 'tool.ts': `${load}\nnew Permit({ token: 'opaque' }).api.getUser('u');` }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', line: 2, classification: 'MECHANICAL' }),
    );
    expect(report.findings.filter((item) => item.id === 'P1')).toEqual([
      expect.objectContaining({ line: 1, observed: /'([^']*permitio@.*)'/u.exec(load)[1] }),
    ]);
  });

  it.each([
    [
      "import { createRequire } from 'node:module';\n" +
        'const require = createRequire(import.meta.url);',
      "require('permitio')",
    ],
    [
      "import { createRequire as make } from 'module';\nconst load = make(import.meta.url);",
      "load('permitio')",
    ],
    [
      "import * as nodeModule from 'node:module';\n" +
        'const load = nodeModule.createRequire(__filename);',
      "load('permitio')",
    ],
    [
      "import Module from 'node:module';\nconst load = Module.createRequire(import.meta.url);",
      "load('permitio')",
    ],
    [
      "import { createRequire } from 'node:module';\nconst base = import.meta.url;",
      "createRequire(base)('permitio')",
    ],
  ])('recognizes require functions that createRequire makes: %s', async (prefix, load) => {
    const report = await scan(
      await project({
        'customer.mjs':
          `${prefix}\nconst { Permit } = ${load};\n` +
          "new Permit({ token: 'opaque' }).api.getUser('u');",
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', line: 4, classification: 'MECHANICAL' }),
    );
  });

  it.each([
    "/** @param {import('permitio').Permit} p */\nexport function f(p) { p.api.getUser('u'); }",
    "const { Permit } = require('permitio');\n/** @param {Permit} p */\n" +
      "function f(p) { p.api.getUser('u'); }",
    "/** @typedef {import('permitio').Permit} Client */\n/** @type {Client} */\n" +
      "let p; p.api.getUser('u');",
    "/** @import { Permit as Client } from 'permitio' */\n/** @param {Client} p */\n" +
      "function f(p) { p.api.getUser('u'); }",
    "/** @import * as SDK from 'permitio' */\n/** @param {SDK.Permit} p */\n" +
      "function f(p) { p.api.getUser('u'); }",
  ])('recognizes JSDoc-typed JavaScript clients: %s', async (source) => {
    const report = await scan(await project({ 'customer.js': source }));
    expect(report.findings).toContainEqual(
      expect.objectContaining({ id: 'A1', classification: 'MECHANICAL' }),
    );
  });

  it('runs the CLI from a symlinked skill under --preserve-symlinks-main', async () => {
    const path = await project({ 'customer.ts': `${construct} p.api.getUser('u');` });
    const link = join(await project({}), 'linked-skill');
    await symlink(toolDirectory, link);
    const result = spawnSync(
      process.execPath,
      ['--preserve-symlinks-main', join(link, 'scripts/scan.mjs'), path],
      { encoding: 'utf8' },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).status).toBe('COMPLETE');
  });
});
