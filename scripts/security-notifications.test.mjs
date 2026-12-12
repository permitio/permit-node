import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
 * Asserts every `uses:` reference in a workflow is pinned to a full commit SHA.
 *
 * @param {Record<string, any>} parsed A parsed workflow.
 */
function expectPinnedActions(parsed) {
  for (const job of Object.values(parsed.jobs)) {
    for (const candidate of job.steps ?? []) {
      if (candidate.uses !== undefined) {
        expect(candidate.uses).toMatch(/@[0-9a-f]{40}$/);
      }
    }
  }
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
  const cwd = mkdtempSync(join(tmpdir(), 'permit-slack-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  const argsFile = join(cwd, 'curl-args');
  writeFileSync(
    join(bin, 'curl'),
    [
      '#!/bin/bash',
      'set -euo pipefail',
      'printf "%s\\n" "$@" > "$CURL_ARGS_FILE"',
      'if [[ "$CURL_SERVER_REJECTS" == 1 && " $* " == *" --fail "* ]]; then exit 22; fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-euo', 'pipefail', '-c', postStep.run],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: bin + delimiter + process.env['PATH'],
        CURL_ARGS_FILE: argsFile,
        CURL_SERVER_REJECTS: serverRejects ? '1' : '0',
        RUNNER_TEMP: cwd,
        ...env,
      },
    },
  );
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
  expectPinnedActions(drift);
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
  expectPinnedActions(digest);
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
