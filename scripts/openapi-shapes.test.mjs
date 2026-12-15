import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';

import { assertSameOutput } from '#scripts/generate-openapi.mjs';
import { assertModelShapes } from '#scripts/openapi-shapes.mjs';

const types = resolve(import.meta.dirname, '../src/openapi/types');

function temporaryModels() {
  const path = mkdtempSync(join(tmpdir(), 'permit-openapi-shapes-'));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  cpSync(types, path, { recursive: true });
  return path;
}

test('accepts every current model including exact unconstrained source fields', async () => {
  await expect(assertModelShapes(types, readdirSync(types))).resolves.toEqual({
    shapes: 21,
    requiredness: 8,
  });
});

for (const [file, source, pattern] of [
  ['proxy-config-secret.ts', 'export interface ProxyConfigSecret {}', /empty interface/u],
  [
    'callbacks-inner.ts',
    'export type CallbacksInner = Array<any> | string;',
    /callbacks-inner.*any/u,
  ],
  [
    'response-list-roles-v2-schema-proj-id-env-id-roles-get.ts',
    'export interface ResponseListRoles { data: Array<RoleRead>; total_count: number; }',
    /expected union/u,
  ],
  [
    'monthly-usage.ts',
    'export interface MonthlyUsage { monthly_tenants?: Set<string>; }',
    /monthly-usage.ts:monthly_tenants: expected Array<string>, got Set<string>/u,
  ],
  ['data.ts', 'export type Data = any;', /data.ts.*any/u],
  [
    'audit-log-raw-data.ts',
    'export interface AuditLogRawData { decision_id: string; ' +
      'input?: any; result?: any; context?: any; }',
    /raw-data\.ts:input: unexpected any[\s\S]*raw-data\.ts: expected union AVPEngineDecisionLog\|/u,
  ],
]) {
  test(`rejects the previous generator degradation in ${file}`, async () => {
    const path = temporaryModels();
    writeFileSync(join(path, file), source);
    await expect(assertModelShapes(path, readdirSync(path))).rejects.toThrow(pattern);
  });
}

test('detects content drift, additions and deletions across the entire output tree', () => {
  const path = temporaryModels();
  expect(() => assertSameOutput(types, path, 'drift')).not.toThrow();
  const file = join(path, 'role-create.ts');
  const original = readFileSync(file);
  writeFileSync(file, '// changed');
  expect(() => assertSameOutput(types, path, 'drift')).toThrow(/differs/u);
  writeFileSync(file, original);
  writeFileSync(join(path, 'stale.ts'), 'export type Stale = string;');
  expect(() => assertSameOutput(types, path, 'drift')).toThrow(/added or removed/u);
  rmSync(join(path, 'stale.ts'));
  rmSync(file);
  expect(() => assertSameOutput(types, path, 'drift')).toThrow(/added or removed/u);
});

function checkChangedModel(name, pattern, replacement) {
  const path = temporaryModels();
  const file = join(path, name);
  const original = readFileSync(file, 'utf8');
  const changed = original.replace(pattern, replacement);
  expect(changed).not.toBe(original);
  writeFileSync(file, changed);
  return assertModelShapes(path, readdirSync(path));
}

test.each([
  ['role-create.ts', 'extends'],
  ['role-read.ts', 'description'],
  ['role-read.ts', 'granted_to'],
  ['role-assignment-detailed-read.ts', 'resource_instance'],
  ['relationship-tuple-read.ts', 'subject_details'],
  ['proxy-config-read.ts', 'secret'],
  ['resource-create.ts', 'relations'],
])('rejects lost null in %s:%s', async (name, field) => {
  await expect(
    checkChangedModel(name, new RegExp(`(?<=${field}\\??: [^\\n]+) \\| null;`, 'u'), ';'),
  ).rejects.toThrow(`${name}:${field}: expected`);
});

test.each([
  ['resource-read.ts', 'roles', 'object'],
  ['resource-create.ts', 'roles', 'object | null'],
  ['jsonpatch-action.ts', 'value', 'null'],
])('rejects the unadapted form of %s:%s', async (name, field, type) => {
  await expect(
    checkChangedModel(name, new RegExp(`${field}\\?: [^\\n]+;`, 'u'), `${field}?: ${type};`),
  ).rejects.toThrow(`${name}:${field}: expected`);
});

test.each([
  ['role-create.ts', 'key: string', 'key?: string', 'required'],
  ['role-create.ts', 'extends?:', 'extends:', 'optional'],
  ['tenant-obj.ts', 'id: string', 'id?: string', 'required'],
])('rejects changed requiredness in %s', async (name, before, after, expected) => {
  await expect(checkChangedModel(name, before, after)).rejects.toThrow(
    new RegExp(`${name}:\\w+: expected ${expected} field`, 'u'),
  );
});

test('rejects an index signature in a model whose schema does not declare one', async () => {
  await expect(
    checkChangedModel(
      'role-read.ts',
      'interface RoleRead {',
      'interface RoleRead {\n  [key: string]: any;',
    ),
  ).rejects.toThrow('role-read.ts: unexpected top-level any index signature');
});
