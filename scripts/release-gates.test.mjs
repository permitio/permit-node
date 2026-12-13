import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expect, onTestFinished, test } from 'vitest';
import { checkGateResults } from '#scripts/check-release-gates.mjs';
import { validateReviewedVersion } from '#scripts/check-release-tag.mjs';
import { expectedReleaseInventory } from '#scripts/release-evidence.mjs';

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
    .match(/needs:\s*\[([^\]]+)\]/)[1]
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
      .match(/needs:\s*\[([^\]]+)\]/)[1]
      .split(',')
      .map((name) => name.trim()),
  ).toContain('docs');
});

test('publication acceptance is an explicit failing placeholder in the publish workflow', () => {
  expect(() => checkGateResults(good(), 'candidate')).not.toThrow();
  expect(() =>
    checkGateResults(
      { candidate: { result: 'success' }, 'publication-acceptance': { result: 'failure' } },
      'publication',
    ),
  ).toThrow('Required publication checks did not succeed: publication-acceptance.');
  const workflow = readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8');
  const job = workflow.slice(
    workflow.indexOf('\n  publication-acceptance:\n'),
    workflow.indexOf('\n  publish_node_sdk:\n'),
  );
  // The job checks nothing out and installs nothing; its only step is the inline script below.
  expect(job).not.toContain('uses:');
  const [, script] = /^ {8}run: \|\n((?: {10}.*\n)+)/mu.exec(job);
  const run = spawnSync('/bin/bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { PATH: process.env.PATH },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('::error::Publication acceptance is not wired yet');
});

test('publication acceptance is one unconditional failing step with the exact message', () => {
  const workflow = parse(readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8'));
  const job = workflow.jobs['publication-acceptance'];
  expect(job).not.toHaveProperty('if');
  expect(job).not.toHaveProperty('continue-on-error');
  expect(job.steps).toHaveLength(1);
  const [step] = job.steps;
  expect(step).not.toHaveProperty('if');
  expect(step).not.toHaveProperty('continue-on-error');
  expect(step.run).toBe(
    "echo '::error::Publication acceptance is not wired yet: this workflow does not' \\\n" +
      "  'yet provide the Node release evidence that " +
      "scripts/check-publication-readiness.mjs' \\\n" +
      "  'validates, so npm publication is blocked.' >&2\n" +
      'exit 1\n',
  );
});

// Not the publish workflow's invocation (that job is a placeholder above): with its dependencies
// installed and every gate reported successful, the validator still refuses absent evidence.
test('the readiness validator fails closed without release evidence', () => {
  const output = mkdtempSync(join(tmpdir(), 'permit-readiness-quality-'));
  onTestFinished(() => rmSync(output, { recursive: true, force: true }));
  const { requiredGates } = JSON.parse(readFileSync('api-coverage/node-acceptance.json', 'utf8'));
  const run = spawnSync(
    process.execPath,
    ['scripts/check-publication-readiness.mjs', '--output', output],
    {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: 'permitio/permit-node',
        GITHUB_EVENT_NAME: 'release',
        GITHUB_ACTOR: 'release-maintainer',
        GITHUB_WORKFLOW_REF:
          'permitio/permit-node/.github/workflows/node_sdk_publish.yaml@refs/tags/v3.0.0',
        GITHUB_RUN_ID: '1',
        GITHUB_RUN_ATTEMPT: '1',
        GATE_RESULTS: JSON.stringify(
          Object.fromEntries(requiredGates.map((name) => [name, { result: 'success' }])),
        ),
      },
    },
  );
  const usage =
    'Use --evidence FILE --artifact TGZ --baseline TGZ ' +
    '--candidate-lock FILE --baseline-lock FILE --cloud DIRECTORY.';
  expect(run.status, run.stderr).toBe(2);
  expect(run.stderr).toContain(`Release evidence inspection failed: ${usage}`);
  expect(JSON.parse(readFileSync(join(output, 'report.json'), 'utf8'))).toMatchObject({
    schema: 2,
    scope: 'permit-node',
    nodeEvidence: 'INVALID',
    exitCode: 2,
    nodeReleaseReady: false,
    releaseReady: false,
    incomplete: [usage],
  });
});

for (const name of names) {
  test.each(['failure', 'skipped', 'cancelled', undefined])('%s cannot pass ' + name, (result) => {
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
  const names = job.steps.map((step) => step.name);
  const publish = names.indexOf('Publish package to NPM');
  for (const name of [
    'Require the tagged commit to be on main',
    "Require the tagged commit's CI check to have passed",
  ])
    expect(names.indexOf(name)).toBeGreaterThanOrEqual(0);
  expect(names.indexOf('Require the tagged commit to be on main')).toBeLessThan(publish);
  expect(names.indexOf("Require the tagged commit's CI check to have passed")).toBeLessThan(
    publish,
  );
});

test('the publish job fails closed when origin/main is missing', () => {
  const { root, merged } = repositoryWithMainAndBranch({ withOriginMain: false });
  expect(publishAncestryStep(root, merged).status).not.toBe(0);
});

function slackReleaseText(tag) {
  const directory = mkdtempSync(join(tmpdir(), 'release-slack-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const capture = join(directory, 'payload.json');
  writeFileSync(
    join(directory, 'curl'),
    [
      '#!/usr/bin/env bash',
      'while [[ $# -gt 0 ]]; do',
      '  if [[ "$1" == --data ]]; then printf "%s" "$2" > "$CAPTURE"; fi',
      '  shift',
      'done',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const { jobs } = parse(readFileSync('.github/workflows/node_sdk_publish.yaml', 'utf8'));
  const step = jobs['notify-slack'].steps.find(
    (candidate) => candidate.name === 'Post the release result',
  );
  const run = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step.run], {
    encoding: 'utf8',
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      CAPTURE: capture,
      SLACK_WEBHOOK_URL: 'https://hooks.example.test/release',
      RELEASE_TAG: tag,
      CANDIDATE_RESULT: 'success',
      PUBLICATION_RESULT: 'success',
      PUBLISH_RESULT: 'success',
      RUN_URL: 'https://github.example.test/run/1',
    },
  });
  expect(run.status).toBe(0);
  return JSON.parse(readFileSync(capture, 'utf8')).text;
}

test('the Slack release line escapes mrkdwn control characters in the release tag', () => {
  expect(slackReleaseText('v3.0.0<!channel> & <@U1>')).toBe(
    'permit-node release v3.0.0&lt;!channel&gt; &amp; &lt;@U1&gt;: success. ' +
      'candidate success, publication-acceptance success, publish success. ' +
      'https://github.example.test/run/1',
  );
});

test.each(['3.0.0', 'v3.0.0', 'v3.0.0+reviewed'])('permits reviewed tag %s', (tag) => {
  expect(validateReviewedVersion({ version: '3.0.0', tag, prerelease: 'false' })).toBe('3.0.0');
});

test.each(['v2.7.7', 'v3.0.1', 'minor', 'v3.0.0$(touch injected)', 'v3.0.0-rc.1'])(
  'rejects tag %s before any version mutation',
  (tag) => {
    expect(() => validateReviewedVersion({ version: '3.0.0', tag, prerelease: 'false' })).toThrow();
  },
);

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

test('changing an unavailable label cannot fabricate accepted publication evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'permit-readiness-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ['api-coverage', 'openapi'])
    cpSync(folder, join(root, folder), { recursive: true });
  const path = join(root, 'api-coverage/sources.json');
  const sources = JSON.parse(readFileSync(path, 'utf8'));
  expect(sources.unmeasuredCapabilities.sharedTarget.status).toBe('UNAVAILABLE');
  sources.unmeasuredCapabilities.sharedTarget.status = 'ADOPTED';
  writeFileSync(path, JSON.stringify(sources));
  await expect(expectedReleaseInventory(root)).rejects.toThrow(
    'Source provenance changed without a reviewed contract baseline update.',
  );
});

const ciWorkflow = parse(readFileSync('.github/workflows/ci.yaml', 'utf8'));
const ciNames = ['candidate', 'test', 'cleanup', 'secret-scan'];
const ciCloudLegs = ['cloud-setup', 'cloud-test', 'cloud-cleanup', 'cloud-required-checks'];
function ciResults(cloudResult, reviewResult = 'skipped') {
  return Object.fromEntries([
    ...ciNames.map((name) => [name, { result: 'success' }]),
    ['dependency-review', { result: reviewResult }],
    ...ciCloudLegs.map((name) => [name, { result: cloudResult }]),
  ]);
}

test('the CI job is named CI and needs exactly the PR checks and cloud legs', () => {
  const job = ciWorkflow.jobs.CI;
  expect(job.name).toBe('CI');
  expect(job.if).toBe('always()');
  expect([...job.needs].sort()).toEqual([...ciNames, 'dependency-review', ...ciCloudLegs].sort());
});
test('a same-repo run passes CI when every cloud leg succeeded', () => {
  expect(() => checkGateResults(ciResults('success'), 'ci', true)).not.toThrow();
});
test('a fork or Dependabot run passes CI when every cloud leg was skipped', () => {
  expect(() => checkGateResults(ciResults('skipped'), 'ci', false)).not.toThrow();
});
test('a pull request run passes CI when the dependency review succeeded', () => {
  expect(() => checkGateResults(ciResults('success', 'success'), 'ci', true, true)).not.toThrow();
});
test('a fork pull request passes CI with cloud legs and dependency review as expected', () => {
  expect(() => checkGateResults(ciResults('skipped', 'success'), 'ci', false, true)).not.toThrow();
});
test.each(['failure', 'cancelled', 'skipped', undefined])(
  'a pull request run with dependency review result %s fails CI',
  (result) => {
    const jobs = ciResults('success', 'success');
    jobs['dependency-review'] = { result };
    expect(() => checkGateResults(jobs, 'ci', true, true)).toThrow('dependency-review');
  },
);
test('a push run fails CI when the dependency review ran', () => {
  expect(() => checkGateResults(ciResults('success', 'success'), 'ci', true, false)).toThrow(
    'dependency-review',
  );
});
test('a cloud leg skipped on a same-repo run fails CI', () => {
  expect(() => checkGateResults(ciResults('skipped'), 'ci', true)).toThrow('cloud-setup');
});
test.each(['success', 'failure', 'cancelled', undefined])(
  'a cloud leg with result %s on a fork run fails CI',
  (result) => {
    const jobs = ciResults('skipped');
    jobs['cloud-test'] = { result };
    expect(() => checkGateResults(jobs, 'ci', false)).toThrow('cloud-test');
  },
);
test.each([...ciNames, 'dependency-review'])('the CI job cannot drop %s from its needs', (name) => {
  const jobs = Object.fromEntries(
    ciWorkflow.jobs.CI.needs.map((need) => [need, { result: 'success' }]),
  );
  delete jobs[name];
  expect(() => checkGateResults(jobs, 'ci', true)).toThrow('Missing');
});
for (const name of ciNames) {
  test.each(['failure', 'cancelled', 'skipped', undefined])(
    '%s prevents the CI stage for ' + name,
    (result) => {
      const jobs = ciResults('success');
      jobs[name] = { result };
      expect(() => checkGateResults(jobs, 'ci', true)).toThrow(name);
    },
  );
}
for (const name of ciCloudLegs) {
  test.each(['failure', 'cancelled', undefined])(
    '%s prevents a same-repo CI run for ' + name,
    (result) => {
      const jobs = ciResults('success');
      jobs[name] = { result };
      expect(() => checkGateResults(jobs, 'ci', true)).toThrow(name);
    },
  );
}
test('the CI gate refuses an unexpected job', () => {
  expect(() =>
    checkGateResults({ ...ciResults('success'), extra: { result: 'success' } }, 'ci', true),
  ).toThrow('Missing or unexpected required jobs for ci.');
});
test.each([undefined, '', 'yes'])('the CI gate CLI refuses GATE_CLOUD_REQUIRED=%s', (value) => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_PULL_REQUEST: 'false',
      GATE_RESULTS: JSON.stringify(ciResults('success')),
      ...(value === undefined ? {} : { GATE_CLOUD_REQUIRED: value }),
    },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('GATE_CLOUD_REQUIRED must be "true" or "false"');
});
test.each([undefined, '', 'yes'])('the CI gate CLI refuses GATE_PULL_REQUEST=%s', (value) => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_CLOUD_REQUIRED: 'true',
      GATE_RESULTS: JSON.stringify(ciResults('success')),
      ...(value === undefined ? {} : { GATE_PULL_REQUEST: value }),
    },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('GATE_PULL_REQUEST must be "true" or "false"');
});
test('the CI gate CLI passes a same-repo run with every cloud leg successful', () => {
  const run = spawnSync(process.execPath, ['scripts/check-release-gates.mjs'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GATE_STAGE: 'ci',
      GATE_CLOUD_REQUIRED: 'true',
      GATE_PULL_REQUEST: 'false',
      GATE_RESULTS: JSON.stringify(ciResults('success')),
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
      GATE_CLOUD_REQUIRED: 'true',
      GATE_PULL_REQUEST: 'true',
      GATE_RESULTS: JSON.stringify(ciResults('success', 'success')),
    },
  });
  expect(run.status).toBe(0);
});

const cloudNames = ['candidate', 'cloud-setup', 'cloud-test', 'cloud-cleanup'];
function cloudGood() {
  return Object.fromEntries(cloudNames.map((name) => [name, { result: 'success' }]));
}
test('PR cloud checks can pass without claiming full publication acceptance', () => {
  expect(() => checkGateResults(cloudGood(), 'cloud')).not.toThrow();
  expect(() => checkGateResults({ ...cloudGood(), extra: { result: 'success' } }, 'cloud')).toThrow(
    'Missing or unexpected required jobs for cloud.',
  );
  expect(() =>
    checkGateResults(
      { candidate: { result: 'success' }, 'publication-acceptance': { result: 'skipped' } },
      'publication',
    ),
  ).toThrow('did not succeed');
});
for (const name of cloudNames) {
  test.each(['failure', 'cancelled', 'skipped', undefined])(
    '%s prevents actual cloud completion for ' + name,
    (result) => {
      const jobs = cloudGood();
      jobs[name] = { result };
      expect(() => checkGateResults(jobs, 'cloud')).toThrow(name);
    },
  );
  test('missing cloud ' + name + ' cannot gain execution or cleanup credit', () => {
    const jobs = cloudGood();
    delete jobs[name];
    expect(() => checkGateResults(jobs, 'cloud')).toThrow('Missing');
  });
}
