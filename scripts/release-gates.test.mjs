import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expect, onTestFinished, test } from 'vitest';
import { checkGateResults } from '#scripts/check-release-gates.mjs';
import { validateReviewedVersion } from '#scripts/check-release-tag.mjs';

const names = [
  'lint',
  'types',
  'docs',
  'unit',
  'workflow-validation',
  'codegen-guard',
  'build-candidate',
  'packed-consumers',
  'dependency-security',
];
const good = () => Object.fromEntries(names.map((name) => [name, { result: 'success' }]));

test('actual candidate dependencies require docs before archive and aggregate success', () => {
  const workflow = readFileSync('.github/workflows/release-candidate.yaml', 'utf8');
  const ready = workflow.slice(workflow.indexOf('  candidate-ready:'));
  const dependencies = ready
    .match(/needs:\s*\[([^\]]+)\]/u)[1]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const results = Object.fromEntries(dependencies.map((name) => [name, { result: 'success' }]));
  expect(() => checkGateResults(results, 'candidate')).not.toThrow();
  results['docs'] = { result: 'skipped' };
  expect(() => checkGateResults(results, 'candidate')).toThrow('docs');
  const build = workflow.slice(workflow.indexOf('  build-candidate:'));
  expect(
    build
      .match(/needs:\s*\[([^\]]+)\]/u)[1]
      .split(',')
      .map((name) => name.trim()),
  ).toContain('docs');
});

for (const name of names) {
  test.each(['failure', 'skipped', 'cancelled', undefined])(`%s cannot pass ${name}`, (result) => {
    const results = good();
    results[name] = { result };
    expect(() => checkGateResults(results, 'candidate')).toThrow(name);
  });
  test(`a missing ${name} cannot pass`, () => {
    const results = good();
    delete results[name];
    expect(() => checkGateResults(results, 'candidate')).toThrow('Missing');
  });
}

test.each([
  null,
  [],
  {},
  { unexpected: { result: 'success' } },
  { ...good(), unexpected: { result: 'success' } },
])('rejects malformed job evidence', (value) =>
  expect(() => checkGateResults(value, 'candidate')).toThrow(
    'Missing or unexpected required jobs for candidate.',
  ),
);

const runCandidateGate = (results) =>
  spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GATE_STAGE: 'candidate', GATE_RESULTS: JSON.stringify(results) },
  });

test.each(['failure', 'skipped', 'cancelled'])(
  'the candidate gate CLI fails on docs %s',
  (result) => {
    const run = runCandidateGate({ ...good(), docs: { result } });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Required candidate checks did not succeed: docs.');
  },
);

test('the candidate gate CLI passes when every candidate check succeeded', () => {
  const run = runCandidateGate(good());
  expect(run.status).toBe(0);
  expect(run.stdout).toContain('Required candidate checks passed.');
});

function repositoryWithMainAndBranch({ withOriginMain = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'permit-tag-main-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd: root, encoding: 'utf8' },
    ).trim();
  git('init', '--quiet', '--initial-branch=main');
  git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'merged to main');
  const merged = git('rev-parse', 'HEAD');
  if (withOriginMain) git('update-ref', 'refs/remotes/origin/main', merged);
  git('checkout', '--quiet', '-b', 'feature');
  git('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'never merged');
  return { root, merged, unmerged: git('rev-parse', 'HEAD') };
}

function publishAncestryStep(root, sha) {
  const workflow = parse(readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8'));
  const step = workflow.jobs.publish_node_sdk.steps.find(
    (candidate) => candidate.name === 'Require the tagged commit to be on main',
  );
  return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step.run], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_SHA: sha },
  });
}

test('the publish job refuses a tagged commit that is not on origin/main', () => {
  const { root, unmerged } = repositoryWithMainAndBranch();
  const run = publishAncestryStep(root, unmerged);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('::error::Release tag commit is not on origin/main');
});

test('the publish job passes a tagged commit that is on origin/main', () => {
  const { root, merged } = repositoryWithMainAndBranch();
  expect(publishAncestryStep(root, merged).status).toBe(0);
});

test('the publish job reads full history and both tag checks before npm runs', () => {
  const { jobs } = parse(readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8'));
  const job = jobs.publish_node_sdk;
  expect(job.permissions.checks).toBe('read');
  const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  expect(checkout.with['fetch-depth']).toBe(0);
  const stepNames = job.steps.map((step) => step.name);
  const publish = stepNames.indexOf('Publish package to NPM');
  for (const name of [
    'Require the tagged commit to be on main',
    "Require the tagged commit's CI check to have passed",
  ]) {
    expect(stepNames.indexOf(name)).toBeGreaterThanOrEqual(0);
  }
  expect(stepNames.indexOf('Require the tagged commit to be on main')).toBeLessThan(publish);
  expect(stepNames.indexOf("Require the tagged commit's CI check to have passed")).toBeLessThan(
    publish,
  );
});

test('the publish job fails closed when origin/main is missing', () => {
  const { root, merged } = repositoryWithMainAndBranch({ withOriginMain: false });
  expect(publishAncestryStep(root, merged).status).not.toBe(0);
});

test.each(['3.0.0', 'v3.0.0', 'v3.0.0+reviewed'])('permits reviewed tag %s', (tag) => {
  expect(validateReviewedVersion({ version: '3.0.0', tag, prerelease: 'false' })).toBe('3.0.0');
});

test.each([
  'v2.7.7',
  'v3.0.1',
  'v3.0.0-rc.1',
  'vv3.0.0',
  'release-3.0.0',
  '3.0',
  'minor',
  'v3.0.0$(touch injected)',
])('rejects tag %s', (tag) => {
  expect(() => validateReviewedVersion({ version: '3.0.0', tag, prerelease: 'false' })).toThrow(
    'Release tag must match the committed package version',
  );
});

test('prerelease flag must match the already reviewed version', () => {
  expect(() =>
    validateReviewedVersion({ version: '3.0.0', tag: 'v3.0.0', prerelease: 'true' }),
  ).toThrow('prerelease');
  expect(() =>
    validateReviewedVersion({ version: '3.0.0-rc.1', tag: 'v3.0.0-rc.1', prerelease: 'false' }),
  ).toThrow('prerelease');
  expect(
    validateReviewedVersion({ version: '3.0.0-rc.1', tag: 'v3.0.0-rc.1', prerelease: 'true' }),
  ).toBe('3.0.0-rc.1');
  expect(validateReviewedVersion({ version: '3.0.0' })).toBe('3.0.0');
  expect(() => validateReviewedVersion({ version: 'v3.0.0' })).toThrow('normalized');
});

test.each(['3.1.0-next.1', '3.1.0-rc1', '3.1.0-1'])(
  'refuses the prerelease identifier in %s with or without a tag',
  (version) => {
    expect(() => validateReviewedVersion({ version, prerelease: 'true' })).toThrow(
      'Prerelease identifier',
    );
    expect(() => validateReviewedVersion({ version, tag: version, prerelease: 'true' })).toThrow(
      'Prerelease identifier',
    );
  },
);

const ciWorkflow = parse(readFileSync('.github/workflows/ci.yaml', 'utf8'));
const ciNames = ['candidate', 'test', 'cleanup', 'secret-scan', 'slack-scripts-test'];
function ciResults(reviewResult = 'skipped') {
  return Object.fromEntries([
    ...ciNames.map((name) => [name, { result: 'success' }]),
    ['dependency-review', { result: reviewResult }],
  ]);
}

test('the CI job is named CI and needs exactly the PR checks', () => {
  const job = ciWorkflow.jobs.CI;
  expect(job.name).toBe('CI');
  expect(job.if).toBe('always()');
  expect([...job.needs].toSorted()).toEqual([...ciNames, 'dependency-review'].toSorted());
});
test('a push run passes CI when the dependency review was skipped', () => {
  expect(() => checkGateResults(ciResults(), 'ci')).not.toThrow();
});
test('a pull request run passes CI when the dependency review succeeded', () => {
  expect(() => checkGateResults(ciResults('success'), 'ci', true)).not.toThrow();
});
test.each(['failure', 'cancelled', 'skipped', undefined])(
  'a pull request run with dependency review result %s fails CI',
  (result) => {
    const jobs = ciResults('success');
    jobs['dependency-review'] = { result };
    expect(() => checkGateResults(jobs, 'ci', true)).toThrow('dependency-review');
  },
);
test('a push run fails CI when the dependency review ran', () => {
  expect(() => checkGateResults(ciResults('success'), 'ci', false)).toThrow('dependency-review');
});
test.each([...ciNames, 'dependency-review'])('the CI job cannot drop %s from its needs', (name) => {
  const jobs = Object.fromEntries(
    ciWorkflow.jobs.CI.needs.map((need) => [need, { result: 'success' }]),
  );
  delete jobs[name];
  expect(() => checkGateResults(jobs, 'ci', true)).toThrow('Missing');
});
for (const name of ciNames) {
  test.each(['failure', 'cancelled', 'skipped', undefined])(
    `%s prevents the CI stage for ${name}`,
    (result) => {
      const jobs = ciResults();
      jobs[name] = { result };
      expect(() => checkGateResults(jobs, 'ci')).toThrow(name);
    },
  );
}
test('the CI gate refuses an unexpected job', () => {
  expect(() => checkGateResults({ ...ciResults(), extra: { result: 'success' } }, 'ci')).toThrow(
    'Missing or unexpected required jobs for ci.',
  );
});
test.each([undefined, '', 'yes'])('the CI gate CLI refuses GATE_PULL_REQUEST=%s', (value) => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_RESULTS: JSON.stringify(ciResults()),
      ...(value === undefined ? {} : { GATE_PULL_REQUEST: value }),
    },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('GATE_PULL_REQUEST must be "true" or "false"');
});
test('the CI gate CLI passes a push run with every check successful', () => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_PULL_REQUEST: 'false',
      GATE_RESULTS: JSON.stringify(ciResults()),
    },
  });
  expect(run.status).toBe(0);
  expect(run.stdout).toContain('Required ci checks passed.');
});
test('the CI gate CLI passes a pull request whose dependency review succeeded', () => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_PULL_REQUEST: 'true',
      GATE_RESULTS: JSON.stringify(ciResults('success')),
    },
  });
  expect(run.status).toBe(0);
});
