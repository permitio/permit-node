import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const runUrl = 'https://github.com/permitio/permit-node/actions/runs/7';
const webhook = 'https://hooks.slack.test/services/T/B/Z';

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
 * Runs a workflow step's script with a stub curl that records its arguments. When
 * `serverRejects` is set, the stub behaves like curl given a 4xx response: it exits 22 only when
 * `--fail` is passed.
 *
 * @param {{ run: string }} postStep The parsed step.
 * @param {Record<string, string>} env The step environment.
 * @param {boolean} [serverRejects] Whether the stub Slack server rejects the post.
 * @returns {{ result: import('node:child_process').SpawnSyncReturns<string>, cwd: string,
 *   curlArgs: string[] | undefined }} The shell result, its directory and the curl arguments.
 */
function runPostStep(postStep, env, serverRejects = false) {
  const { result, cwd } = runStep(
    postStep,
    { CURL_SERVER_REJECTS: serverRejects ? '1' : '0', ...env },
    (dir) =>
      writeFileSync(
        join(dir, 'bin', 'curl'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          'printf "%s\\n" "$@" > "$RUNNER_TEMP/curl-args"',
          'if [[ "$CURL_SERVER_REJECTS" == 1 && " $* " == *" --fail "* ]]; then exit 22; fi',
          '',
        ].join('\n'),
        { mode: 0o755 },
      ),
  );
  const argsFile = join(cwd, 'curl-args');
  const curlArgs = existsSync(argsFile) ? readFileSync(argsFile, 'utf8').split('\n') : undefined;
  return { result, cwd, curlArgs };
}

/**
 * Returns the value that follows `--data` in the recorded curl arguments.
 *
 * @param {string[] | undefined} curlArgs The recorded arguments.
 * @returns {string} The `--data` value.
 * @throws {Error} When curl was not called or was called without `--data`.
 */
function postedData(curlArgs) {
  if (!curlArgs) throw new Error('curl was not called');
  const data = curlArgs[curlArgs.indexOf('--data') + 1];
  if (data === undefined) throw new Error('curl was called without --data');
  return data;
}

/**
 * Copies the scripts that the dependency gate step calls into a temporary checkout.
 *
 * @param {string} cwd The checkout directory.
 */
function copyStepScripts(cwd) {
  mkdirSync(join(cwd, 'scripts'));
  for (const file of ['package.json', 'audit-dependencies.mjs', 'github-output.mjs']) {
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
const auditNodes = reusableScan.jobs.audit.strategy.matrix.node;
const security = workflow('security.yaml');
const { notify } = security.jobs;
const aggregate = workflow('ci.yaml').jobs.CI;
const ciPost = step(aggregate, 'Post the CI failure to Slack');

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
  expect(security.on.schedule).toEqual([{ cron: '0 9 * * 1,4' }]);
  expect(security.on).toHaveProperty('workflow_dispatch');
});

test('the reusable dependency scan has no schedule, no dispatch and no Slack job', () => {
  expect(Object.keys(reusableScan.on)).toEqual(['workflow_call']);
  expect(Object.keys(reusableScan.jobs)).toEqual(['audit', 'gate']);
  const text = readFileSync(join(root, '.github/workflows/dependency-security.yaml'), 'utf8');
  expect(text).not.toContain('notify-slack');
  expect(text).not.toContain('SLACK');
});

test('the candidate release gate calls the scan without the scheduled findings policy', () => {
  const call = workflow('release-candidate.yaml').jobs['dependency-security'];
  expect(call.with).toStrictEqual({
    'artifact-name': 'release-candidate',
    'artifact-sha256': '${{ needs.build-candidate.outputs.sha256 }}',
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

test('the gate needs only the scans and takes the findings policy from its caller', () => {
  const { gate } = reusableScan.jobs;
  expect(gate.needs).toBe('audit');
  expect(gate.if).toBe('${{ !cancelled() }}');
  const enforce = step(gate, 'Enforce the scan outcome');
  expect(enforce.env.FAIL_ON_FINDINGS).toBe('${{ inputs.fail-on-findings }}');
});

test('a gate with findings fails only when the caller asks for it', () => {
  const enforce = step(reusableScan.jobs.gate, 'Enforce the scan outcome');
  const findings = matrixEvidence('FAIL');

  const failing = runScanStep(enforce, { FAIL_ON_FINDINGS: 'true' }, findings);
  expect(failing.result.status).toBe(1);
  const reporting = runScanStep(enforce, { FAIL_ON_FINDINGS: 'false' }, findings);
  expect(reporting.result.status, reporting.result.stderr).toBe(0);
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

test('the scan and the gate name the scan directories of every audit matrix leg', () => {
  expect(reusableScan.env?.SCANNED_NODE_VERSIONS?.split(' ')).toEqual(auditNodes);
  expect(security.env?.SCANNED_NODE_VERSIONS?.split(' ')).toEqual(auditNodes);
});

test('the notice waits for every job and runs even when one of them fails', () => {
  expect(notify.needs).toEqual(['dependency-security', 'gitleaks', 'trufflehog', 'dependabot']);
  expect(notify.if).toBe('${{ !cancelled() }}');
  expect(notify.permissions).toStrictEqual({ contents: 'read' });
});

test('the notice runs the TypeScript notifier on Node 24.24.0 with each job result', () => {
  const setup = step(notify, 'Set up Node.js');
  expect(setup.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/u);
  expect(setup.with['node-version']).toBe('24.24.0');

  const post = step(notify, 'Post the weekly security notice to Slack');
  expect(post.run).toBe('node scripts/slack-notify.ts');
  expect(post.env).toStrictEqual({
    SLACK_NOTICE: 'weekly',
    AUDIT_DIR: '${{ runner.temp }}/audit',
    AUDIT_RESULT: '${{ needs.dependency-security.result }}',
    GITLEAKS_RESULT: '${{ needs.gitleaks.result }}',
    GITLEAKS_FINDINGS: '${{ needs.gitleaks.outputs.findings }}',
    TRUFFLEHOG_RESULT: '${{ needs.trufflehog.result }}',
    TRUFFLEHOG_VERIFIED: '${{ needs.trufflehog.outputs.verified }}',
    DEPENDABOT_FILE: '${{ runner.temp }}/dependabot/dependabot.json',
    SECURITY_SLACK_WEBHOOK_URL: '${{ secrets.SECURITY_SLACK_WEBHOOK_URL }}',
  });
});

test('a missing scan report or Dependabot queue does not stop the notice from running', () => {
  for (const name of ['Download the dependency scan reports', 'Download the Dependabot queue']) {
    expect(step(notify, name)['continue-on-error']).toBe(true);
  }
});

test('the Dependabot queue lists the open pull requests into a file for the notice', () => {
  const queue = security.jobs.dependabot;
  expect(queue.permissions).toStrictEqual({ contents: 'read', 'pull-requests': 'read' });
  const read = step(queue, 'Read open Dependabot pull requests');
  const { result, cwd } = runStep(
    read,
    { GITHUB_REPOSITORY: 'permitio/permit-node', GH_TOKEN: 'x' },
    (dir) => {
      writeFileSync(
        join(dir, 'bin', 'gh'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          'printf "%s\\n" "$*" > "$RUNNER_TEMP/gh-args"',
          "printf '[]\\n'",
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    },
  );

  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(cwd, 'gh-args'), 'utf8')).toContain(
    '--author app/dependabot --state open --limit 200 --json number,title,url,createdAt',
  );
  expect(readFileSync(join(cwd, 'dependabot.json'), 'utf8')).toBe('[]\n');
});

test('the CI aggregate posts a push-only failure line after its gate step', () => {
  const gate = step(aggregate, 'Require candidate and backend checks to match the event');

  expect(ciPost.if).toBe("${{ failure() && github.event_name == 'push' }}");
  expect(ciPost.env.SLACK_WEBHOOK_URL).toBe('${{ secrets.SLACK_WEBHOOK_URL }}');
  expect(aggregate.steps.indexOf(ciPost)).toBe(aggregate.steps.indexOf(gate) + 1);
});

test('a failed CI run on main posts one line naming CI and linking the run', () => {
  const { result, curlArgs } = runPostStep(ciPost, { SLACK_WEBHOOK_URL: webhook, RUN_URL: runUrl });

  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(postedData(curlArgs))).toEqual({
    text: `permit-node CI: failure on main. A required gate failed. ${runUrl}`,
  });
  expect(curlArgs?.at(-2)).toBe(webhook);
});

test('a rejected CI failure post fails the step', () => {
  const { result } = runPostStep(ciPost, { SLACK_WEBHOOK_URL: webhook, RUN_URL: runUrl }, true);

  expect(result.status).not.toBe(0);
});

test('without the webhook the CI failure is not posted and a notice says so', () => {
  const { result, curlArgs } = runPostStep(ciPost, { SLACK_WEBHOOK_URL: '', RUN_URL: runUrl });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('::notice::SLACK_WEBHOOK_URL is not set');
  expect(curlArgs).toBeUndefined();
});

test('drift sends a fail notification only when the published-contracts job fails', () => {
  const drift = workflow('api-contract-drift.yaml');
  const notifyFailure = drift.jobs['notify-failure'];

  expect(notifyFailure.needs).toBe('published-contracts');
  expect(notifyFailure.if).toBe(
    "${{ !cancelled() && needs.published-contracts.result == 'failure' }}",
  );
  expect(notifyFailure.uses).toBe('./.github/workflows/notify-slack.yaml');
  expect(notifyFailure.with.status).toBe('fail');
  expect(notifyFailure.with.subject).toBe('permit-node API contract drift');
  expect(notifyFailure.secrets.SLACK_WEBHOOK_URL).toBe('${{ secrets.SLACK_WEBHOOK_URL }}');
});

test('the API coverage README names the owning team and the Slack alert', () => {
  const readme = readFileSync(join(root, 'api-coverage/README.md'), 'utf8');

  expect(readme).toContain('`@permitio/r-d`');
  expect(readme).toContain('`SLACK_WEBHOOK_URL`');
  expect(readme).not.toContain('owned through');
});
