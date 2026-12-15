import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const stages = {
  candidate: [
    'lint',
    'types',
    'docs',
    'unit',
    'workflow-validation',
    'codegen-guard',
    'build-candidate',
    'packed-consumers',
    'dependency-security',
  ],
  ci: ['candidate', 'test', 'cleanup', 'dependency-review', 'secret-scan', 'slack-scripts-test'],
};

function expectedResult(name, stage, pullRequest) {
  if (stage === 'ci' && name === 'dependency-review') return pullRequest ? 'success' : 'skipped';
  return 'success';
}

/**
 * Requires a stage's `needs` to match what the event demands. Every job must succeed, except the
 * CI stage's dependency review, which must succeed on pull requests and be skipped on every other
 * event.
 */
export function checkGateResults(results, stage, pullRequest = false) {
  const expected = stages[stage];
  if (
    !expected ||
    results === null ||
    typeof results !== 'object' ||
    Array.isArray(results) ||
    Object.keys(results).length !== expected.length ||
    expected.some((name) => !Object.hasOwn(results, name))
  ) {
    throw new Error(`Missing or unexpected required jobs for ${stage}.`);
  }
  const failed = expected.filter(
    (name) => results[name]?.result !== expectedResult(name, stage, pullRequest),
  );
  if (failed.length > 0) {
    throw new Error(`Required ${stage} checks did not succeed: ${failed.join(', ')}.`);
  }
}

function parseFlag(name) {
  const value = process.env[name];
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be "true" or "false", received "${value}".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stage = process.env['GATE_STAGE'];
  const pullRequest = stage === 'ci' ? parseFlag('GATE_PULL_REQUEST') : false;
  checkGateResults(JSON.parse(process.env['GATE_RESULTS'] ?? 'null'), stage, pullRequest);
  console.log(`Required ${stage} checks passed.`);
}
