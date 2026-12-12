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
  ci: ['candidate', 'test', 'cleanup', 'dependency-review', 'secret-scan'],
  cloud: ['candidate', 'cloud-setup', 'cloud-test', 'cloud-cleanup'],
  publication: ['candidate', 'publication-acceptance'],
};

const ciCloudLegs = ['cloud-setup', 'cloud-test', 'cloud-cleanup', 'cloud-required-checks'];

function expectedResult(name, stage, cloudRequired, pullRequest) {
  if (stage === 'ci' && ciCloudLegs.includes(name)) return cloudRequired ? 'success' : 'skipped';
  if (stage === 'ci' && name === 'dependency-review') return pullRequest ? 'success' : 'skipped';
  return 'success';
}

/**
 * Requires the CI stage's `needs` to match what the event demands. Every candidate, test, cleanup
 * and secret scan job must succeed. The cloud legs must succeed when cloudRequired is true and
 * must be skipped when it is false, which is the only way forks and Dependabot PRs reach them. The
 * dependency review must succeed on pull requests and be skipped on every other event. Every other
 * stage requires success from every named job.
 */
export function checkGateResults(results, stage, cloudRequired = false, pullRequest = false) {
  const expected = stage === 'ci' ? [...stages.ci, ...ciCloudLegs] : stages[stage];
  if (
    !expected ||
    results === null ||
    typeof results !== 'object' ||
    Array.isArray(results) ||
    Object.keys(results).length !== expected.length ||
    expected.some((name) => !Object.hasOwn(results, name))
  )
    throw new Error(`Missing or unexpected required jobs for ${stage}.`);
  const failed = expected.filter(
    (name) => results[name]?.result !== expectedResult(name, stage, cloudRequired, pullRequest),
  );
  if (failed.length)
    throw new Error(`Required ${stage} checks did not succeed: ${failed.join(', ')}.`);
}

function parseFlag(name) {
  const value = process.env[name];
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`${name} must be "true" or "false", received "${value}".`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stage = process.env['GATE_STAGE'];
  const cloudRequired = stage === 'ci' ? parseFlag('GATE_CLOUD_REQUIRED') : false;
  const pullRequest = stage === 'ci' ? parseFlag('GATE_PULL_REQUEST') : false;
  checkGateResults(
    JSON.parse(process.env['GATE_RESULTS'] ?? 'null'),
    stage,
    cloudRequired,
    pullRequest,
  );
  console.log(`Required ${stage} checks passed.`);
}
