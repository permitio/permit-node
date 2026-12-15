import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';

import { rewriteDeclarationAliases, widenAxiosInstanceTypes } from '#scripts/declarations.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'permit declarations '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'model.d.ts'), 'export interface Model { key: string }');
  return root;
}

test('published declarations resolve import, export, import-type aliases without sources', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'nested/index.d.ts'),
    `import type { Model } from '#src/model';
export type { Model } from '#src/model';
export * from '#src/model';
export declare function read(): Model;
export type Nested = import('#src/model').Model;`,
  );
  rewriteDeclarationAliases(root);
  expect(readFileSync(join(root, 'nested/index.d.ts'), 'utf8')).not.toContain('#src');
  writeFileSync(
    join(root, 'consumer.ts'),
    `import { read, type Model, type Nested } from './nested/index.js';
const model: Model = read();
const nested: Nested = model;
export const key: string = nested.key;`,
  );
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, types: [], module: 'NodeNext' },
      files: ['consumer.ts'],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), 'node_modules/typescript/bin/tsc')],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

for (const alias of ['#src/missing', '#src/../outside']) {
  test(`rejects an unresolved published alias: ${alias}`, () => {
    const root = fixture();
    writeFileSync(join(root, 'index.d.ts'), `export type { Model } from '${alias}';`);
    expect(() => rewriteDeclarationAliases(root)).toThrow(/has no SDK declaration/);
  });
}

test('the generated request keeps default response data and custom response contracts', () => {
  const root = fixture();
  const common = join(process.cwd(), 'build/openapi/common.js');
  const axios = join(process.cwd(), 'node_modules/axios/index.js');
  writeFileSync(
    join(root, 'contract.ts'),
    `import { createRequestFunction } from ${JSON.stringify(common)};
import axios, { type AxiosResponse } from ${JSON.stringify(axios)};
const request = createRequestFunction({ url: '/fixture', options: {} }, axios, 'http://localhost');
const typed: Promise<AxiosResponse<{ key: string }>> = request<{ key: string }>();
const custom: Promise<{ transformed: boolean }> = request<unknown, { transformed: boolean }>();
const unknown: Promise<AxiosResponse<unknown>> = request();
void typed; void custom; void unknown;
// @ts-expect-error The default response's key remains a string.
const wrong: Promise<AxiosResponse<{ key: number }>> = request<{ key: string }>();
void wrong;`,
  );
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        types: [],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2023',
      },
      files: ['contract.ts'],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), 'node_modules/typescript/bin/tsc')],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

test('every bulk API request declaration resolves its referenced generated models', () => {
  const root = fixture();
  const bulk = join(process.cwd(), 'build/openapi/api/bulk-operations-api.js');
  writeFileSync(
    join(root, 'bulk.ts'),
    `import type { BulkOperationsApi } from ${JSON.stringify(bulk)};
const create: Parameters<BulkOperationsApi['bulkReplaceResourceInstances']>[0] = {
  projId: 'project', envId: 'environment',
  resourceInstanceCreateBulkOperation: {
    operations: [{ key: 'instance', resource: 'document', tenant: 'default' }],
  },
};
const remove: Parameters<BulkOperationsApi['bulkDeleteResourceInstances']>[0] = {
  projId: 'project', envId: 'environment',
  resourceInstanceDeleteBulkOperation: { idents: ['document:instance'] },
};
const createUsers: Parameters<BulkOperationsApi['bulkCreateUsers']>[0] = {
  projId: 'project', envId: 'environment', userCreateBulkOperation: { operations: [] },
};
const deleteUsers: Parameters<BulkOperationsApi['bulkDeleteUsers']>[0] = {
  projId: 'project', envId: 'environment', userDeleteBulkOperation: { idents: [] },
};
const replaceUsers: Parameters<BulkOperationsApi['bulkReplaceUsers']>[0] = {
  projId: 'project', envId: 'environment', userReplaceBulkOperation: { operations: [] },
};
void create; void remove; void createUsers; void deleteUsers; void replaceUsers;`,
  );
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        noEmit: true,
        types: [],
        module: 'ESNext',
        moduleResolution: 'Bundler',
        target: 'ES2023',
      },
      files: ['bulk.ts'],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [join(process.cwd(), 'node_modules/typescript/bin/tsc')],
    { cwd: root, encoding: 'utf8' },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

test.each([
  ['the SDK compiler', 'node_modules/typescript'],
  ['the lowest supported TypeScript', 'tools/compiler/node_modules/typescript-5.3'],
])('ES module and CommonJS callers pass and read their own Axios instances: %s', (_, compiler) => {
  const root = fixture();
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(process.cwd(), join(root, 'node_modules/permitio'), 'junction');
  const axios = realpathSync(join(process.cwd(), 'node_modules/axios'));
  symlinkSync(axios, join(root, 'node_modules/axios'), 'junction');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  const consumer = `import axios, { type AxiosInstance } from 'axios';
import { Permit } from 'permitio';
const permit = new Permit({ token: 'typecheck-only', axiosInstance: axios.create(),
  opaAxiosInstance: axios.create() });
const rest: AxiosInstance = permit.config.axiosInstance;
const opa: AxiosInstance | undefined = permit.config.opaAxiosInstance;
void [rest, opa];`;
  writeFileSync(join(root, 'consumer.mts'), consumer);
  writeFileSync(join(root, 'consumer.cts'), consumer);
  for (const [module, moduleResolution, files] of [
    ['NodeNext', 'NodeNext', ['consumer.mts', 'consumer.cts']],
    ['ESNext', 'Bundler', ['consumer.mts']],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        join(process.cwd(), compiler, 'bin/tsc'),
        '--strict',
        '--exactOptionalPropertyTypes',
        '--noEmit',
        '--target',
        'ES2022',
        '--module',
        module,
        '--moduleResolution',
        moduleResolution,
        '--types',
        'node',
        '--typeRoots',
        join(process.cwd(), 'node_modules/@types'),
        ...files,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    expect(result.status, `${moduleResolution}: ${result.stdout}${result.stderr}`).toBe(0);
  }
});

for (const [name, axiosImport, owner, message] of [
  [
    'a changed import',
    "import type { AxiosInstance } from 'axios';",
    'IPermitOptions',
    /config\.d\.ts: expected its only axios import/,
  ],
  [
    'an unclassified use',
    "import { type AxiosInstance } from 'axios';",
    'Transport',
    /config\.d\.ts: AxiosInstance in Transport is neither/,
  ],
]) {
  test(`fails the build on an Axios instance declaration it cannot widen: ${name}`, () => {
    const root = fixture();
    writeFileSync(
      join(root, 'config.d.ts'),
      `${axiosImport}\nexport interface ${owner} { a?: AxiosInstance }`,
    );
    expect(() => widenAxiosInstanceTypes(root)).toThrow(message);
  });
}

test('the ESM declaration entry shares private class identity with CommonJS', () => {
  const root = fixture();
  writeFileSync(
    join(root, 'index.d.ts'),
    'export declare class Context { private state; set(value: string): void; }',
  );
  rewriteDeclarationAliases(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  writeFileSync(
    join(root, 'consumer.mts'),
    `import { Context } from './index.mjs';
import cjs = require('./index.js');
const fromCommonjs: Context = new cjs.Context();
const fromEsm: cjs.Context = new Context();
void [fromCommonjs, fromEsm];`,
  );
  const result = spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/typescript/bin/tsc'),
      '--strict',
      '--noEmit',
      '--module',
      'NodeNext',
      '--types',
      'node',
      '--typeRoots',
      join(process.cwd(), 'node_modules/@types'),
      'consumer.mts',
    ],
    { cwd: root, encoding: 'utf8' },
  );
  expect(result.status, result.stdout + result.stderr).toBe(0);
});
