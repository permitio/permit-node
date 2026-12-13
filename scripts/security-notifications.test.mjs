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
 * Copies the scripts that the security workflow steps call into a temporary checkout.
 *
 * @param {string} cwd The checkout directory.
 */
function copyStepScripts(cwd) {
  mkdirSync(join(cwd, 'scripts'));
  for (const file of [
    'package.json',
    'audit-dependencies.mjs',
    'format-security-digest.mjs',
    'format-security-report.mjs',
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
  return runStep(target, { ...dependencySecurity.env, ...env }, (cwd) => {
    copyStepScripts(cwd);
    for (const [dir, status] of Object.entries(reports)) {
      mkdirSync(join(cwd, dir), { recursive: true });
      const report = { status, node: 'v22.13.0', lanes: [] };
      writeFileSync(join(cwd, dir, 'report.json'), JSON.stringify(report));
    }
  });
}

const dependencySecurity = workflow('dependency-security.yaml');
const auditNodes = dependencySecurity.jobs.audit.strategy.matrix.node;
const notifier = workflow('notify-slack.yaml');
const scheduled =
  "inputs.artifact-name == '' && " +
  "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";

test('every action in the notification workflows is pinned to a SHA with a version comment', () => {
  for (const name of [
    'dependency-security.yaml',
    'notify-slack.yaml',
    'api-contract-drift.yaml',
    'security-digest.yaml',
  ]) {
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

test('the scan runs twice a week and on dispatch', () => {
  const schedules = dependencySecurity.on.schedule.map((entry) => entry.cron);
  expect(schedules).toEqual(['23 8 * * 1,4']);
  expect(dependencySecurity.on).toHaveProperty('workflow_dispatch');
});

test('the Slack action is v4.1.0 with failed posts made visible', () => {
  const send = step(notifier.jobs.notify, 'Send Slack notification');
  expect(send.uses).toBe('slackapi/slack-github-action@0bc3581177d9a0f8d555e07689384b376528e8fa');
  expect(send['continue-on-error']).toBe(true);
  expect(send.with.errors).toBe(true);
  expect(send.with['payload-templated']).toBeUndefined();
});

test('without a webhook the notifier skips the send and announces it', () => {
  const notice = step(notifier.jobs.notify, 'Report that Slack is not configured');
  expect(notice.if).toBe("${{ env.SLACK_WEBHOOK_URL == '' }}");
  expect(notice.run).toContain('::notice::SLACK_WEBHOOK_URL is not set');
  expect(notifier.jobs.notify.outputs.delivered).toBe('${{ steps.send.outcome }}');
});

test('the notifier escapes Slack markup in the subject, summary and details link', () => {
  const build = step(notifier.jobs.notify, 'Build Slack payload');
  const { result, cwd } = runStep(build, {
    SUBJECT: 'deps <b> & co',
    STATUS: 'warn',
    SUMMARY: 'Bump <x> & y <!channel> <https://evil.example|click>',
    DETAILS_URL: 'https://example.test/run?a=1&b=<2>|x',
    RUN_URL: runUrl,
  });

  expect(result.status, result.stderr).toBe(0);
  const payload = readFileSync(join(cwd, 'slack-payload.json'), 'utf8');
  expect(JSON.parse(payload)).toEqual({
    text: ':warning: *deps &lt;b&gt; &amp; co* — needs attention',
    attachments: [
      {
        color: '#daa038',
        mrkdwn_in: ['text'],
        text:
          'Bump &lt;x&gt; &amp; y &lt;!channel&gt; &lt;https://evil.example│click&gt;\n' +
          '<https://example.test/run?a=1&amp;b=%3C2%3E%7Cx|View details>',
      },
    ],
  });
});

test('the scheduled report is sent with the security webhook secret', () => {
  const { notify } = dependencySecurity.jobs;
  expect(notify.uses).toBe('./.github/workflows/notify-slack.yaml');
  expect(notify.secrets.SLACK_WEBHOOK_URL).toBe('${{ secrets.SECURITY_SLACK_WEBHOOK_URL }}');
});

test('scheduled and dispatched scans never fail the audit job on findings', () => {
  for (const name of [
    'Audit before installing dependencies',
    'Audit locked and fresh consumer trees',
  ]) {
    expect(step(dependencySecurity.jobs.audit, name)['continue-on-error']).toBe(
      `\${{ ${scheduled} }}`,
    );
  }
});

test('the gate job decides the run outcome after the report is delivered', () => {
  const { gate } = dependencySecurity.jobs;
  expect(gate.needs).toEqual(['audit', 'notify']);
  expect(gate.if).toBe('${{ !cancelled() }}');
  const enforce = step(gate, 'Enforce the scan outcome');
  expect(enforce.env.SCHEDULED).toBe(`\${{ ${scheduled} }}`);
  expect(enforce.env.DELIVERY).toBe('${{ needs.notify.outputs.delivered }}');
});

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

test('a scheduled clean scan fails the gate when Slack rejected the report', () => {
  const enforce = step(dependencySecurity.jobs.gate, 'Enforce the scan outcome');
  const clean = matrixEvidence('PASS');

  const accepted = runScanStep(enforce, { SCHEDULED: 'true', DELIVERY: 'success' }, clean);
  expect(accepted.result.status, accepted.result.stderr).toBe(0);
  const rejected = runScanStep(enforce, { SCHEDULED: 'true', DELIVERY: 'failure' }, clean);
  expect(rejected.result.status, rejected.result.stderr).toBe(1);
});

test('the report and the gate name the scan directories of every audit matrix leg', () => {
  const versions = dependencySecurity.env?.SCANNED_NODE_VERSIONS?.split(' ');
  expect(versions).toEqual(auditNodes);
});

test('the report job saves the summary it posts for the weekly digest', () => {
  const { report } = dependencySecurity.jobs;
  const format = step(report, 'Format the Slack summary');
  const formatted = runScanStep(format, { GITHUB_OUTPUT: 'github-output' }, matrixEvidence('FAIL'));

  expect(formatted.result.status, formatted.result.stderr).toBe(0);
  const saved = readFileSync(join(formatted.cwd, 'security-summary.txt'), 'utf8');
  expect(saved).toBe(formatted.result.stdout);
  const upload = step(report, 'Save the summary for the weekly digest');
  expect(report.steps.indexOf(upload)).toBe(report.steps.indexOf(format) + 1);
  expect(upload.with).toEqual({
    name: 'security-summary',
    path: 'security-summary.txt',
    'if-no-files-found': 'error',
  });
});

test('a matrix leg without a scan report is INVALID in the Slack summary and the gate', () => {
  const missing = `evidence/dependency-security-${auditNodes.at(-1)}/security-report`;
  const evidence = Object.fromEntries(
    Object.entries(matrixEvidence('PASS')).filter(([dir]) => dir !== missing),
  );

  const format = step(dependencySecurity.jobs.report, 'Format the Slack summary');
  const report = runScanStep(format, { GITHUB_OUTPUT: 'github-output' }, evidence);
  expect(report.result.status, report.result.stderr).toBe(0);
  expect(report.result.stdout.split('\n')[0]).toBe('Dependency security: INVALID');
  expect(report.result.stdout).toContain(`${missing}: did not complete (report.json is missing)`);

  const enforce = step(dependencySecurity.jobs.gate, 'Enforce the scan outcome');
  const gate = runScanStep(enforce, { SCHEDULED: 'true', DELIVERY: 'success' }, evidence);
  expect(gate.result.status).toBe(2);
  expect(gate.result.stderr).toContain(`Cannot read the scan report ${missing}/report.json`);
});

test('the report is built only for scheduled runs and after the scans finish', () => {
  const { report } = dependencySecurity.jobs;
  expect(report.needs).toBe('audit');
  expect(report.if).toBe(`\${{ !cancelled() && ${scheduled} }}`);
  expect(step(report, 'Format the Slack summary').run).toContain(
    'scripts/format-security-report.mjs',
  );
});

const aggregate = workflow('ci.yaml').jobs.CI;
const ciPost = step(aggregate, 'Post the CI failure to Slack');

test('the CI aggregate posts a push-only failure line after its gate step', () => {
  const gate = step(aggregate, 'Require candidate, backend and cloud checks to match the event');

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
  const notify = drift.jobs['notify-failure'];

  expect(notify.needs).toBe('published-contracts');
  expect(notify.if).toBe("${{ !cancelled() && needs.published-contracts.result == 'failure' }}");
  expect(notify.uses).toBe('./.github/workflows/notify-slack.yaml');
  expect(notify.with.status).toBe('fail');
  expect(notify.with.subject).toBe('permit-node API contract drift');
  expect(notify.secrets.SLACK_WEBHOOK_URL).toBe('${{ secrets.SLACK_WEBHOOK_URL }}');
});

const digest = workflow('security-digest.yaml');
const digestPost = step(digest.jobs.digest, 'Post the digest to Slack');

test('the security digest runs weekly and formats before it posts', () => {
  const job = digest.jobs.digest;

  expect(digest.on.schedule).toEqual([{ cron: '31 9 * * 1' }]);
  expect(digest.on.workflow_dispatch).toBeNull();
  expect(digestPost.if).toBeUndefined();
  expect(digestPost.env.SECURITY_SLACK_WEBHOOK_URL).toBe(
    '${{ secrets.SECURITY_SLACK_WEBHOOK_URL }}',
  );
  const format = step(job, 'Format the digest');
  expect(format.run).toContain('scripts/format-security-digest.mjs');
  expect(job.steps.indexOf(digestPost)).toBeGreaterThan(job.steps.indexOf(format));
});

/**
 * Runs the digest's scan lookup and formatting steps as one script, with a stub `gh` that lists
 * one dependency scan run and serves its saved summary when `savedSummary` is given.
 *
 * @param {string | null} savedSummary The run's `security-summary.txt`, or `null` when the run
 *   saved none.
 * @returns {{ result: import('node:child_process').SpawnSyncReturns<string>, cwd: string,
 *   digestText: string, ghCalls: string[] }} The shell result, its directory, the digest text and
 *   each recorded `gh` call.
 */
function runDigestLookup(savedSummary) {
  const job = digest.jobs.digest;
  const read = step(job, 'Read the last dependency scan');
  const format = step(job, 'Format the digest');
  const run = { databaseId: 7, url: runUrl, createdAt: '2026-12-10T08:23:00Z' };
  const { result, cwd } = runStep(
    { run: `${read.run}\n${format.run}` },
    {
      GH_TOKEN: 'token',
      GITHUB_REPOSITORY: 'permitio/permit-node',
      GH_RUNS: JSON.stringify([run]),
      GH_SAVED: savedSummary === null ? '0' : '1',
      GH_SUMMARY: savedSummary ?? '',
    },
    (dir) => {
      copyStepScripts(dir);
      writeFileSync(join(dir, 'pulls.json'), '[]');
      writeFileSync(
        join(dir, 'bin', 'gh'),
        [
          '#!/bin/bash',
          'set -euo pipefail',
          'printf "%s\\n" "$*" >> "$RUNNER_TEMP/gh-calls"',
          'case "$1 $2" in',
          '  "run list") printf "%s\\n" "$GH_RUNS" ;;',
          '  "api "*) printf "%s\\n" "$GH_SAVED" ;;',
          '  "run download")',
          '    while [[ "$1" != --dir ]]; do shift; done',
          '    mkdir -p "$2"',
          '    printf "%s" "$GH_SUMMARY" > "$2/security-summary.txt" ;;',
          '  *) exit 64 ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
    },
  );
  const payloadFile = join(cwd, 'slack-digest.json');
  const digestText = existsSync(payloadFile)
    ? JSON.parse(readFileSync(payloadFile, 'utf8')).text
    : '';
  const ghCalls = readFileSync(join(cwd, 'gh-calls'), 'utf8').trim().split('\n');
  return { result, cwd, digestText, ghCalls };
}

test('the digest reports the saved report of the last completed scan on main', () => {
  const summary =
    'Dependency security: FAIL\nevidence/a locked-runtime (Node v24.0.0): FAIL, 1 findings\n';
  const { result, cwd, digestText, ghCalls } = runDigestLookup(summary);

  expect(result.status, result.stderr).toBe(0);
  expect(digestText).toContain(`Last dependency scan: FAIL on 2026-12-10 <${runUrl}|run>`);
  expect(ghCalls[0]).toContain('--workflow dependency-security.yaml --branch main');
  expect(ghCalls[0]).toContain('--status completed --limit 1');
  expect(ghCalls[2]).toBe(
    'run download 7 --repo permitio/permit-node --name security-summary ' +
      `--dir ${join(cwd, 'last-scan')}`,
  );
});

test('the digest still posts when the last scan run saved no report', () => {
  const { result, digestText, ghCalls } = runDigestLookup(null);

  expect(result.status, result.stderr).toBe(0);
  expect(digestText).toContain(
    `Last dependency scan: no saved report on 2026-12-10 <${runUrl}|run>`,
  );
  expect(ghCalls.some((call) => call.startsWith('run download'))).toBe(false);
});

test('the digest posts the formatted payload file to the security webhook', () => {
  const { result, cwd, curlArgs } = runPostStep(digestPost, {
    SECURITY_SLACK_WEBHOOK_URL: webhook,
  });

  expect(result.status, result.stderr).toBe(0);
  expect(postedData(curlArgs)).toBe(`@${join(cwd, 'slack-digest.json')}`);
  expect(curlArgs).toContain('--fail');
  expect(curlArgs?.at(-2)).toBe(webhook);
});

test('without the security webhook the digest is not posted and a notice says so', () => {
  const { result, curlArgs } = runPostStep(digestPost, { SECURITY_SLACK_WEBHOOK_URL: '' });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('::notice::SECURITY_SLACK_WEBHOOK_URL is not set');
  expect(curlArgs).toBeUndefined();
});

test('the API coverage README names the owning team and the Slack alert', () => {
  const readme = readFileSync(join(root, 'api-coverage/README.md'), 'utf8');

  expect(readme).toContain('`@permitio/r-d`');
  expect(readme).toContain('`SLACK_WEBHOOK_URL`');
  expect(readme).not.toContain('owned through');
});
