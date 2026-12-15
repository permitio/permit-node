import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';

import {
  auditPublicExports,
  checkReferenceLinks,
  compareReference,
} from '#scripts/public-reference.mjs';

const root = resolve(import.meta.dirname, '..');
let output;
let contracts;
beforeAll(() => {
  output = mkdtempSync(join(tmpdir(), 'permit-reference-output-'));
  execFileSync(process.execPath, [join(root, 'tools/compiler/docs.mjs'), '--out', output], {
    cwd: root,
    stdio: 'pipe',
  });
  contracts = auditPublicExports(root);
}, 30_000);
afterAll(() => rmSync(output, { recursive: true, force: true }));

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-reference-regression-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(output, directory, { recursive: true });
  return directory;
}

test('generated public groups have real navigation, member links and local targets', () => {
  expect(contracts.groups.some((group) => group.field === 'resourceRoles')).toBe(true);
  expect(contracts.groups.some((group) => group.field === 'resourceRelations')).toBe(true);
  expect(contracts.contracts.every((contract) => contract.exported)).toBe(true);
  const result = checkReferenceLinks(output, contracts.groups);
  expect(result.publicGroups).toBe(contracts.groups.length);
  expect(result.htmlFiles).toBeGreaterThan(0);
  expect(result.localReferences).toBeGreaterThan(result.htmlFiles);
});

test('rejects a missing navigation entry even while its interface page exists', () => {
  const directory = fixture();
  const file = join(directory, 'assets/navigation.js');
  const source = readFileSync(file, 'utf8');
  const encoded = JSON.parse(source.slice(source.indexOf('=') + 1).trim());
  const navigation = JSON.parse(inflateSync(Buffer.from(encoded, 'base64')));
  const page = 'interfaces/IResourceRolesApi.html';
  const filtered = navigation.filter((item) => item.path !== page);
  expect(filtered.length).toBeLessThan(navigation.length);
  const reencoded = deflateSync(JSON.stringify(filtered)).toString('base64');
  writeFileSync(file, `window.navigationData = ${JSON.stringify(reencoded)}`);
  expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(
    /navigation.*IResourceRolesApi/u,
  );
});

test('rejects an unlinked API member even when the summary still links its interface', () => {
  const directory = fixture();
  const file = join(directory, 'interfaces/IPermitApi.html');
  const text = readFileSync(file, 'utf8');
  const position = text.indexOf('id="resourcerelations"');
  const start = text.lastIndexOf('<section', position);
  const end = text.indexOf('</section>', position);
  const section = text
    .slice(start, end)
    .replace('href="IResourceRelationsApi.html"', 'data-page="missing"');
  const changed = text.slice(0, start) + section + text.slice(end);
  expect(changed).not.toBe(text);
  expect(changed).toContain('href="IResourceRelationsApi.html"');
  writeFileSync(file, changed);
  expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(
    /resourceRelations.*page link/u,
  );
});

test.each(['interfaces/IResourceRelationsApi.html', 'assets/style.css', 'media/Node.png'])(
  'rejects a missing generated page or media asset: %s',
  (file) => {
    const directory = fixture();
    renameSync(join(directory, file), join(directory, `${file}.removed`));
    expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(
      /missing local reference/u,
    );
  },
);

test.each(['classes/Permit.html#missing-member', 'assets/icons.svg#missing-icon'])(
  'rejects a missing local fragment: %s',
  (link) => {
    const directory = fixture();
    const file = join(directory, 'index.html');
    writeFileSync(file, `${readFileSync(file, 'utf8')}<a href="${link}">Broken</a>`);
    expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(
      /missing local fragment/u,
    );
  },
);

test('checks a same-page encoded anchor and leaves remote links offline', () => {
  const directory = fixture();
  const file = join(directory, 'index.html');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}<a id="review anchor" href="#review%20anchor">Local</a>` +
      `<a href="https://unavailable.example.invalid/missing">External</a>`,
  );
  expect(() => checkReferenceLinks(directory, contracts.groups)).not.toThrow();
});

test.each([
  ['ampersand', 'asset&amp;.txt', 'asset&.txt'],
  ['quote', 'asset&quot;.txt', 'asset".txt'],
  ['apostrophe', 'asset&#39;.txt', "asset'.txt"],
  ['encoded quote entity', 'asset&amp;quot;.txt', 'asset&quot;.txt'],
])('decodes the %s in a file reference exactly once', (_name, encoded, filename) => {
  const directory = fixture();
  const file = join(directory, 'index.html');
  writeFileSync(join(directory, filename), 'Public fixture');
  writeFileSync(file, `${readFileSync(file, 'utf8')}<a href="${encoded}">Asset</a>`);
  expect(() => checkReferenceLinks(directory, contracts.groups)).not.toThrow();
});

test('does not accept a target reachable only after decoding a second time', () => {
  const directory = fixture();
  const file = join(directory, 'index.html');
  writeFileSync(join(directory, 'asset".txt'), 'Wrong public fixture');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}<a href="asset&amp;quot;.txt">Missing asset</a>`,
  );
  expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(
    /missing local reference/u,
  );
});

test('rejects links outside the standalone output directory', () => {
  const directory = fixture();
  const file = join(directory, 'index.html');
  writeFileSync(file, `${readFileSync(file, 'utf8')}<a href="../private.html">Outside</a>`);
  expect(() => checkReferenceLinks(directory, contracts.groups)).toThrow(/escapes output/u);
});

test.each(['contract', 'group', 'error'])(
  'compiler audit rejects a missing root %s export',
  (kind) => {
    const directory = mkdtempSync(join(tmpdir(), 'permit-export-regression-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, 'src'));
    writeFileSync(
      join(directory, 'tsconfig.build.json'),
      JSON.stringify({
        compilerOptions: { strict: true, target: 'ES2023' },
        include: ['src/*.ts'],
      }),
    );
    writeFileSync(
      join(directory, 'src/group.ts'),
      `
export interface Input { key: string; }
export class GroupError extends Error {}
export interface IGroupApi {
  /** @throws {GroupError} When the operation fails. */
  create(input: Input): Promise<Input>;
}`,
    );
    const omitted = { contract: 'Input', group: 'IGroupApi', error: 'GroupError' }[kind];
    const names = ['Input', 'IGroupApi', 'GroupError'].filter((name) => name !== omitted);
    writeFileSync(
      join(directory, 'src/index.ts'),
      `
import type { IGroupApi } from './group';
export { ${names.join(', ')} } from './group';
export interface IPermitApi { group: IGroupApi; }
`,
    );
    expect(() => auditPublicExports(directory)).toThrow(new RegExp(`missing:.*${omitted}`, 'u'));
  },
);

test('compares a built reference with its tracked copy file by file', () => {
  const tracked = fixture();
  expect(compareReference(output, tracked)).toEqual([]);
  const index = join(tracked, 'index.html');
  writeFileSync(index, `${readFileSync(index, 'utf8')}\n`);
  rmSync(join(tracked, 'interfaces/IRetryConfig.html'));
  writeFileSync(join(tracked, 'interfaces/IRemovedApi.html'), 'Removed public page');
  expect(compareReference(output, tracked)).toEqual([
    { path: 'index.html', change: 'changed' },
    { path: 'interfaces/IRemovedApi.html', change: 'stale' },
    { path: 'interfaces/IRetryConfig.html', change: 'missing' },
  ]);
});

test('reports an unreadable reference directory by path', () => {
  const absent = join(fixture(), 'absent');
  expect(() => compareReference(output, absent)).toThrow(
    `Cannot read reference directory ${absent}.`,
  );
});

// A developer's global or system Git configuration must not change the copied checkout.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/** Copies the checkout's tracked and unignored files, without docs/, next to its dependencies. */
function checkoutCopy() {
  const directory = mkdtempSync(join(tmpdir(), 'permit-docs-fresh-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const list = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const files = execFileSync('git', list, { cwd: root, env: gitEnv, encoding: 'utf8' })
    .split('\0')
    .filter((file) => file && !file.endsWith('/') && !file.startsWith('docs/'))
    .filter((file) => existsSync(join(root, file)));
  for (const file of new Set(files)) {
    mkdirSync(dirname(join(directory, file)), { recursive: true });
    cpSync(join(root, file), join(directory, file));
  }
  for (const modules of ['node_modules', 'tools/compiler/node_modules']) {
    symlinkSync(join(root, modules), join(directory, modules), 'dir');
  }
  return directory;
}

test('check:docs:fresh accepts docs/ built anywhere and rejects a TSDoc edit without it', () => {
  const checkout = checkoutCopy();
  const run = (script) =>
    spawnSync(process.execPath, [join(checkout, script)], { cwd: checkout, encoding: 'utf8' });
  const generated = run('tools/compiler/docs.mjs');
  expect(generated.status, generated.stderr).toBe(0);
  // The reference above was built outside a Git repository. The check below rebuilds it inside a
  // Git repository with the GitHub origin, so it fails if the output depends on Git state.
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env: gitEnv, stdio: 'pipe' });
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Reference test');
  git('remote', 'add', 'origin', 'https://github.com/permitio/permit-node.git');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'Generate the reference');
  const fresh = run('scripts/check-docs-fresh.mjs');
  expect(fresh.status, fresh.stderr).toBe(0);
  expect(fresh.stdout).toContain('Docs freshness check PASS');

  const file = join(checkout, 'src/utils/retry.ts');
  const source = readFileSync(file, 'utf8');
  const edited = source.replace(
    /\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n(?<declaration>export interface IRetryConfig )/u,
    '/** Retry settings edited without regenerating docs/. */\n$<declaration>',
  );
  expect(edited).not.toBe(source);
  writeFileSync(file, edited);
  const stale = run('scripts/check-docs-fresh.mjs');
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain('Docs freshness check FAILED: docs/ differs');
  expect(stale.stderr).toContain('  changed: interfaces/IRetryConfig.html');
  expect(stale.stderr).toContain('Run `pnpm run docs` and commit docs/');
  expect(
    readFileSync(join(checkout, '.test-results/reference/interfaces/IRetryConfig.html'), 'utf8'),
  ).toContain('Retry settings edited without regenerating docs/.');
}, 120_000);

/** Runs the docs generator from a checkout copy with the given arguments. */
function generateDocs(checkout, ...args) {
  return spawnSync(process.execPath, [join(checkout, 'tools/compiler/docs.mjs'), ...args], {
    cwd: checkout,
    encoding: 'utf8',
  });
}

test('docs generation fails when a documented type references a type missing from the root', () => {
  const checkout = checkoutCopy();
  const index = join(checkout, 'src/index.ts');
  writeFileSync(
    index,
    `${readFileSync(index, 'utf8')}\ninterface UnlistedShape {\n  value: string;\n}\n` +
      `export interface IListedShape {\n  shape: UnlistedShape;\n}\n`,
  );
  const result = generateDocs(checkout, '--out', join(checkout, '.test-results/reference'));
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).toMatch(
    /UnlistedShape, defined in \S+, is referenced by IListedShape\.shape but not included/u,
  );
}, 60_000);

test('docs generation writes --out=DIR there and leaves docs/ untouched', () => {
  const checkout = checkoutCopy();
  const preview = join(checkout, '.test-results/reference');
  const result = generateDocs(checkout, `--out=${preview}`);
  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(join(preview, 'index.html'))).toBe(true);
  expect(existsSync(join(checkout, 'docs'))).toBe(false);
}, 60_000);

test('docs generation rejects arguments other than --watch and --out DIR', () => {
  const checkout = checkoutCopy();
  for (const args of [
    ['--outt', 'preview'],
    ['preview'],
    ['--out'],
    ['--out='],
    ['--out', '--watch'],
  ]) {
    const result = generateDocs(checkout, ...args);
    expect(result.status, args.join(' ')).toBe(1);
    expect(result.stderr, args.join(' ')).toContain(
      'Usage: node tools/compiler/docs.mjs [--watch] [--out DIR]',
    );
    expect(existsSync(join(checkout, 'docs')), args.join(' ')).toBe(false);
  }
}, 60_000);
