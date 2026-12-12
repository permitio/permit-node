import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Reads and parses a workflow file under `.github/workflows`.
 *
 * @param {string} name The workflow file name.
 * @returns {Record<string, any>} The parsed workflow.
 */
function workflow(name) {
  return parse(readFileSync(join(root, '.github/workflows', name), 'utf8'));
}

/**
 * Returns the step with the given name from a job.
 *
 * @param {Record<string, any>} job A parsed job.
 * @param {string} name The step name.
 * @returns {Record<string, any>} The one matching step.
 * @throws {Error} When no step or more than one step has the name.
 */
function step(job, name) {
  const matches = job.steps.filter((entry) => entry.name === name);
  if (matches.length !== 1) throw new Error(`expected one step named ${name}`);
  return matches[0];
}

const dependencySecurity = workflow('dependency-security.yaml');
const notifier = workflow('notify-slack.yaml');
const scheduled =
  "inputs.artifact-name == '' && " +
  "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";

test('the scan runs twice a week and on dispatch', () => {
  const schedules = dependencySecurity.on.schedule.map((entry) => entry.cron);
  expect(schedules).toEqual(['23 8 * * 1,4']);
  expect(dependencySecurity.on).toHaveProperty('workflow_dispatch');
});

test('every action reference is pinned to a full commit SHA with a version comment', () => {
  for (const name of ['dependency-security.yaml', 'notify-slack.yaml']) {
    const text = readFileSync(join(root, '.github/workflows', name), 'utf8');
    const references = text.split('\n').filter((line) => /^\s*(- )?uses: /u.test(line));
    for (const line of references) {
      if (line.includes('uses: ./')) continue;
      expect(line, `${name}: ${line.trim()}`).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+/u);
    }
  }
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

test('the scheduled report is sent with the security webhook secret', () => {
  const notify = dependencySecurity.jobs.notify;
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
  const gate = dependencySecurity.jobs.gate;
  expect(gate.needs).toEqual(['audit', 'notify']);
  expect(gate.if).toBe('${{ !cancelled() }}');
  const enforce = step(gate, 'Enforce the scan outcome');
  expect(enforce.env.DELIVERED).toBe("${{ needs.notify.outputs.delivered == 'success' }}");
  expect(enforce.run).toContain('args=(--gate)');
  expect(enforce.run).toContain('--scheduled');
  expect(enforce.run).toContain('--delivered');
});

test('the report is built only for scheduled runs and after the scans finish', () => {
  const report = dependencySecurity.jobs.report;
  expect(report.needs).toBe('audit');
  expect(report.if).toBe(`\${{ !cancelled() && ${scheduled} }}`);
  expect(step(report, 'Format the Slack summary').run).toContain(
    'scripts/format-security-report.mjs',
  );
});
