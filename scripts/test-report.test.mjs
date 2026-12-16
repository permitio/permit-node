import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, onTestFinished, test } from 'vitest';

import { discoverTestFiles, evaluateTestReport } from '#scripts/test-report.mjs';

const root = dirname(import.meta.dirname);
const boundary = 'src/api/http-boundary.test.ts';
const scopeFile = 'src/tests/endpoints/test-environments.spec.ts';
const scopeTitle = 'environment creation with org level api key';
const scopeReason =
  'PER-16569: ORG_PDP_API_KEY is not set; ORGANIZATION_LEVEL_API_KEY coverage unavailable';

function result(file, assertions, base = root) {
  return {
    name: join(base, file),
    status: 'passed',
    assertionResults: assertions.map((assertion) => ({
      meta: {},
      ancestorTitles: [],
      fullName: assertion.title,
      ...assertion,
    })),
  };
}

function report(results) {
  const tests = results.flatMap((entry) => entry.assertionResults);
  return {
    success: true,
    numTotalTests: tests.length,
    numPassedTests: tests.filter((entry) => entry.status === 'passed').length,
    numFailedTests: tests.filter((entry) => entry.status === 'failed').length,
    numPendingTests: tests.filter((entry) => entry.status === 'skipped').length,
    numTodoTests: 0,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    testResults: results,
  };
}

const boundaryOnly = { unit: [boundary] };

function evaluate(raw, expectedFiles = boundaryOnly, env = {}) {
  return evaluateTestReport(raw, { root, expectedFiles, env });
}

test('accepts executed tests without fixing the total count', () => {
  for (const count of [1, 7]) {
    const raw = report([
      result(
        boundary,
        Array.from({ length: count }, (_, index) => ({
          title: `boundary ${index}`,
          status: 'passed',
        })),
      ),
    ]);
    expect(evaluate(raw)).toMatchObject({ status: 'PASS', executed: count, errors: [] });
  }
});

test.each([
  ['missing', undefined],
  ['empty', report([])],
  ['unsuccessful', { ...report([]), success: false }],
  ['no assertions', report([result(boundary, [])])],
  ['missing counts', { success: true, testResults: [result(boundary, [])] }],
])('rejects %s native reports', (_name, raw) => {
  expect(evaluate(raw).status).toBe('FAIL');
});

test.each(['failed', 'pending', 'todo', 'disabled', 'skipped'])(
  'rejects unexpected %s tests',
  (status) => {
    const raw = report([result(boundary, [{ title: 'boundary', status }])]);
    expect(evaluate(raw).status).toBe('FAIL');
  },
);

test('requires each selected project and its files to execute', () => {
  const raw = report([result(boundary, [{ title: 'boundary', status: 'passed' }])]);
  const expected = { unit: [boundary], 'module-imports': ['src/tests/module-imports/cjs.spec.ts'] };
  expect(evaluate(raw, expected).errors).toEqual(
    expect.arrayContaining([
      'Missing test file: src/tests/module-imports/cjs.spec.ts',
      'No tests executed in module-imports',
    ]),
  );
});

test('rejects duplicate files and inconsistent native counts', () => {
  const file = result(boundary, [{ title: 'boundary', status: 'passed' }]);
  expect(evaluate(report([file, file])).status).toBe('FAIL');
  expect(evaluate({ ...report([file]), numPassedTests: 2 }).status).toBe('FAIL');
});

test('reports an absent optional scope as UNAVAILABLE alongside actual execution', () => {
  const raw = report([
    result(boundary, [{ title: 'boundary', status: 'passed' }]),
    result(scopeFile, [
      {
        title: scopeTitle,
        status: 'skipped',
        meta: {
          coverageUnavailable: scopeReason,
        },
      },
    ]),
  ]);
  const summary = evaluate(raw, { integration: [boundary, scopeFile] });
  expect(summary).toMatchObject({ status: 'PARTIAL', executed: 1, errors: [] });
  expect(summary.limitations).toStrictEqual([
    { file: scopeFile, test: scopeTitle, status: 'UNAVAILABLE', reason: scopeReason },
  ]);
});

const projectReason =
  'PER-16569: PROJECT_PDP_API_KEY is not set; PROJECT_LEVEL_API_KEY coverage unavailable';
const actionsRun = (event) => ({ GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: event });

/** Evaluates a run that skipped one test for want of a key, beside a test that passed. */
function evaluateScopeSkip(title, reason, env) {
  const raw = report([
    result(boundary, [{ title: 'boundary', status: 'passed' }]),
    result(scopeFile, [{ title, status: 'skipped', meta: { coverageUnavailable: reason } }]),
  ]);
  return evaluate(raw, { integration: [boundary, scopeFile] }, env);
}

describe.each([
  'environment creation with project level api key',
  'environment copy with project level api key',
])('the skip of "%s"', (title) => {
  test.each([
    ['a local run', {}],
    ['a pull request', actionsRun('pull_request')],
  ])('is UNAVAILABLE coverage in %s, which has no project key', (_name, env) => {
    const summary = evaluateScopeSkip(title, projectReason, env);
    expect(summary).toMatchObject({ status: 'PARTIAL', errors: [] });
    expect(summary.limitations).toStrictEqual([
      { file: scopeFile, test: title, status: 'UNAVAILABLE', reason: projectReason },
    ]);
  });

  test.each(['push', 'release', 'schedule', 'workflow_dispatch'])(
    'fails a %s run, which must pass the project key',
    (event) => {
      const summary = evaluateScopeSkip(title, projectReason, actionsRun(event));
      expect(summary.errors).toStrictEqual([
        `Unexpected or unreasoned skip: ${scopeFile}: ${title}`,
      ]);
    },
  );

  test('fails a run that has the project key', () => {
    const env = { PROJECT_PDP_API_KEY: 'supplied-key' };
    expect(evaluateScopeSkip(title, projectReason, env).status).toBe('FAIL');
  });
});

test('the skip of the organization key test is UNAVAILABLE coverage in every workflow', () => {
  const summary = evaluateScopeSkip(scopeTitle, scopeReason, actionsRun('push'));
  expect(summary).toMatchObject({ status: 'PARTIAL', errors: [] });
});

test('rejects all-skipped projects even when every skip has a known reason', () => {
  const raw = report([
    result(scopeFile, [
      {
        title: scopeTitle,
        status: 'skipped',
        meta: {
          coverageUnavailable: scopeReason,
        },
      },
    ]),
  ]);
  expect(evaluate(raw, { integration: [scopeFile] }).status).toBe('FAIL');
});

test.each([
  [
    'nested suite',
    { ancestorTitles: ['unapproved suite'], fullName: `unapproved suite ${scopeTitle}` },
  ],
  ['missing ancestors', { ancestorTitles: undefined }],
  ['missing full name', { fullName: undefined }],
  ['inconsistent full name', { fullName: `another ${scopeTitle}` }],
])('rejects an approved leaf title with %s', (_name, qualification) => {
  const raw = report([
    result(scopeFile, [
      { title: 'executed control', status: 'passed' },
      {
        title: scopeTitle,
        status: 'skipped',
        meta: { coverageUnavailable: scopeReason },
        ...qualification,
      },
    ]),
  ]);
  expect(evaluate(raw, { integration: [scopeFile] }).status).toBe('FAIL');
});

test('rejects repeated approved omissions despite actual execution', () => {
  const skip = {
    title: scopeTitle,
    status: 'skipped',
    meta: { coverageUnavailable: scopeReason },
  };
  const raw = report([
    result(scopeFile, [{ title: 'executed control', status: 'passed' }, skip, skip]),
  ]);
  const summary = evaluate(raw, { integration: [scopeFile] });
  expect(summary.status).toBe('FAIL');
  expect(summary.errors).toContain(`Duplicate approved skip: ${scopeFile}: ${scopeTitle}`);
  expect(summary.limitations).toHaveLength(1);
});

test.each([
  ['wrong file', boundary, scopeTitle, scopeReason, {}],
  ['wrong title', scopeFile, 'another scope', scopeReason, {}],
  ['missing reason', scopeFile, scopeTitle, undefined, {}],
  ['wrong reason', scopeFile, scopeTitle, 'network failed', {}],
  ['supplied key', scopeFile, scopeTitle, scopeReason, { ORG_PDP_API_KEY: 'supplied-key' }],
])('rejects optional skips with %s', (_name, file, title, reason, env) => {
  const raw = report([
    result(boundary, [{ title: 'executed boundary', status: 'passed' }]),
    result(file, [{ title, status: 'skipped', meta: { coverageUnavailable: reason } }]),
  ]);
  expect(evaluate(raw, { integration: [...new Set([boundary, file])] }, env).status).toBe('FAIL');
});

test('keeps PER-16553 blocked and OPA availability distinct from passed coverage', () => {
  const abac = 'src/tests/e2e/condition-sets.e2e.spec.ts';
  const rbac = 'src/tests/e2e/rbac.e2e.spec.ts';
  const raw = report([
    result(abac, [
      { title: 'condition set persistence', status: 'passed' },
      {
        title: 'ABAC decisions (pending PER-16553)',
        status: 'skipped',
        meta: {
          coverageUnavailable: 'PER-16553: condition-set policy does not reliably reach the PDP',
        },
      },
    ]),
    result(rbac, [
      {
        title: 'useOpa checks go to OPA directly (PERMIT_RUN_OPA_E2E=true)',
        status: 'skipped',
        meta: {
          coverageUnavailable: 'PERMIT_RUN_OPA_E2E is not true; direct OPA coverage unavailable',
        },
      },
    ]),
  ]);
  const expected = { e2e: [abac, rbac] };
  expect(evaluate(raw, expected).limitations.map((entry) => entry.status)).toStrictEqual([
    'BLOCKED',
    'UNAVAILABLE',
  ]);
  expect(evaluate(raw, expected, { PERMIT_RUN_OPA_E2E: 'true' }).status).toBe('FAIL');
});

test('rejects expected files that are not grouped by project', () => {
  const raw = report([result(boundary, [{ title: 'boundary', status: 'passed' }])]);
  expect(() => evaluate(raw, [boundary])).toThrow(
    'expectedFiles must map each project to its test files, as discoverTestFiles returns.',
  );
});

/** Writes files under a directory, creating their parent directories. */
function writeTree(directory, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
}

function temporaryRoot(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('discovery groups the configured test files by project', () => {
  const directory = temporaryRoot('permit-discovery-');
  writeTree(directory, {
    'scripts/check-codegen.spec.mjs': '',
    'scripts/run.test.mjs': '',
    'scripts/helper.mjs': '',
    'src/tests/unit/a.spec.ts': '',
    'src/api/b.test.ts': '',
    'src/tests/helpers/c.ts': '',
    'src/tests/e2e/d.e2e.spec.ts': '',
    'src/tests/e2e-cloud/e.e2e.spec.ts': '',
  });
  const files = discoverTestFiles(directory, ['unit', 'codegen', 'e2e', 'e2e-cloud']);
  expect(files['unit']?.toSorted()).toStrictEqual([
    'src/api/b.test.ts',
    'src/tests/unit/a.spec.ts',
  ]);
  expect(files['codegen']?.toSorted()).toStrictEqual([
    'scripts/check-codegen.spec.mjs',
    'scripts/run.test.mjs',
  ]);
  expect(files['e2e']).toStrictEqual(['src/tests/e2e/d.e2e.spec.ts']);
  expect(files['e2e-cloud']).toStrictEqual(['src/tests/e2e-cloud/e.e2e.spec.ts']);
});

test.each(['src/api/users.spec.ts', 'src/a.test.mts', 'scripts/fixtures/x.test.mjs'])(
  'discovery rejects %s, a test file that no project runs',
  (orphan) => {
    const directory = temporaryRoot('permit-discovery-');
    writeTree(directory, {
      'src/tests/unit/a.spec.ts': '',
      'scripts/run.test.mjs': '',
      [orphan]: '',
    });
    expect(() => discoverTestFiles(directory, ['unit'])).toThrow(
      `No Vitest project runs these test files: ${orphan}.`,
    );
  },
);

/**
 * Copies scripts/run-tests.mjs and its imports into a temporary root with the given Vitest config
 * and test files, so a run there never replaces this checkout's .test-results.
 */
function runnerRoot(files) {
  const directory = temporaryRoot('permit-run-tests-');
  const modules = join(directory, 'node_modules');
  symlinkSync(join(root, 'node_modules'), modules, 'dir');
  onTestFinished(() => unlinkSync(modules));
  const scripts = ['package.json', 'run-tests.mjs', 'test-report.mjs'].map((name) => [
    `scripts/${name}`,
    readFileSync(join(root, 'scripts', name), 'utf8'),
  ]);
  writeTree(directory, { ...Object.fromEntries(scripts), ...files });
  return directory;
}

/** Runs the copied runner and returns its process result and the summary it saved. */
function runTests(directory, selection, env = process.env) {
  const run = spawnSync(process.execPath, [join(directory, 'scripts/run-tests.mjs'), selection], {
    cwd: directory,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const saved = readFileSync(join(directory, `.test-results/${selection}-summary.json`), 'utf8');
  return { run, summary: JSON.parse(saved) };
}

test.each(['integration', 'e2e', 'e2e-cloud'])(
  'missing primary credentials exit nonzero without starting any %s tests',
  (selection) => {
    const env = { ...process.env };
    delete env['PDP_API_KEY'];
    const { run, summary } = runTests(runnerRoot({}), selection, env);
    expect(run.status, run.stderr).toBe(2);
    expect(JSON.parse(run.stdout)).toStrictEqual(summary);
    expect(summary).toMatchObject({ status: 'UNAVAILABLE', executed: 0 });
    expect(run.stdout).not.toContain('RUN ');
  },
);

test('a Vitest failure that the native report does not show fails the run', () => {
  const directory = runnerRoot({
    'vitest.config.mjs': `export default {
  test: { projects: [{ test: { name: 'unit', include: ['src/**/*.test.ts'] } }] },
};
`,
    'src/late.test.ts': `import { expect, test } from 'vitest';
test('passes, then leaves a rejection behind', () => {
  setTimeout(() => Promise.reject(new Error('late failure')), 0);
  expect(1).toBe(1);
});
test('keeps the file running until the rejection', async () => {
  await new Promise((resolve) => setTimeout(resolve, 50));
});
`,
  });
  const { run, summary } = runTests(directory, 'unit');
  expect(run.status, run.stderr).toBe(1);
  expect(summary).toMatchObject({ status: 'FAIL', executed: 2, errors: ['Vitest exited with 1'] });
});

test('a run that writes no native report fails, even over an older passing report', () => {
  const directory = runnerRoot({
    'vitest.config.mjs': "throw new Error('broken config');\n",
    'src/ok.test.ts': "import { test } from 'vitest';\ntest('ok', () => {});\n",
  });
  const passed = report([result('src/ok.test.ts', [{ title: 'ok', status: 'passed' }], directory)]);
  writeTree(directory, { '.test-results/unit.json': JSON.stringify(passed) });
  const { run, summary } = runTests(directory, 'unit');
  expect(run.status, run.stderr).toBe(1);
  expect(summary).toStrictEqual({
    status: 'FAIL',
    executed: 0,
    errors: [expect.stringMatching(/^Native report unavailable: ENOENT/u), 'Vitest exited with 1'],
  });
});

test('uses the real pinned JSON reporter metadata and skip status', () => {
  const directory = mkdtempSync(join(tmpdir(), 'permit-report-'));
  onTestFinished(() => {
    for (const file of ['node_modules', 'vitest.config.mjs', 'report.test.mjs', 'report.json']) {
      unlinkSync(join(directory, file));
    }
    rmdirSync(directory);
  });
  symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
  writeFileSync(
    join(directory, 'vitest.config.mjs'),
    "export default { test: { include: ['*.test.mjs'] } };\n",
  );
  writeFileSync(
    join(directory, 'report.test.mjs'),
    `
import { test, expect } from 'vitest';
test('executed', () => expect(1).toBe(1));
test.skip('known limitation', { meta: { coverageUnavailable: 'known reason' } }, () => {});
`,
  );
  const output = join(directory, 'report.json');
  const run = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/vitest/vitest.mjs'),
      'run',
      '--reporter=json',
      `--outputFile=${output}`,
      '--maxWorkers=1',
    ],
    { cwd: directory, encoding: 'utf8', timeout: 15_000 },
  );
  expect(run.status, run.stderr).toBe(0);
  const native = JSON.parse(readFileSync(output, 'utf8'));
  expect(native).toMatchObject({ success: true, numPassedTests: 1, numPendingTests: 1 });
  expect(native.testResults[0].assertionResults[1]).toMatchObject({
    status: 'skipped',
    meta: { coverageUnavailable: 'known reason' },
  });
});
