import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

/*
 * The rules every Slack post in the workflows follows. .github/scripts holds the scripts that
 * word and post the messages, with their own tests; this file checks how the workflows run them.
 */

type Values = Readonly<Record<string, unknown>>;

interface WorkflowStep {
  readonly id?: string;
  readonly name?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly env?: Values;
  readonly with?: Values;
  readonly 'continue-on-error'?: unknown;
}

interface WorkflowJob {
  readonly name?: string;
  readonly if?: string;
  readonly needs?: unknown;
  readonly env?: Values;
  readonly permissions?: Values;
  readonly outputs?: Values;
  readonly steps?: readonly WorkflowStep[];
  readonly 'continue-on-error'?: unknown;
}

interface LocatedStep {
  readonly where: string;
  readonly job: WorkflowJob;
  readonly step: WorkflowStep;
}

const root = resolve(import.meta.dirname, '../../..');
const workflowDir = join(root, '.github/workflows');
const workflowFiles = readdirSync(workflowDir).filter((file) => /\.ya?ml$/u.test(file));

function jobsOf(file: string): Readonly<Record<string, WorkflowJob>> {
  const { jobs } = parse(readFileSync(join(workflowDir, file), 'utf8')) as {
    readonly jobs?: Readonly<Record<string, WorkflowJob>>;
  };
  return jobs ?? {};
}

function jobOf(file: string, id: string): WorkflowJob {
  const job = jobsOf(file)[id];
  if (!job) throw new Error(`Cannot find job ${id} in ${file}`);
  return job;
}

function stepOf(job: WorkflowJob, name: string): WorkflowStep {
  const step = job.steps?.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Cannot find workflow step: ${name}`);
  return step;
}

/** The GitHub expression as a workflow holds it, for example `needs.build.result`. */
function expression(code: string): string {
  return `\${{ ${code} }}`;
}

const steps: readonly LocatedStep[] = workflowFiles.flatMap((file) =>
  Object.entries(jobsOf(file)).flatMap(([id, job]) =>
    (job.steps ?? []).map((step) => ({
      where: `${file}:${id}/${step.name ?? step.uses ?? ''}`,
      job,
      step,
    })),
  ),
);

const slackScript = /\bnode \.github\/scripts\/[\w-]+-slack\.ts\b/u;
const runFailed = 'Post that the run failed';

// Each workflow whose `notify` job posts through a Slack script, with its channel's secret.
const notifyWorkflows = [
  ['security.yaml', 'PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL'],
  ['node_sdk_publish.yaml', 'PERMITIO_RND_SLACK_WEBHOOK_URL'],
  ['reference-pages.yaml', 'PERMITIO_RND_SLACK_WEBHOOK_URL'],
  ['scratch-env-sweep.yaml', 'PERMITIO_RND_SLACK_WEBHOOK_URL'],
  ['outside-prs.yml', 'PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL'],
] as const;

// A scheduled sweep that found nothing is the one run that has nothing to say.
const sweepHasNews =
  "always() && (github.event_name == 'workflow_dispatch' || (github.event_name == 'schedule' && " +
  "(needs.sweep.result != 'success' || needs.sweep.outputs.found != '0')))";

// When a notify job runs, where that is not simply `always()`.
const notifyConditions: Readonly<Record<string, string>> = {
  'scratch-env-sweep.yaml': sweepHasNews,
  // A bot's pull request, such as Dependabot's, is not news.
  'outside-prs.yml': "always() && github.event.pull_request.user.type != 'Bot'",
};

/*
 * The posts that go through no script: one fixed sentence with trusted context only, so plain
 * curl. Anything with an untrusted value, or with more than one case, needs a script.
 */
const simpleNotices = [
  {
    file: 'ci.yaml',
    needs: 'CI',
    step: 'Post the failed CI run to Slack',
    what: 'CI',
  },
  {
    file: 'api-contract-drift.yaml',
    needs: 'published-contracts',
    step: 'Post the failed contract check to Slack',
    what: 'The published API contract check',
  },
] as const;

// The same kind of post, for three jobs: scripts/backend-e2e.test.mjs checks when it runs.
const backendAlert = 'Post the failed run to Slack';

test('only the Slack scripts, their fallback and the simple notices read a webhook', () => {
  const readers = steps
    .filter(({ step }) => JSON.stringify(step).includes('SLACK_WEBHOOK_URL'))
    .map(({ where }) => where);
  expect(readers.toSorted()).toStrictEqual(
    [
      'security.yaml:trufflehog/Post where the verified secrets are to Slack',
      'security.yaml:notify/Post the results to Slack',
      'node_sdk_publish.yaml:notify/Post the release to Slack',
      'reference-pages.yaml:notify/Post the publication to Slack',
      'scratch-env-sweep.yaml:notify/Post the sweep to Slack',
      'outside-prs.yml:notify/Post the pull request to Slack',
      ...notifyWorkflows.map(([file]) => `${file}:notify/${runFailed}`),
      ...simpleNotices.map(({ file, step }) => `${file}:alert/${step}`),
      `backend-e2e.yaml:alert/${backendAlert}`,
    ].toSorted(),
  );
  // Nor does a job or a whole workflow hold one, where every step could read it.
  for (const file of workflowFiles) {
    const text = readFileSync(join(workflowDir, file), 'utf8');
    const { env } = parse(text) as { readonly env?: Values };
    expect(JSON.stringify(env ?? {}), file).not.toContain('SLACK_WEBHOOK_URL');
    for (const [id, job] of Object.entries(jobsOf(file))) {
      expect(JSON.stringify(job.env ?? {}), `${file}:${id}`).not.toContain('SLACK_WEBHOOK_URL');
    }
  }
});

test('every Slack script fails its job when Slack refuses the post', () => {
  const scripts = steps.filter(({ step }) => slackScript.test(step.run ?? ''));
  expect(scripts.map(({ where }) => where)).toHaveLength(6);
  for (const { where, job, step } of scripts) {
    expect(step, where).not.toHaveProperty('continue-on-error');
    expect(job, where).not.toHaveProperty('continue-on-error');
  }
  for (const { where, step } of steps) {
    expect(step.uses ?? '', where).not.toMatch(/^slackapi\/slack-github-action@/u);
  }
});

test('the workflows with a Slack notify job are the ones this file checks', () => {
  const found = workflowFiles.filter((file) =>
    jobsOf(file)['notify']?.steps?.some((step) => slackScript.test(step.run ?? '')),
  );
  expect(found.toSorted()).toStrictEqual(notifyWorkflows.map(([file]) => file).toSorted());
});

test.each(notifyWorkflows)(
  'the notify job of %s runs after anything and says when it did not post',
  (file, secret) => {
    const job = jobOf(file, 'notify');
    expect(job.if).toBe(expression(notifyConditions[file] ?? 'always()'));
    expect(job).not.toHaveProperty('continue-on-error');

    const posts = (job.steps ?? []).filter((step) => step.id === 'post');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.run).toMatch(slackScript);
    expect(posts[0]?.env?.[secret]).toBe(expression(`secrets.${secret}`));

    /*
     * Last, whenever the script's post did not succeed: it failed, was cancelled, or was skipped
     * because a step before it failed. The same bash everywhere, and nothing from the checkout.
     */
    const last = job.steps?.at(-1);
    expect(last?.name).toBe(runFailed);
    expect(last?.if).toBe(expression("always() && steps.post.outcome != 'success'"));
    expect(last?.shell).toBe('bash');
    expect(last).not.toHaveProperty('continue-on-error');
    expect(last).not.toHaveProperty('uses');
    expect(last?.run).not.toContain('.github/');
    expect(last?.run).toBe(stepOf(jobOf('security.yaml', 'notify'), runFailed).run);
    expect(last?.env?.['SECRET_NAME']).toBe(secret);
    expect(last?.env?.['WEBHOOK']).toBe(expression(`secrets.${secret}`));
  },
);

test.each(notifyWorkflows)(
  'the notify job of %s checks out without credentials and runs Node 24.24.0',
  (file) => {
    const job = jobOf(file, 'notify');
    const order = (job.steps ?? []).map((step) => step.uses?.replace(/@.*/u, '') ?? step.id);
    expect(order.slice(0, 2)).toStrictEqual(['actions/checkout', 'actions/setup-node']);
    expect(stepOf(job, 'Checkout code').with).toStrictEqual({ 'persist-credentials': false });
    expect(stepOf(job, 'Set up Node.js').with).toStrictEqual({
      'node-version': '24.24.0',
      'package-manager-cache': false,
    });
  },
);

/** Whether a step runs after a cancel and after a step before it failed, its own gate aside. */
function runsWhateverCameBefore(step: WorkflowStep): boolean {
  return /^\$\{\{ always\(\)(?: && .+)? \}\}$/u.test(step.if ?? '');
}

test.each(notifyWorkflows)(
  'every step of the notify job of %s runs whatever came before',
  (file) => {
    /*
     * A step with no `if:` runs only on success, and the post and the fallback must run even when
     * the checkout or Node.js failed.
     */
    for (const step of jobOf(file, 'notify').steps ?? []) {
      expect(runsWhateverCameBefore(step), `${file}: ${step.name}: ${step.if}`).toBe(true);
    }
  },
);

test.each([
  [expression('always()'), true],
  [expression("always() && steps.download.outcome == 'success'"), true],
  [undefined, false],
  ['always()', false],
  [expression('!cancelled()'), false],
  [expression('failure() && always()'), false],
  [expression('always() || failure()'), false],
  [expression("steps.always.outcome == 'success'"), false],
])('a step with if: %s runs whatever came before: %s', (condition, expected) => {
  expect(runsWhateverCameBefore(condition === undefined ? {} : { if: condition })).toBe(expected);
});

test('the weekly message gets the result of every scan, and how each input was read', () => {
  const job = jobOf('security.yaml', 'notify');
  expect(job.needs).toStrictEqual(['dependency-security', 'gitleaks', 'trufflehog']);
  expect(job.permissions).toStrictEqual({ contents: 'read', 'pull-requests': 'read' });

  const post = stepOf(job, 'Post the results to Slack');
  expect(post.run).toBe('node .github/scripts/security-slack.ts');
  expect(post.env).toStrictEqual({
    SLACK_NOTICE: 'weekly',
    AUDIT_DIR: `${expression('runner.temp')}/audit`,
    AUDIT_DOWNLOAD: expression('steps.download.outcome'),
    AUDIT_RESULT: expression('needs.dependency-security.result'),
    GITLEAKS_RESULT: expression('needs.gitleaks.result'),
    GITLEAKS_FINDINGS: expression('needs.gitleaks.outputs.findings'),
    TRUFFLEHOG_RESULT: expression('needs.trufflehog.result'),
    TRUFFLEHOG_VERIFIED: expression('needs.trufflehog.outputs.verified'),
    TRUFFLEHOG_UNCHECKED: expression('needs.trufflehog.outputs.unchecked'),
    TRUFFLEHOG_LOCATIONS_POST: expression('needs.trufflehog.outputs.locations_post'),
    DEPENDABOT_OPEN: expression('steps.queue.outputs.open'),
    DEPENDABOT_OLDEST_DAYS: expression('steps.queue.outputs.oldest_days'),
    PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: expression(
      'secrets.PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL',
    ),
  });

  const download = stepOf(job, 'Download the dependency scan reports');
  expect(download.id).toBe('download');
  expect(download['continue-on-error']).toBe(true);
  expect(download.with).toStrictEqual({
    pattern: 'dependency-security-*',
    path: `${expression('runner.temp')}/audit`,
  });
  const queue = stepOf(job, 'Count the Dependabot queue');
  expect(queue.id).toBe('queue');
  expect(queue['continue-on-error']).toBe(true);
  expect(queue.env).toStrictEqual({ GH_TOKEN: expression('github.token') });
});

test('the release message gets both job results, the release and the npm tag', () => {
  const jobs = jobsOf('node_sdk_publish.yaml');
  const job = jobOf('node_sdk_publish.yaml', 'notify');
  expect(job.needs).toStrictEqual(['candidate', 'publish_node_sdk']);
  expect(job.permissions).toStrictEqual({ contents: 'read' });
  // The names the message gives the jobs (RELEASE_JOBS in release-slack.ts).
  expect(jobs['candidate']?.name).toBe('Release candidate');
  expect(jobs['publish_node_sdk']?.name).toBe('Publish to npm');

  const post = stepOf(job, 'Post the release to Slack');
  expect(post.run).toBe('node .github/scripts/release-slack.ts');
  expect(post.env).toStrictEqual({
    CANDIDATE_RESULT: expression('needs.candidate.result'),
    PUBLISH_RESULT: expression('needs.publish_node_sdk.result'),
    RELEASE_TAG: expression('github.event.release.tag_name'),
    RELEASE_NAME: expression('github.event.release.name'),
    RELEASE_URL: expression('github.event.release.html_url'),
    RELEASE_VERSION: expression('needs.candidate.outputs.version'),
    DIST_TAG: expression('needs.publish_node_sdk.outputs.dist-tag'),
    PERMITIO_RND_SLACK_WEBHOOK_URL: expression('secrets.PERMITIO_RND_SLACK_WEBHOOK_URL'),
  });
});

test('the reference message gets the result of every job', () => {
  const jobs = jobsOf('reference-pages.yaml');
  const job = jobOf('reference-pages.yaml', 'notify');
  expect(job.needs).toStrictEqual(['guard', 'build', 'deploy']);
  expect(job.permissions).toStrictEqual({ contents: 'read' });
  // The names the message gives the jobs (REFERENCE_JOBS in reference-pages-slack.ts).
  expect(['guard', 'build', 'deploy'].map((id) => jobs[id]?.name)).toStrictEqual([
    'Validate approved reference source',
    'Build the approved reference artifact',
    'Deploy the approved reference',
  ]);

  const post = stepOf(job, 'Post the publication to Slack');
  expect(post.run).toBe('node .github/scripts/reference-pages-slack.ts');
  expect(post.env).toStrictEqual({
    GUARD_RESULT: expression('needs.guard.result'),
    BUILD_RESULT: expression('needs.build.result'),
    DEPLOY_RESULT: expression('needs.deploy.result'),
    PERMITIO_RND_SLACK_WEBHOOK_URL: expression('secrets.PERMITIO_RND_SLACK_WEBHOOK_URL'),
  });
});

test('the sweep message gets the sweep job result, its outputs and the age limit', () => {
  const outputs = ['exit', 'found', 'deleted', 'failed', 'mode'];
  expect(jobOf('scratch-env-sweep.yaml', 'sweep').outputs).toStrictEqual(
    Object.fromEntries(outputs.map((name) => [name, expression(`steps.sweep.outputs.${name}`)])),
  );
  const job = jobOf('scratch-env-sweep.yaml', 'notify');
  expect(job.needs).toStrictEqual(['sweep']);
  expect(job.permissions).toStrictEqual({ contents: 'read' });

  const post = stepOf(job, 'Post the sweep to Slack');
  expect(post.run).toBe('node .github/scripts/scratch-env-sweep-slack.ts');
  expect(post.env).toStrictEqual({
    SWEEP_RESULT: expression('needs.sweep.result'),
    SWEEP_EXIT: expression('needs.sweep.outputs.exit'),
    FOUND: expression('needs.sweep.outputs.found'),
    DELETED: expression('needs.sweep.outputs.deleted'),
    FAILED: expression('needs.sweep.outputs.failed'),
    MODE: expression('needs.sweep.outputs.mode'),
    PERMITIO_RND_SLACK_WEBHOOK_URL: expression('secrets.PERMITIO_RND_SLACK_WEBHOOK_URL'),
  });
  // The script reads MAX_AGE_HOURS from the workflow's env, as the sweep step does.
  const text = readFileSync(join(workflowDir, 'scratch-env-sweep.yaml'), 'utf8');
  expect((parse(text) as { readonly env?: Values }).env).toStrictEqual({ MAX_AGE_HOURS: '6' });
});

test('the outside pull request message gets the event and the access of its author', () => {
  const job = jobOf('outside-prs.yml', 'notify');
  expect(job.needs).toBeUndefined();
  expect(job.permissions).toStrictEqual({ contents: 'read' });

  // The script decides without the access when GitHub does not give it.
  const access = stepOf(job, "Read the author's access to the repository");
  expect(access.id).toBe('access');
  expect(access['continue-on-error']).toBe(true);
  expect(access.env).toStrictEqual({
    GH_TOKEN: expression('github.token'),
    PR_AUTHOR: expression('github.event.pull_request.user.login'),
  });

  const post = stepOf(job, 'Post the pull request to Slack');
  expect(post.run).toBe('node .github/scripts/outside-prs-slack.ts');
  expect(post.env).toStrictEqual({
    PR_NUMBER: expression('github.event.pull_request.number'),
    PR_TITLE: expression('github.event.pull_request.title'),
    PR_AUTHOR: expression('github.event.pull_request.user.login'),
    PR_AUTHOR_ASSOCIATION: expression('github.event.pull_request.author_association'),
    PR_AUTHOR_PERMISSION: expression('steps.access.outputs.permission'),
    PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: expression(
      'secrets.PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL',
    ),
  });
});

test('CI type-checks and tests the Slack scripts with the pnpm their package.json pins', () => {
  const job = jobOf('ci.yaml', 'slack-scripts-test');
  expect(jobOf('ci.yaml', 'CI').needs).toContain('slack-scripts-test');
  expect((job.steps ?? []).map((step) => step.run).filter(Boolean)).toStrictEqual([
    'corepack enable pnpm\npnpm install --frozen-lockfile\n',
    'pnpm exec tsc -p .',
    'node --test ./*.test.ts',
  ]);
});

const slackHook = 'https://hooks.slack.com/services/T000/B000/planted';
const upstream = 'permitio/permit-node';

interface CurlCall {
  readonly args: readonly string[];
  readonly payload: {
    readonly text: string;
    readonly blocks?: readonly { readonly text?: unknown }[];
  };
}

interface PostRun {
  readonly result: SpawnSyncReturns<string>;
  readonly calls: readonly CurlCall[];
}

/*
 * Records its arguments and the payload that --data-binary names, prints FAKE_STDERR and exits
 * FAKE_EXIT, in place of the network.
 */
const fakeCurl = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const data = args[args.indexOf('--data-binary') + 1];
const payload = JSON.parse(readFileSync(data === '@-' ? 0 : data.slice(1), 'utf8'));
appendFileSync(process.env.CURL_LOG, JSON.stringify({ args, payload }) + '\\n');
process.stderr.write(process.env.FAKE_STDERR ?? '');
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
`;

/** Runs a step's bash, as the runner does, with a stand-in curl first on PATH. */
function runPost(step: WorkflowStep, env: Readonly<Record<string, string>>): PostRun {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-slack-post-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), fakeCurl, { mode: 0o755 });
  const log = join(cwd, 'curl.jsonl');
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run ?? ''],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: bin + delimiter + (process.env['PATH'] ?? ''),
        CURL_LOG: log,
        RUNNER_TEMP: cwd,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: upstream,
        GITHUB_RUN_ID: '42',
        GITHUB_EVENT_NAME: 'schedule',
        WEBHOOK: slackHook,
        ...env,
      },
    },
  );
  const lines = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [];
  return { result, calls: lines.map((line) => JSON.parse(line) as CurlCall) };
}

// The bash is the same in every notify job, which a test above checks, so one copy is run.
const fallback = stepOf(jobOf('security.yaml', 'notify'), runFailed);
const runFallback = (env: Readonly<Record<string, string>> = {}): PostRun =>
  runPost(fallback, { SECRET_NAME: 'A_SECRET', TITLE: ':x: It failed', DETAIL: 'Why.', ...env });

test('the fallback posts the title, the detail and the run link', () => {
  const { result, calls } = runFallback();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toBe('Posted that the run failed to Slack.\n');
  expect(calls).toHaveLength(1);
  const [{ args, payload }] = calls as [CurlCall];
  expect(args.at(-1)).toBe(slackHook);
  expect(args).toEqual(expect.arrayContaining(['--fail', '--max-time', '--retry']));
  expect(args[args.indexOf('--proto') + 1]).toBe('=https');
  expect(payload).toStrictEqual({
    text: ':x: It failed',
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: ':x: It failed', emoji: true } },
      { type: 'section', text: { type: 'mrkdwn', text: 'Why.' } },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `<https://github.com/${upstream}/actions/runs/42|View the run>`,
          },
        ],
      },
    ],
    unfurl_links: false,
    unfurl_media: false,
  });
});

test.each([
  ['success', 'passed'],
  ['failure', 'failed'],
  ['cancelled', 'was cancelled'],
  ['skipped', 'did not run'],
  ['', 'has no result'],
])('the fallback says a job that ended %s %s', (outcome, words) => {
  const { calls } = runFallback({ RESULT_OF: 'The job', RESULT: outcome });
  expect(calls[0]?.payload.blocks?.[1]?.text).toStrictEqual({
    type: 'mrkdwn',
    text: `Why. The job ${words}.`,
  });
});

/*
 * Untrusted text in DETAIL, a tag or a branch, and what the message shows: one line that cannot
 * ping, link or format itself, as escapeMrkdwn in slack.ts makes it.
 */
test.each([
  ['<!here> & <https://evil.example|x>', '&lt;!here&gt; &amp; &lt;https://evil.example|x&gt;'],
  ['@channel @Here @everyone', '@​channel @​Here @​everyone'],
  ['*bold* _it_ ~gone~ `code`', '∗bold∗ ＿it＿ ～gone～ ’code’'],
  ['v1\n\n*  line two\tend', 'v1 ∗  line two end'],
  ['a‮b​c\u0007d', 'abcd'],
])('the fallback keeps %j inert', (detail, inert) => {
  const { result, calls } = runFallback({ DETAIL: detail });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(calls[0]?.payload.blocks?.[1]?.text).toStrictEqual({ type: 'mrkdwn', text: inert });
});

test('the fallback trims the webhook', () => {
  const { calls } = runFallback({ WEBHOOK: `  ${slackHook}\n` });
  expect(calls.map(({ args }) => args.at(-1))).toStrictEqual([slackHook]);
});

test.each(['schedule', 'workflow_dispatch', 'release'])(
  'the fallback fails without a webhook on a %s run of the upstream repository',
  (event) => {
    const { result, calls } = runFallback({ WEBHOOK: ' ', GITHUB_EVENT_NAME: event });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^::error title=Slack not configured::A_SECRET is not set/u);
    expect(calls).toStrictEqual([]);
  },
);

test.each([
  ['someone/permit-node', 'schedule'],
  [upstream, 'pull_request'],
  [upstream, 'pull_request_target'],
])('the fallback logs a notice without a webhook on %s (%s)', (repository, event) => {
  const { result, calls } = runFallback({
    WEBHOOK: '',
    GITHUB_REPOSITORY: repository,
    GITHUB_EVENT_NAME: event,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^::notice title=Slack not configured::/u);
  expect(calls).toStrictEqual([]);
});

test.each([
  'https://evil.example/services/T000/B000/planted',
  'http://hooks.slack.com/services/T000/B000/planted',
  'https://hooks.slack.com:8443/services/T000/B000/planted',
  'https://user:pass@hooks.slack.com/services/T000/B000/planted',
  'https://hooks.slack.com.evil.example/services/T000/B000/planted',
  'https://hooks.slack.com/api/T000',
  'https://hooks.slack.com/services/T000/B000/x evil.example',
])('the fallback refuses %s without printing it', (webhook) => {
  const { result, calls } = runFallback({ WEBHOOK: webhook });
  expect(result.status).toBe(1);
  expect(result.stdout).toMatch(/^::error title=Slack post failed::/u);
  expect(result.stdout + result.stderr).not.toContain(webhook);
  expect(calls).toStrictEqual([]);
});

test('the fallback fails without printing the webhook when Slack refuses the post', () => {
  const { result } = runFallback({ FAKE_EXIT: '22', FAKE_STDERR: 'curl: (22) error: 404\n' });
  expect(result.status).toBe(1);
  expect(result.stdout).toMatch(/^::error title=Slack post failed::.*A_SECRET/u);
  expect(result.stdout + result.stderr).not.toContain('planted');
});

const noticeStep = ({ file, step }: (typeof simpleNotices)[number]): WorkflowStep =>
  stepOf(jobOf(file, 'alert'), step);

test.each(simpleNotices)('$file alerts in a job of its own when $needs did not pass', (notice) => {
  const { file, needs } = notice;
  const job = jobOf(file, 'alert');
  expect([job.needs].flat()).toStrictEqual([needs]);
  expect(job.if).toBe(
    expression(`always() && needs.${needs}.result != 'success' && github.ref == 'refs/heads/main'`),
  );
  expect(job.permissions).toStrictEqual({});
  expect(job.steps).toHaveLength(1);
  // Only the job's result reaches the step, and no expression reaches its bash.
  const step = noticeStep(notice);
  expect(step.env).toStrictEqual({
    WEBHOOK: expression('secrets.PERMITIO_RND_SLACK_WEBHOOK_URL'),
    RESULT: expression(`needs.${needs}.result`),
  });
  expect(step.run).not.toContain('${{');
  expect(step).not.toHaveProperty('continue-on-error');
  // No job waits for the notice, so it cannot change the workflow's result for a gate.
  for (const [id, other] of Object.entries(jobsOf(file))) {
    expect([other.needs].flat(), `${file}:${id}`).not.toContain('alert');
  }
});

test.each(
  simpleNotices.flatMap((notice) =>
    (
      [
        ['failure', 'failed'],
        ['cancelled', 'was cancelled'],
        ['skipped', 'did not run'],
      ] as const
    ).map(([outcome, words]) => ({ notice, file: notice.file, outcome, words })),
  ),
)('$file posts that $outcome means it $words', ({ notice, outcome, words }) => {
  const { result, calls } = runPost(noticeStep(notice), { RESULT: outcome });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(calls.map(({ payload }) => payload)).toStrictEqual([
    {
      text:
        `:rotating_light: ${upstream}: ${notice.what} ${words} on main. ` +
        `<https://github.com/${upstream}/actions/runs/42|The run>`,
    },
  ]);
  expect(calls[0]?.args.at(-1)).toBe(slackHook);
});

test.each(simpleNotices)('$file logs a notice and posts nothing without a webhook', (notice) => {
  const { result, calls } = runPost(noticeStep(notice), { WEBHOOK: '', RESULT: 'failure' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^::notice title=Slack not configured::/u);
  expect(calls).toStrictEqual([]);
});

test.each(simpleNotices)('$file fails its alert job when Slack refuses the post', (notice) => {
  const { result } = runPost(noticeStep(notice), { RESULT: 'failure', FAKE_EXIT: '22' });
  expect(result.status).toBe(22);
  expect(result.stdout + result.stderr).not.toContain('planted');
});

const runBackendAlert = (env: Readonly<Record<string, string>>): PostRun =>
  runPost(stepOf(jobOf('backend-e2e.yaml', 'alert'), backendAlert), {
    SOURCE: 'a release tag',
    PDP: 'pinned',
    CLOUD_RESULT: 'success',
    ...env,
  });

test('the backend tests alert in a job of their own, with no untrusted value', () => {
  const job = jobOf('backend-e2e.yaml', 'alert');
  expect(job.permissions).toStrictEqual({});
  expect(job.steps).toHaveLength(1);
  const step = stepOf(job, backendAlert);
  // A tag's name is untrusted, so the message says only that it is one.
  expect(JSON.stringify(step)).not.toMatch(/github\.(?:event\.|ref\b|ref_name|head_ref)/u);
  expect(step.run).not.toContain('${{');
  expect(step).not.toHaveProperty('continue-on-error');
  for (const [id, other] of Object.entries(jobsOf('backend-e2e.yaml'))) {
    expect([other.needs].flat(), id).not.toContain('alert');
  }
});

test.each([
  ['failure', 'success', 'failed with the pinned PDP and passed with the cloud PDP'],
  ['success', 'failure', 'passed with the pinned PDP and failed with the cloud PDP'],
  [
    'cancelled',
    'skipped',
    'were cancelled with the pinned PDP and were cancelled with the cloud PDP',
  ],
  [
    'success',
    'success',
    'passed with the pinned PDP and passed with the cloud PDP, ' +
      'but a scratch environment may still exist',
  ],
])('the backend tests post that %s and %s mean they %s', (outcome, cloud, words) => {
  const { result, calls } = runBackendAlert({ RESULT: outcome, CLOUD_RESULT: cloud });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(calls.map(({ payload }) => payload)).toStrictEqual([
    {
      text:
        `:rotating_light: ${upstream}: The backend tests on a release tag ${words}. ` +
        `<https://github.com/${upstream}/actions/runs/42|The run>`,
    },
  ]);
  expect(calls[0]?.args.at(-1)).toBe(slackHook);
});

test('the backend tests log a notice and post nothing without a webhook', () => {
  const { result, calls } = runBackendAlert({ WEBHOOK: '', RESULT: 'failure' });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toMatch(/^::notice title=Slack not configured::/u);
  expect(calls).toStrictEqual([]);
});

test('the backend tests fail their alert job when Slack refuses the post', () => {
  const { result } = runBackendAlert({ RESULT: 'failure', FAKE_EXIT: '22' });
  expect(result.status).toBe(22);
  expect(result.stdout + result.stderr).not.toContain('planted');
});
