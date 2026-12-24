import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Loads a workflow file from the repository.
 *
 * @param {string} name A file name under `.github/workflows`.
 * @returns {Record<string, any>} The parsed workflow.
 */
function workflow(name) {
  return parse(readFileSync(join(root, '.github/workflows', name), 'utf8'));
}

/**
 * Finds the one step with a given name in a job.
 *
 * @param {Record<string, any>} job A parsed job.
 * @param {string} name The step name.
 * @returns {Record<string, any>} The step.
 * @throws {Error} When no step, or more than one, has that name.
 */
function step(job, name) {
  const matches = job.steps.filter((candidate) => candidate.name === name);
  if (matches.length !== 1) {
    throw new Error(`expected one step named "${name}", found ${matches.length}`);
  }
  return matches[0];
}

/**
 * Runs a workflow step's script under bash in a new temporary directory, as the runner does. That
 * directory is the working directory and `RUNNER_TEMP`, and its `bin` comes first on `PATH`.
 *
 * @param {{ run: string }} target The parsed step.
 * @param {Record<string, string>} env The step environment.
 * @param {(cwd: string) => void} [prepare] Writes the files the step reads before it runs.
 * @returns {{ result: import('node:child_process').SpawnSyncReturns<string>, cwd: string }} The
 *   shell result and its directory.
 */
function runStep(target, env, prepare = () => {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-step-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  prepare(cwd);
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-euo', 'pipefail', '-c', target.run],
    {
      cwd,
      encoding: 'utf8',
      env: { PATH: bin + delimiter + process.env['PATH'], RUNNER_TEMP: cwd, ...env },
    },
  );
  return { result, cwd };
}

/**
 * Copies the scripts that the dependency gate step calls into a temporary checkout.
 *
 * @param {string} cwd The checkout directory.
 */
function copyStepScripts(cwd) {
  mkdirSync(join(cwd, 'scripts'));
  for (const file of [
    'package.json',
    'audit-dependencies.mjs',
    'audit-findings.mjs',
    'github-output.mjs',
  ]) {
    copyFileSync(join(root, 'scripts', file), join(cwd, 'scripts', file));
  }
}

/**
 * Runs a dependency security step in a temporary checkout that holds the scripts it calls and one
 * `report.json` per scan directory. The step also sees the workflow-level environment.
 *
 * @param {{ run: string }} target The parsed step.
 * @param {Record<string, string>} env The step environment.
 * @param {Record<string, string>} reports The gate status of each scan directory, by its path
 *   relative to the checkout.
 * @returns {{ result: import('node:child_process').SpawnSyncReturns<string>, cwd: string }} The
 *   shell result and its directory.
 */
function runScanStep(target, env, reports) {
  return runStep(target, { ...reusableScan.env, ...env }, (cwd) => {
    copyStepScripts(cwd);
    for (const [dir, status] of Object.entries(reports)) {
      mkdirSync(join(cwd, dir), { recursive: true });
      const report = { status, node: 'v22.13.0', lanes: [] };
      writeFileSync(join(cwd, dir, 'report.json'), JSON.stringify(report));
    }
  });
}

/**
 * Lists every scan directory the dependency security matrix uploads, each with one gate status.
 *
 * @param {string} status The gate status of every report.
 * @returns {Record<string, string>} The status of each scan directory, by its path.
 */
function matrixEvidence(status) {
  return Object.fromEntries(
    auditNodes.flatMap((node) =>
      ['security-report', 'security-preinstall'].map((kind) => [
        `evidence/dependency-security-${node}/${kind}`,
        status,
      ]),
    ),
  );
}

const reusableScan = workflow('dependency-security.yaml');
const candidateScan = workflow('release-candidate.yaml').jobs['dependency-security'];
const auditNodes = reusableScan.jobs.audit.strategy.matrix.node;
const security = workflow('security.yaml');
const aggregate = workflow('ci.yaml').jobs.CI;

test('every action in the security workflows is pinned to a SHA with a version comment', () => {
  for (const name of ['security.yaml', 'dependency-security.yaml']) {
    const text = readFileSync(join(root, '.github/workflows', name), 'utf8');
    const references = text
      .split('\n')
      .filter((line) => /^\s*(?:- )?uses: /u.test(line) && !line.includes('uses: ./'));
    expect(references.length, name).toBeGreaterThan(0);
    for (const line of references) {
      expect(line, `${name}: ${line.trim()}`).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+/u);
    }
  }
});

test('the security workflow runs on Mondays and Thursdays and on dispatch', () => {
  expect(security.on.schedule).toEqual([{ cron: '17 9 * * 1,4' }]);
  expect(security.on).toHaveProperty('workflow_dispatch');
});

test('the reusable dependency scan has no schedule, no dispatch and no Slack job', () => {
  expect(Object.keys(reusableScan.on)).toEqual(['workflow_call']);
  expect(Object.keys(reusableScan.jobs)).toEqual(['audit', 'gate']);
  const text = readFileSync(join(root, '.github/workflows/dependency-security.yaml'), 'utf8');
  expect(text).not.toContain('SLACK');
});

test('every caller of the reusable scan must state its findings policy', () => {
  const input = reusableScan.on.workflow_call.inputs['fail-on-findings'];
  expect(input.type).toBe('boolean');
  expect(input.required).toBe(true);
  expect(input).not.toHaveProperty('default');
});

test('the candidate release gate calls the scan with fail-on-findings: true', () => {
  expect(candidateScan.uses).toBe('./.github/workflows/dependency-security.yaml');
  expect(candidateScan.with).toStrictEqual({
    'artifact-name': 'release-candidate',
    'artifact-sha256': '${{ needs.build-candidate.outputs.sha256 }}',
    'fail-on-findings': true,
  });
});

test('the scheduled call reports findings and keeps the gate for an incomplete scan', () => {
  const call = security.jobs['dependency-security'];
  expect(call.uses).toBe('./.github/workflows/dependency-security.yaml');
  expect(call.with).toStrictEqual({ 'fail-on-findings': false });
  expect(call.permissions).toStrictEqual({ contents: 'read' });
  for (const name of [
    'Audit before installing dependencies',
    'Audit locked and fresh consumer trees',
  ]) {
    expect(step(reusableScan.jobs.audit, name)['continue-on-error']).toBe(
      '${{ !inputs.fail-on-findings }}',
    );
  }
});

test('only the full scan, which reads GitHub advisories, gets the read-only job token', () => {
  expect(reusableScan.permissions).toStrictEqual({ contents: 'read' });
  const { audit } = reusableScan.jobs;
  expect(audit).not.toHaveProperty('permissions');
  expect(audit.steps.filter((entry) => entry.env?.GH_TOKEN).map(({ name }) => name)).toEqual([
    'Audit locked and fresh consumer trees',
  ]);
  expect(step(audit, 'Audit locked and fresh consumer trees').env.GH_TOKEN).toBe(
    '${{ github.token }}',
  );
});

test('the gate needs only the scans and takes the findings policy from its caller', () => {
  const { gate } = reusableScan.jobs;
  expect(gate.needs).toBe('audit');
  expect(gate.if).toBe('${{ !cancelled() }}');
  const enforce = step(gate, 'Enforce the scan outcome');
  expect(enforce.env.FAIL_ON_FINDINGS).toBe('${{ inputs.fail-on-findings }}');
});

test('findings fail the candidate gate and pass the scheduled one', () => {
  const enforce = step(reusableScan.jobs.gate, 'Enforce the scan outcome');
  const findings = matrixEvidence('FAIL');
  for (const [caller, expected] of [
    [candidateScan, 1],
    [security.jobs['dependency-security'], 0],
  ]) {
    const policy = String(caller.with['fail-on-findings']);
    const { result } = runScanStep(enforce, { FAIL_ON_FINDINGS: policy }, findings);
    expect(result.status, `fail-on-findings: ${policy}\n${result.stderr}`).toBe(expected);
  }
});

test('a clean scan passes the gate whichever findings policy is set', () => {
  const enforce = step(reusableScan.jobs.gate, 'Enforce the scan outcome');
  const clean = matrixEvidence('PASS');
  for (const policy of ['true', 'false']) {
    const { result } = runScanStep(enforce, { FAIL_ON_FINDINGS: policy }, clean);
    expect(result.status, result.stderr).toBe(0);
  }
});

test('an INVALID scan fails the gate whichever findings policy is set', () => {
  const enforce = step(reusableScan.jobs.gate, 'Enforce the scan outcome');
  const invalid = {
    ...matrixEvidence('PASS'),
    [`evidence/dependency-security-${auditNodes.at(-1)}/security-report`]: 'INVALID',
  };
  for (const policy of ['true', 'false']) {
    const { result } = runScanStep(enforce, { FAIL_ON_FINDINGS: policy }, invalid);
    expect(result.status).toBe(2);
  }
});

test('a matrix leg without a scan report is INVALID in the gate', () => {
  const missing = `evidence/dependency-security-${auditNodes.at(-1)}/security-report`;
  const evidence = Object.fromEntries(
    Object.entries(matrixEvidence('PASS')).filter(([dir]) => dir !== missing),
  );

  const enforce = step(reusableScan.jobs.gate, 'Enforce the scan outcome');
  const gate = runScanStep(enforce, { FAIL_ON_FINDINGS: 'false' }, evidence);
  expect(gate.result.status).toBe(2);
  expect(gate.result.stderr).toContain(`Cannot read the scan report ${missing}/report.json`);
});

test('the gate names the scan directories of every audit matrix leg', () => {
  expect(reusableScan.env?.SCANNED_NODE_VERSIONS?.split(' ')).toEqual(auditNodes);
});

test('the Slack message names the reports of every audit matrix leg', () => {
  const upload = step(reusableScan.jobs.audit, 'Save dependency security evidence');
  expect(upload.with.name).toBe('dependency-security-${{ matrix.node }}');
  const kinds = upload.with.path.split('\n').flatMap((line) => /^(.+)\/$/u.exec(line)?.[1] ?? []);
  expect(kinds).toEqual(['security-preinstall', 'security-report']);
  const download = step(security.jobs.notify, 'Download the dependency scan reports');
  expect(download.with.path).toBe('${{ runner.temp }}/audit');

  const post = step(security.jobs.notify, 'Post the results to Slack');
  const { files } = JSON.parse(post.with.config).parts.find(({ type }) => type === 'report');
  expect(files).toEqual(
    auditNodes.flatMap((node) =>
      kinds.map((kind) => ({
        name: `Node ${node} ${kind}`,
        file: `{env.RUNNER_TEMP}/audit/dependency-security-${node}/${kind}/findings.json`,
      })),
    ),
  );
});

const day = 86_400_000;

/**
 * Runs the step that counts the Dependabot queue, with a `gh` that answers with the given text.
 *
 * @param {string} answer What `gh` prints.
 * @param {number} [status] The exit status of `gh`.
 * @returns {{ result: import('node:child_process').SpawnSyncReturns<string>, args: string,
 *   outputs: string }} The shell result, the arguments of `gh` and the step outputs.
 */
function countQueue(answer, status = 0) {
  const queue = step(security.jobs.notify, 'Count the Dependabot queue');
  const target = { run: join(root, queue.run) };
  const env = {
    GITHUB_REPOSITORY: 'permitio/permit-node',
    GH_TOKEN: 'x',
    GITHUB_OUTPUT: 'outputs',
  };
  const { result, cwd } = runStep(target, env, (dir) => {
    writeFileSync(join(dir, 'outputs'), '');
    writeFileSync(join(dir, 'answer'), answer);
    writeFileSync(
      join(dir, 'bin', 'gh'),
      [
        '#!/bin/bash',
        'set -euo pipefail',
        'printf "%s" "$*" > "$RUNNER_TEMP/gh-args"',
        'cat "$RUNNER_TEMP/answer"',
        `exit ${status}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  });
  const read = (name) => readFileSync(join(cwd, name), 'utf8');
  return { result, args: read('gh-args'), outputs: read('outputs') };
}

test('the Dependabot queue gives the number of open pull requests and the oldest age', () => {
  const ages = [2.5, 9.5, 0.1];
  const prs = ages.map((age) => ({
    createdAt: new Date(Date.now() - age * day).toISOString().replace(/\.\d+Z$/u, 'Z'),
  }));
  const { result, args, outputs } = countQueue(JSON.stringify(prs));

  expect(result.status, result.stderr).toBe(0);
  expect(args).toMatch(/^pr list --repo permitio\/permit-node --app dependabot --state open /u);
  expect(args).toContain('--json createdAt');
  // A random delimiter, so no value can end its output early and add another.
  expect(outputs).toMatch(
    /^open<<(?<end>output-[\da-f]{32})\n3\n\k<end>\noldest_days<<\k<end>\n9\n\k<end>\n$/u,
  );
});

test('an empty Dependabot queue has no oldest age', () => {
  const { result, outputs } = countQueue('[]');
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toMatch(
    /^open<<(?<end>output-[\da-f]{32})\n0\n\k<end>\noldest_days<<\k<end>\n\n\k<end>\n$/u,
  );
});

test('a Dependabot queue that cannot be read fails the count and gives no outputs', () => {
  const { result, outputs } = countQueue('', 1);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('::warning title=Dependabot queue not counted::');
  expect(outputs).toBe('');
});

test('the CI aggregate checks out its gate script with only the workflow contents: read', () => {
  expect(workflow('ci.yaml').permissions).toStrictEqual({ contents: 'read' });
  expect(aggregate.permissions).toBeUndefined();
  expect(aggregate.steps[0].uses).toMatch(/^actions\/checkout@[\da-f]{40}$/u);
  expect(aggregate.steps[0].with['persist-credentials']).toBe(false);
});

test('the API coverage README names the owning team and the Slack alert', () => {
  const readme = readFileSync(join(root, 'api-coverage/README.md'), 'utf8');

  expect(readme).toContain('`@permitio/r-d`');
  expect(readme).toContain('`PERMITIO_RND_SLACK_WEBHOOK_URL`');
  expect(readme).not.toContain('owned through');
});
