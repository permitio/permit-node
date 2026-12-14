import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Each test waits for a child Vitest run of up to childTimeout, so it must outlast that run.
const childTimeout = 30_000;
const fixtureTimeout = 2 * childTimeout;

/**
 * Runs one generated Vitest file that uses the real test fixtures, and returns the exit code and
 * the single test's native JSON result.
 */
function runFixtureTest(source) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-http-fixture-'));
  const files = ['node_modules', 'vitest.config.mjs', 'fixture.test.mjs', 'report.json'];
  onTestFinished(() => {
    for (const file of files) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
  writeFileSync(
    join(directory, 'vitest.config.mjs'),
    `
export default {
  resolve: {alias: {'#src': ${JSON.stringify(join(root, 'src'))}}},
  test: {include: ['fixture.test.mjs']},
};
`,
  );
  writeFileSync(join(directory, 'fixture.test.mjs'), source);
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
    { cwd: directory, encoding: 'utf8', timeout: childTimeout },
  );
  const report = JSON.parse(readFileSync(output, 'utf8'));
  expect(report.numTotalTests, run.stderr).toBe(1);
  return {
    status: run.status,
    stderr: run.stderr,
    test: report.testResults[0].assertionResults[0],
  };
}

function apiTest(operation) {
  return `
import {test} from 'vitest';
import {startApi} from '#src/tests/helpers/api-test-server';
test('cannot swallow fixture violations', async () => {
  const api = await startApi();
  ${operation}
});
`;
}

test.each([
  ['unqueued', "await fetch(api.url + '/extra');", ['Error: Unqueued API request: GET /extra']],
  [
    'mismatched',
    `
    api.enqueue({method: 'POST', path: '/expected', body: {value: 1}}, {body: {}});
    await fetch(api.url + '/expected');
  `,
    ["AssertionError: expected 'GET' to be 'POST'"],
  ],
  [
    'unused',
    "api.enqueue({method: 'GET', path: '/unused'}, {body: {}});",
    ['Error: The API fixture has unused replies: [{"method":"GET","path":"/unused"}]'],
  ],
  [
    'mismatched then unused',
    `
    api.enqueue({method: 'POST', path: '/expected', body: {value: 1}}, {body: {}});
    api.enqueue({method: 'GET', path: '/later'}, {body: {}});
    await fetch(api.url + '/expected');
  `,
    [
      "AssertionError: expected 'GET' to be 'POST'",
      'Error: The API fixture has unused replies: [{"method":"GET","path":"/later"}]',
    ],
  ],
])(
  'the real HTTP fixture fails the owning test for %s requests',
  { timeout: fixtureTimeout },
  (_name, operation, messages) => {
    const run = runFixtureTest(apiTest(operation));
    expect(run.status, run.stderr).toBe(1);
    expect(run.test.status).toBe('failed');
    expect(run.test.failureMessages).toHaveLength(messages.length);
    for (const [index, message] of messages.entries()) {
      expect(run.test.failureMessages[index]).toContain(message);
    }
  },
);

test(
  'the real HTTP fixture passes a test whose requests match every queued reply',
  { timeout: fixtureTimeout },
  () => {
    const run = runFixtureTest(
      apiTest(`
    api.enqueue({method: 'POST', path: '/expected', body: {value: 1}}, {body: {ok: true}});
    const response = await fetch(api.url + '/expected', {method: 'POST', body: '{"value":1}'});
    if ((await response.json()).ok !== true) throw new Error('The fixture did not reply');
  `),
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.test.status).toBe('passed');
  },
);

test(
  'the mock transport fails the owning test for responses no request used',
  { timeout: fixtureTimeout },
  () => {
    const run = runFixtureTest(`
import {beforeEach, test} from 'vitest';
import {createMockPermit} from '#src/tests/helpers/mock-api';
let mock;
beforeEach(() => {
  mock = createMockPermit();
});
test('cannot leave queued responses behind', () => {
  mock.pdp.resolveWith({allow: true});
  mock.opa.rejectWith(500);
  mock.opa.resolveWith();
});
`);
    expect(run.status, run.stderr).toBe(1);
    expect(run.test.failureMessages).toHaveLength(1);
    expect(run.test.failureMessages[0]).toContain(
      'Error: Unused mock responses (pdp: 1, opa: 2); ' +
        'the SDK sent fewer requests than the test queued.',
    );
  },
);
