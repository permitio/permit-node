import { expect, test } from 'vitest';
import { runArgv, runDiagnostics } from '#scripts/ci-diagnostics.mjs';

function captureRun(outputs, tokens = ['token-1', 'token-2']) {
  const lines = [];
  const seen = [];
  let next = 0;
  runDiagnostics(
    [
      { title: 'first', argv: ['first'] },
      { title: 'second', argv: ['second'] },
    ],
    {
      run: (argv) => {
        seen.push(argv[0]);
        return outputs[seen.length - 1];
      },
      newToken: () => tokens[next++],
      write: (line) => lines.push(line),
    },
  );
  return { lines, seen };
}

test('each command runs once inside its own group with a fresh stop-commands token', () => {
  const { lines, seen } = captureRun([
    { status: 0, output: 'ready\n' },
    { status: 1, output: 'failed\n' },
  ]);
  expect(seen).toEqual(['first', 'second']);
  expect(lines).toEqual([
    '::group::first',
    '::stop-commands::token-1',
    'ready',
    '::token-1::',
    'exit status: 0',
    '::endgroup::',
    '::group::second',
    '::stop-commands::token-2',
    'failed',
    '::token-2::',
    'exit status: 1',
    '::endgroup::',
  ]);
});

test('third-party workflow commands stay inside the stop-commands region', () => {
  const { lines } = captureRun([
    { status: 0, output: '::set-output name=x::y\n::add-mask::secret\n' },
    { status: 0, output: '' },
  ]);
  const start = lines.indexOf('::stop-commands::token-1');
  const resume = lines.indexOf('::token-1::');
  expect(start).toBeGreaterThan(-1);
  expect(resume).toBeGreaterThan(start);
  expect(lines.slice(start + 1, resume).join('\n')).toBe(
    '::set-output name=x::y\n::add-mask::secret',
  );
});

test('a command that cannot start is reported without throwing', () => {
  const run = runArgv(['permit-node-definitely-missing-command']);
  expect(run.status).toBeNull();
  expect(run.output).toContain('ENOENT');
});

test('a command that exits non-zero keeps its status and output', () => {
  const run = runArgv([
    process.execPath,
    '-e',
    "console.log('out'); console.error('err'); process.exit(3)",
  ]);
  expect(run.status).toBe(3);
  expect(run.output).toBe('out\nerr\n');
});
