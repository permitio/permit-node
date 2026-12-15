import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { guideExamples } from '#scripts/check-packed-consumers.mjs';

const repo = process.cwd();
const fixtures = resolve('scripts/fixtures/migration');
const run = promisify(execFile);
let directory;
let consumer;
let skill;
let artifact;

// Each removed method's 2.x parameters (DeprecatedApiClient on main), named as the scanner's hints
// name them, so every emitted hint compiles with the arguments a 2.x call could pass.
const LEGACY_PARAMETERS = {
  listUsers: '',
  listRoles: '',
  listConditionSets: 'type: ConditionSetType, page: number, perPage: number',
  listConditionSetsRules: 'page: number, perPage: number',
  getUser: 'key: string',
  getTenant: 'key: string',
  listTenants: 'page?: number',
  getRole: 'key: string',
  getAssignedRoles: 'user: string, tenant?: string',
  createResource: 'data: ResourceCreate',
  updateResource: 'key: string, data: ResourceUpdate',
  deleteResource: 'key: string',
  createUser: 'data: UserCreate',
  syncUser: 'data: UserCreate',
  updateUser: 'key: string, data: UserUpdate',
  deleteUser: 'key: string',
  createTenant: 'data: TenantCreate',
  updateTenant: 'key: string, data: TenantUpdate',
  deleteTenant: 'key: string',
  createRole: 'data: RoleCreate',
  updateRole: 'key: string, data: RoleUpdate',
  deleteRole: 'key: string',
  assignRole: 'data: RoleAssignmentCreate',
  unassignRole: 'data: RoleAssignmentRemove',
  createConditionSet: 'data: ConditionSetCreate',
  updateConditionSet: 'key: string, data: ConditionSetUpdate',
  deleteConditionSet: 'key: string',
  assignConditionSetRule: 'data: ConditionSetRuleCreate',
  unassignConditionSetRule: 'data: ConditionSetRuleRemove',
};

function command(executable, args, cwd) {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Migration fixture ${executable} ${args[0]} failed: ` +
        `${result.error?.message ?? result.stderr + result.stdout}`,
    );
  }
  return result.stdout;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'permit-migration-package-'));
  consumer = join(directory, 'consumer');
  await mkdir(consumer);
  const suppliedArtifact = process.env['PERMIT_PACKED_ARTIFACT'];
  if (!suppliedArtifact) command('pnpm', ['pack', '--pack-destination', directory], repo);
  const sdkManifest = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
  artifact = suppliedArtifact
    ? resolve(suppliedArtifact)
    : join(directory, `permitio-${sdkManifest.version}.tgz`);
  // The guide's OPA hook example (W2) types its hook with Axios, which the customer owns.
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { axios: sdkManifest.dependencies.axios, permitio: `file:${artifact}` },
    }),
  );
  await writeFile(
    join(consumer, 'pnpm-workspace.yaml'),
    'packages: []\nignoreScripts: true\nminimumReleaseAge: 1440\nautoInstallPeers: false\n',
  );
  command(
    'pnpm',
    ['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts'],
    consumer,
  );
  command('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], consumer);
  await cp(join(fixtures, 'after', 'consumer.mts'), join(consumer, 'consumer.mts'));
  await cp(join(fixtures, 'after', 'consumer.cts'), join(consumer, 'consumer.cts'));
  await cp(join(fixtures, 'after', 'customer.mjs'), join(consumer, 'customer.mjs'));
  await cp(join(fixtures, 'types.mts'), join(consumer, 'types.mts'));
  await cp(join(fixtures, 'types.cts'), join(consumer, 'types.cts'));
  const guide = await readFile(join(repo, 'MIGRATION.md'), 'utf8');
  const examples = guideExamples(guide).filter((example) => !example.before);
  if (examples.length === 0) throw new Error('The migration guide has no 3.0 examples.');
  for (const [index, example] of examples.entries()) {
    await writeFile(join(consumer, `guide-${index}.mts`), example.code);
  }
  await writeFile(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noImplicitOverride: true,
        noPropertyAccessFromIndexSignature: true,
        verbatimModuleSyntax: true,
        isolatedModules: true,
        skipLibCheck: false,
        // The migrated 2.x customer stays JavaScript; check it with the same strict flags.
        allowJs: true,
        checkJs: true,
        typeRoots: [join(repo, 'node_modules', '@types')],
        types: ['node'],
        outDir: 'compiled',
      },
      include: ['*.mts', '*.cts', '*.mjs'],
    }),
  );
  command('pnpm', ['exec', 'tsc', '-p', join(consumer, 'tsconfig.json')], repo);
  const packedSkill = join(consumer, 'node_modules/permitio/skills/permit-node-3-migration');
  skill = join(directory, 'copied-skill');
  await cp(packedSkill, skill, { recursive: true });
  await cp(join(skill, 'compiler-lock.yaml'), join(skill, 'pnpm-lock.yaml'));
  command('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], skill);
}, 300_000);

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true });
});

describe('packed customer migration tooling', () => {
  it('ships isolated scanner prerequisites without adding SDK runtime dependencies', async () => {
    const manifest = JSON.parse(await readFile(join(skill, 'package.json'), 'utf8'));
    expect(manifest.dependencies).toEqual({ semver: '7.8.6', typescript: '6.0.3' });
    const require = createRequire(pathToFileURL(join(skill, 'package.json')));
    const skillModules = join(await realpath(skill), 'node_modules');
    const compiler = require.resolve('typescript');
    expect(compiler.startsWith(skillModules)).toBe(true);
    const semver = require.resolve('semver');
    expect(semver.startsWith(skillModules)).toBe(true);
    expect(require('typescript').version).toBe('6.0.3');
    expect(require('semver/package.json').version).toBe('7.8.6');
    const lock = await readFile(join(skill, 'pnpm-lock.yaml'), 'utf8');
    expect(lock).toContain('y2TvuxSZPDyQakkFRPZHKFm+KKVqIisdg9/CZwm9ftvKXLP8NRWj38');
    const sdk = JSON.parse(await readFile(join(consumer, 'node_modules/permitio/package.json')));
    const source = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
    expect(sdk.version).toBe(source.version);
    expect(Object.keys(sdk.dependencies)).toEqual(['axios', 'pino', 'pino-pretty']);
    const files = command('tar', ['-tzf', artifact], directory);
    expect(files).not.toContain('/node_modules/');
    expect(files).not.toContain('/tools/compiler/');
  });

  it('detects old sites and compiles its emitted result migrations', async () => {
    const result = spawnSync(
      process.execPath,
      [join(skill, 'scripts/scan.mjs'), join(fixtures, 'before')],
      { cwd: directory, encoding: 'utf8' },
    );
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.status).toBe('COMPLETE');
    expect(report.findings.filter((item) => item.id === 'A1')).toHaveLength(29);
    expect(new Set(report.findings.map((item) => item.id))).toEqual(
      new Set(['A1', 'A3', 'P1', 'C1']),
    );
    expect(result.stderr).toBe('');
    const listAction = report.findings.find((item) => item.action.includes('api.users.list('));
    const syncAction = report.findings.find((item) => item.action.includes('api.users.sync('));
    expect(listAction.action).toContain('(await api.users.list()).data');
    expect(syncAction.action).toContain('(await api.users.sync(data)).user');
    const lines = (await readFile(join(fixtures, 'before', 'customer.mjs'), 'utf8')).split('\n');
    const hints = report.findings
      .filter((item) => item.id === 'A1')
      .map((item) => ({
        method: /\bapi\.(\w+)\(/u.exec(lines[item.line - 1])?.[1],
        expression: /^Use (.+); verify arguments and result shape\.$/u.exec(item.action)?.[1],
      }));
    expect(hints.map((hint) => hint.method).toSorted()).toEqual(
      Object.keys(LEGACY_PARAMETERS).toSorted(),
    );
    expect(hints.every((hint) => hint.expression !== undefined)).toBe(true);
    const parameters = Object.values(LEGACY_PARAMETERS).join(', ');
    const types = new Set([...parameters.matchAll(/: ([A-Z]\w+)/gu)].map((match) => match[1]));
    const migrated = [
      `import type { IPermitApi, ${[...types].join(', ')} } from 'permitio';`,
      'declare const api: IPermitApi;',
      ...hints.map(
        ({ method, expression }) =>
          `export async function ${method}(${LEGACY_PARAMETERS[method]}) { return ${expression}; }`,
      ),
    ].join('\n');
    await writeFile(join(consumer, 'emitted-hints.mts'), migrated);
    command('pnpm', ['exec', 'tsc', '-p', join(consumer, 'tsconfig.json')], repo);
  });

  it('keeps the migrated strict dual-entry fixture clean within declared syntax coverage', () => {
    const result = spawnSync(
      process.execPath,
      [join(skill, 'scripts/scan.mjs'), join(fixtures, 'after')],
      { cwd: directory, encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.status).toBe('COMPLETE');
    expect(report.findings).toEqual([]);
    expect(report.scanned).toEqual([
      'consumer.cts',
      'consumer.mts',
      'customer.mjs',
      'package.json',
    ]);
  });

  it.each([
    'FROM node AS final',
    'from --platform=linux/amd64 node AS final',
    `FROM node@sha256:${'a'.repeat(64)} AS final`,
  ])('reviews unversioned official Node stages using the copied scanner: %s', async (stage) => {
    const customer = await mkdtemp(join(directory, 'docker-customer-'));
    await writeFile(join(customer, 'customer.ts'), 'const value = 1;');
    await writeFile(join(customer, 'Dockerfile'), `FROM node:26.11.0 AS build\n${stage}\n`);
    const result = spawnSync(process.execPath, [join(skill, 'scripts/scan.mjs'), customer], {
      cwd: directory,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(1);
    expect(report.failures).toEqual([]);
    expect(report.findings).toEqual([
      expect.objectContaining({ id: 'C1', classification: 'REVIEW_REQUIRED' }),
    ]);
  });

  it('keeps a prior Node-named stage alias clean using the copied scanner', async () => {
    const customer = await mkdtemp(join(directory, 'docker-customer-'));
    await writeFile(join(customer, 'customer.ts'), 'const value = 1;');
    await writeFile(
      join(customer, 'Dockerfile'),
      'FROM node:26.11.0 AS node\nFROM --platform=linux/amd64 node AS final\n',
    );
    const result = spawnSync(process.execPath, [join(skill, 'scripts/scan.mjs'), customer], {
      cwd: directory,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    expect(report.status).toBe('COMPLETE');
    expect(report.exitCode).toBe(0);
    expect(report.failures).toEqual([]);
    expect(report.findings).toEqual([]);
  });

  it('ships a skill workspace that stops instead of installing with another pnpm', async () => {
    const workspace = parse(await readFile(join(skill, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.pmOnFail).toBe('error');
  });

  it('ships a skill workspace that only installs releases at least 7 days old', async () => {
    const workspace = parse(await readFile(join(skill, 'pnpm-workspace.yaml'), 'utf8'));
    expect(workspace.minimumReleaseAge).toBe(10_080);
  });

  it('fails clearly when the copied compiler prerequisite is absent', async () => {
    const bare = join(directory, 'bare-skill');
    await cp(join(consumer, 'node_modules/permitio/skills/permit-node-3-migration'), bare, {
      recursive: true,
    });
    const result = spawnSync(
      process.execPath,
      [join(bare, 'scripts/scan.mjs'), join(fixtures, 'after')],
      { cwd: directory, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
    );
    // 2 = incomplete; a missing compiler must never look like 1 (complete with findings).
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Scanner prerequisite unavailable: typescript 6.0.3');
    expect(result.stdout).toBe('');
  });

  it('keeps all stable IDs in the guide, skill reference and changelog', async () => {
    const docs = await Promise.all(
      ['MIGRATION.md', 'CHANGELOG.md', 'skills/permit-node-3-migration/references/changes.md'].map(
        (name) => readFile(join(repo, name), 'utf8'),
      ),
    );
    const headings = [...docs[0].matchAll(/^### ([A-Z]\d+) —/gmu)].map((match) => match[1]);
    expect(headings).toHaveLength(24);
    expect(new Set([...docs[2].matchAll(/^### ([A-Z]\d+) —/gmu)].map((match) => match[1]))).toEqual(
      new Set(headings),
    );
    const anchors = [...docs[0].matchAll(/^### (.+)$/gmu)].map((match) =>
      match[1]
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}\s_-]/gu, '')
        .replaceAll(' ', '-'),
    );
    const changelogLinks = [...docs[1].matchAll(/\[([A-Z]\d+)\]\(MIGRATION\.md#([^)]+)\)/gu)];
    expect(new Set(changelogLinks.map((match) => match[1]))).toEqual(new Set(headings));
    for (const [, id, anchor] of changelogLinks) {
      expect(anchors).toContain(anchor);
      expect(anchor.startsWith(`${id.toLowerCase()}--`)).toBe(true);
    }
    const skillLink = /(\[the customer migration skill\]\()[^)]+\)/u;
    expect(docs[2].replace(skillLink, '$1)')).toEqual(docs[0].replace(skillLink, '$1)'));
    const reference = await readFile(join(skill, 'references/changes.md'), 'utf8');
    const link = /\[the customer migration skill\]\(([^)]+)\)/u.exec(reference);
    expect(link).not.toBeNull();
    const linkedSkill = await readFile(resolve(skill, 'references', link[1]), 'utf8');
    expect(linkedSkill).toContain('# Permit Node SDK 3.0 migration');
    const { scan } = await import(pathToFileURL(join(skill, 'scripts/scan.mjs')).href);
    const report = await scan(join(fixtures, 'before'));
    for (const item of report.findings) expect(headings).toContain(item.id);
  });

  it.each(['F1', 'E1', 'E2', 'W1', 'W2', 'W4', 'T1', 'T2'])(
    'shows %s as 2.x code followed by its compiled 3.0 replacement',
    async (id) => {
      const guide = await readFile(join(repo, 'MIGRATION.md'), 'utf8');
      const section = guide.split(/^### /mu).find((text) => text.startsWith(`${id} —`));
      expect(guideExamples(section).map((example) => example.before)).toEqual([true, false]);
    },
  );

  it.each(['esm', 'commonjs'])(
    'runs strict %s consumer through meaningful real loopback requests',
    async (entry) => {
      const requests = [];
      const failures = [];
      const user = {
        id: 'id',
        key: 'customer',
        email: null,
        first_name: null,
        last_name: null,
        attributes: {},
        roles: [],
        associated_tenants: [],
      };
      const rule = {
        id: 'rule-id',
        user_set: 'set',
        resource_set: 'resource-set',
        permission: 'document:read',
        tenant: null,
      };
      const server = createServer(async (request, response) => {
        let text = '';
        for await (const chunk of request) text += chunk;
        const path = new URL(request.url, 'http://localhost');
        requests.push({
          method: request.method,
          path: path.pathname,
          query: [...path.searchParams],
          auth: request.headers.authorization,
          body: text ? JSON.parse(text) : undefined,
        });
        let reply;
        const { method } = request;
        if (method === 'GET' && path.pathname === '/v2/api-key/scope') {
          reply = { organization_id: 'org', project_id: 'project', environment_id: 'env' };
        } else if (method === 'GET' && path.pathname === '/v2/facts/project/env/users') {
          reply = { data: [user], total_count: 1 };
        } else if (method === 'PUT' && path.pathname === '/v2/facts/project/env/users/customer') {
          reply = user;
        } else if (method === 'POST' && path.pathname === '/v2/facts/project/env/set_rules') {
          reply = [rule];
        } else if (method === 'GET' && path.pathname === '/v2/facts/project/env/set_rules') {
          reply = [rule];
        } else if (
          method === 'DELETE' &&
          path.pathname === '/v2/facts/project/env/role_assignments'
        ) {
          reply = {};
        } else if (method === 'POST' && path.pathname === '/allowed') {
          reply = { allow: true };
        } else {
          failures.push(`${method} ${path.pathname}`);
          response.writeHead(500).end();
          return;
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(reply));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = `http://127.0.0.1:${server.address().port}`;
      const runner =
        entry === 'esm'
          ? "import run from './compiled/consumer.mjs'; console.log(JSON.stringify(await run()));"
          : "const run = require('./compiled/consumer.cjs'); " +
            'run().then(r=>console.log(JSON.stringify(r)));';
      try {
        const args = entry === 'esm' ? ['--input-type=module', '-e', runner] : ['-e', runner];
        const result = await run(process.execPath, args, {
          cwd: consumer,
          timeout: 10_000,
          env: {
            ...process.env,
            PERMIT_API_KEY: 'opaque-example',
            PERMIT_API_URL: url,
            PERMIT_PDP_URL: url,
          },
        });
        expect(JSON.parse(result.stdout)).toEqual({
          users: [user],
          user,
          created: false,
          rule,
          rules: [rule],
          allow: true,
        });
        expect(result.stderr).toBe('');
        expect(failures).toEqual([]);
        expect(requests).toHaveLength(7);
        expect(requests.map((item) => `${item.method} ${item.path}`)).toEqual([
          'GET /v2/api-key/scope',
          'GET /v2/facts/project/env/users',
          'PUT /v2/facts/project/env/users/customer',
          'POST /v2/facts/project/env/set_rules',
          'GET /v2/facts/project/env/set_rules',
          'DELETE /v2/facts/project/env/role_assignments',
          'POST /allowed',
        ]);
        expect(requests.every((item) => item.auth === 'Bearer opaque-example')).toBe(true);
        expect(requests[1].query).toEqual([
          ['page', '2'],
          ['per_page', '3'],
        ]);
        expect(requests[2].body).toEqual({ key: 'customer' });
        expect(requests[3].body).toEqual({
          user_set: 'set',
          resource_set: 'resource-set',
          permission: 'document:read',
        });
        expect(requests[4].query).toEqual([
          ['permission', 'read'],
          ['page', '1'],
          ['per_page', '100'],
        ]);
        expect(requests[5].body).toEqual({ user: 'customer', role: 'reader', tenant: 'tenant' });
        expect(requests[6].body).toEqual({
          user: { key: 'customer' },
          action: 'read',
          resource: { type: 'document', tenant: 'tenant' },
          context: {},
        });
      } finally {
        server.closeAllConnections();
        await new Promise((done) => {
          server.close(done);
        });
      }
    },
  );
});
