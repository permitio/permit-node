import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

import {
  addedLines,
  isAuthoredSource,
  parseLcov,
  uncoveredChanges,
} from '#scripts/changed-coverage.mjs';

const root = resolve(import.meta.dirname, '..');
const script = join(root, 'scripts/changed-coverage.mjs');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function temporaryRoot() {
  const prefix = join(tmpdir(), 'permit-changed-coverage-');
  const directory = realpathSync(mkdtempSync(prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** lcov for `return Number.isNaN(value) ? 0 : Math.sign(value);` on line 2 of src/math.ts. */
function signLcov(nanBranchHits) {
  return [
    'TN:',
    'SF:src/math.ts',
    'FN:1,sign',
    'FNDA:3,sign',
    'DA:1,1',
    'DA:2,3',
    'DA:3,3',
    `BRDA:2,0,0,${nanBranchHits}`,
    'BRDA:2,0,1,3',
    'end_of_record',
    '',
  ].join('\n');
}

const signDiff = [
  'diff --git a/src/math.ts b/src/math.ts',
  'index 1111111..2222222 100644',
  '--- a/src/math.ts',
  '+++ b/src/math.ts',
  '@@ -2 +2 @@ export function sign(value: number): number {',
  '-  return Math.sign(value);',
  '+  return Number.isNaN(value) ? 0 : Math.sign(value);',
  '',
].join('\n');

function check(lcov, diff) {
  return uncoveredChanges({ lcov: parseLcov(lcov, '/repo'), added: addedLines(diff) });
}

test('an added branch that no test takes fails', () => {
  expect(check(signLcov(0), signDiff)).toEqual({
    findings: ['src/math.ts:2: 1 of 2 branches never taken.'],
    checked: 1,
  });
});

test('an added branch that a test takes passes', () => {
  expect(check(signLcov(1), signDiff)).toEqual({ findings: [], checked: 1 });
});

test('a branch lcov marks as never evaluated counts as not taken', () => {
  const lcov = signLcov(0).replace('BRDA:2,0,0,0', 'BRDA:2,0,0,-');
  expect(check(lcov, signDiff).findings).toEqual(['src/math.ts:2: 1 of 2 branches never taken.']);
});

test('an added line that never runs fails, and lines without lcov entries are skipped', () => {
  const lcov = 'SF:src/math.ts\nDA:4,0\nDA:6,2\nend_of_record\n';
  const diff = [
    '--- a/src/math.ts',
    '+++ b/src/math.ts',
    '@@ -3,0 +4,3 @@',
    '+  if (value > 1) throw new RangeError("too large");',
    '+  // A comment has no lcov entry.',
    '+  return value;',
  ].join('\n');
  expect(check(lcov, diff)).toEqual({
    findings: ['src/math.ts:4: line never runs in a test.'],
    checked: 2,
  });
});

test('changed authored source without a coverage record fails; other paths do not need one', () => {
  const diff = ['src/new.ts', 'src/openapi/api.ts', 'src/tests/unit/a.spec.ts', 'src/a.test.ts']
    .map((path) => `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+export const a = 1;\n`)
    .join('');
  expect(check('', diff).findings).toEqual([
    'src/new.ts: no coverage record; the coverage run did not measure this file.',
  ]);
});

test('authored source is TypeScript under src outside generated code and tests', () => {
  expect(isAuthoredSource('src/utils/retry.ts')).toBe(true);
  expect(isAuthoredSource('src/index.ts')).toBe(true);
  expect(isAuthoredSource('src/openapi/api.ts')).toBe(false);
  expect(isAuthoredSource('src/tests/unit/api/users.spec.ts')).toBe(false);
  expect(isAuthoredSource('src/utils/retry.test.ts')).toBe(false);
  expect(isAuthoredSource('scripts/changed-coverage.mjs')).toBe(false);
  expect(isAuthoredSource('src/package.json')).toBe(false);
});

test('lcov records for one file are summed and absolute paths become repository-relative', () => {
  const lcov = parseLcov(
    [
      'SF:/repo/src/a.ts',
      'DA:1,0',
      'BRDA:1,0,0,0',
      'end_of_record',
      'SF:src/a.ts',
      'DA:1,2,checksum',
      'BRDA:1,0,0,1',
      'end_of_record',
    ].join('\n'),
    '/repo',
  );
  expect([...lcov.keys()]).toEqual(['src/a.ts']);
  expect(lcov.get('src/a.ts')?.lines.get(1)).toBe(2);
  expect(lcov.get('src/a.ts')?.branches.get(1)?.get('0,0')).toBe(1);
});

test.each([
  ['a line record outside a file record', 'DA:1,1\n', /line 1 is outside a file record/u],
  ['a non-numeric hit count', 'SF:src/a.ts\nDA:1,x\n', /hit count is not a whole number/u],
  ['a negative branch count', 'SF:src/a.ts\nBRDA:1,0,0,-1\n', /branch count is not a whole/u],
])('lcov with %s is rejected', (_name, lcov, message) => {
  expect(() => parseLcov(lcov, '/repo')).toThrow(message);
});

test('added lines follow hunk counts, so a removed line like a header stays in its hunk', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,4 +1,4 @@',
    ' const a = 1;',
    '--- removed line that starts with two dashes',
    '++++ added line that starts with three pluses',
    ' const b = 2;',
    ' const c = 3;',
    String.raw`\ No newline at end of file`,
    'diff --git a/src/gone.ts b/src/gone.ts',
    '--- a/src/gone.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-export const gone = 1;',
    '-export const alsoGone = 2;',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -3 +2,0 @@',
    '-removed only',
    '@@ -10,0 +10,2 @@',
    '+first',
    '+second',
    'diff --git a/src/with space.ts b/src/with space.ts',
    '--- a/src/with space.ts\t',
    '+++ b/src/with space.ts\t',
    '@@ -1,0 +2 @@',
    '+added',
    '',
  ].join('\n');
  expect(addedLines(diff)).toEqual(
    new Map([
      ['src/a.ts', new Set([2])],
      ['src/b.ts', new Set([10, 11])],
      ['src/with space.ts', new Set([2])],
    ]),
  );
});

test.each([
  [
    'a quoted path',
    '--- a/x\n+++ "b/src/a\\"b.ts"\n',
    /Cannot read the diff target in "\+\+\+ "b\/src\/a\\"b\.ts"": expected b\/<path>/u,
  ],
  ['an unreadable hunk header', '+++ b/src/a.ts\n@@ bad @@\n', /Unreadable diff hunk header/u],
  [
    'a hunk shorter than its header',
    '+++ b/src/a.ts\n@@ -1 +1,2 @@\n+one\n',
    /ends inside a hunk/u,
  ],
  ['a stray line inside a hunk', '+++ b/src/a.ts\n@@ -1 +1 @@\nx\n', /does not match its header/u],
])('a diff with %s is rejected', (_name, diff, message) => {
  expect(() => addedLines(diff)).toThrow(message);
});

/** Creates a repository with a `src` directory and returns a function that commits one file. */
function repository(path) {
  mkdirSync(join(path, 'src'), { recursive: true });
  git(path, 'init', '--quiet', '--initial-branch=main');
  git(path, 'config', 'user.email', 'test@example.invalid');
  git(path, 'config', 'user.name', 'Coverage test');
  git(path, 'config', 'commit.gpgsign', 'false');
  return (file, text, message) => {
    writeFileSync(join(path, file), text);
    git(path, 'add', file);
    git(path, 'commit', '--quiet', '-m', message);
  };
}

/**
 * Builds the checkout CI sees for a pull request: a depth-2 clone of the merge commit, whose
 * first parent is the base branch. The base branch also gained an uncovered change after the
 * pull request branched, which the gate must ignore.
 */
function pullRequestCheckout() {
  const directory = temporaryRoot();
  const origin = join(directory, 'origin');
  const commit = repository(origin);
  commit(
    'src/math.ts',
    'export function sign(value: number): number {\n  return Math.sign(value);\n}\n',
    'Add sign',
  );
  git(origin, 'checkout', '--quiet', '-b', 'feature');
  commit(
    'src/math.ts',
    'export function sign(value: number): number {\n' +
      '  return Number.isNaN(value) ? 0 : Math.sign(value);\n}\n',
    'Treat NaN as zero',
  );
  git(origin, 'checkout', '--quiet', 'main');
  commit('src/legacy.ts', 'export const legacy = 1;\n', 'Add an unmeasured file on main');
  git(origin, 'merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature');
  const checkout = join(directory, 'checkout');
  git(directory, 'clone', '--quiet', '--depth', '2', pathToFileURL(origin).href, checkout);
  mkdirSync(join(checkout, 'coverage'));
  return checkout;
}

function runGate(cwd, ...args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: 10_000 });
}

test('the command checks only the pull request change in a shallow merge checkout', () => {
  const checkout = pullRequestCheckout();
  const lcov = join(checkout, 'coverage/lcov.info');

  writeFileSync(lcov, signLcov(0));
  const failed = runGate(checkout, '--base', 'HEAD^1');
  expect(failed.status, failed.stderr).toBe(1);
  expect(failed.stderr).toContain('src/math.ts:2: 1 of 2 branches never taken.');
  expect(failed.stderr).toContain('Changed-line coverage: FAIL');
  expect(failed.stderr).not.toContain('legacy');

  writeFileSync(lcov, signLcov(1));
  const passed = runGate(checkout, '--base', 'HEAD^1');
  expect(passed.status, passed.stderr).toBe(0);
  expect(passed.stdout).toContain(
    'Changed-line coverage: PASS; 1 changed executable lines covered.',
  );
});

test('the command reads a non-ASCII source path instead of a quoted one', () => {
  const checkout = temporaryRoot();
  const commit = repository(checkout);
  commit('src/math.ts', 'export const one = 1;\n', 'Base');
  commit('src/naïve.ts', 'export const two = 2;\n', 'Add an unmeasured file');
  mkdirSync(join(checkout, 'coverage'));
  writeFileSync(join(checkout, 'coverage/lcov.info'), signLcov(1));
  const result = runGate(checkout, '--base', 'HEAD^1');
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain('src/naïve.ts: no coverage record;');
});

test('the command reads diff paths when git config sets diff.noprefix', () => {
  const checkout = temporaryRoot();
  const commit = repository(checkout);
  git(checkout, 'config', 'diff.noprefix', 'true');
  commit('src/math.ts', 'export const one = 1;\n', 'Base');
  commit('src/added.ts', 'export const two = 2;\n', 'Add an unmeasured file');
  mkdirSync(join(checkout, 'coverage'));
  writeFileSync(join(checkout, 'coverage/lcov.info'), signLcov(1));
  const result = runGate(checkout, '--base', 'HEAD^1');
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain('src/added.ts: no coverage record;');
});

test.each([
  ['no base', [], /--base REV is required/u],
  ['an unknown option', ['--base', 'HEAD^1', '--head', 'HEAD'], /Unknown or incomplete option/u],
  ['a missing lcov report', ['--base', 'HEAD^1', '--lcov', 'missing.info'], /ENOENT/u],
  ['an unknown base', ['--base', 'no-such-ref'], /no-such-ref/u],
])('the command reports %s as INVALID with exit code 2', (_name, args, message) => {
  const checkout = pullRequestCheckout();
  writeFileSync(join(checkout, 'coverage/lcov.info'), signLcov(1));
  const result = runGate(checkout, ...args);
  expect(result.status).toBe(2);
  expect(result.stderr).toContain('Changed-line coverage: INVALID;');
  expect(result.stderr).toMatch(message);
});

test('the candidate unit job runs the gate on pull requests with the base as HEAD^1', () => {
  const workflow = parse(
    readFileSync(join(root, '.github/workflows/release-candidate.yaml'), 'utf8'),
  );
  const { unit } = workflow.jobs;
  expect(unit.strategy.matrix.node).toContain('22.13.0');
  const checkout = unit.steps.find((step) => step.name === 'Checkout code');
  expect(checkout.with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
  const gate = unit.steps.find((step) => step.name === 'Require tests for changed source lines');
  expect(gate).toEqual({
    name: 'Require tests for changed source lines',
    if: "github.event_name == 'pull_request' && matrix.node == '22.13.0'",
    'timeout-minutes': 10,
    run: 'pnpm coverage\npnpm check:changed-coverage --base HEAD^1\n',
  });
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  expect(scripts['check:changed-coverage']).toBe('node scripts/changed-coverage.mjs');
  expect(scripts['coverage']).toBe('node scripts/run-tests.mjs coverage');
});
