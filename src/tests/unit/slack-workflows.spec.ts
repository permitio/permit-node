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
 * The rules every Slack post in the workflows follows. The permitio/actions/slack-notify action
 * words and posts the messages, and has its own tests; this file checks what the workflows give it.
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
}

interface WorkflowJob {
  readonly name?: string;
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly uses?: string;
  readonly env?: Values;
  readonly permissions?: Values;
  readonly outputs?: Values;
  readonly steps?: readonly WorkflowStep[];
}

interface Workflow {
  readonly on?: { readonly workflow_call?: { readonly outputs?: Values } };
  readonly env?: Values;
  readonly jobs?: Readonly<Record<string, WorkflowJob>>;
}

const root = resolve(import.meta.dirname, '../../..');
const workflowDir = join(root, '.github/workflows');
const workflowFiles = readdirSync(workflowDir).filter((file) => /\.ya?ml$/u.test(file));

function workflowOf(file: string): Workflow {
  return parse(readFileSync(join(workflowDir, file), 'utf8')) as Workflow;
}

function jobOf(file: string, id: string): WorkflowJob {
  const job = workflowOf(file).jobs?.[id];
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

/** The code of each GitHub expression in a value, in its order. */
function codeIn(value: unknown): readonly string[] {
  return Array.from(String(value).matchAll(/\$\{\{ (.+?) \}\}/gu), ([, code = '']) => code);
}

const steps = workflowFiles.flatMap((file) =>
  Object.entries(workflowOf(file).jobs ?? {}).flatMap(([id, job]) =>
    (job.steps ?? []).map((step) => ({ file, id, job, step })),
  ),
);
const whereIs = ({ file, id, step }: (typeof steps)[number]): string =>
  `${file}:${id}/${step.name ?? step.uses ?? ''}`;

const securityWebhook = 'PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL';
const teamWebhook = 'PERMITIO_RND_SLACK_WEBHOOK_URL';
// A scheduled run does not always say that it is in a fork, where the secret is not set.
const failsUpstream = expression(
  "github.repository == 'permitio/permit-node' && 'error' || 'warn'",
);

/** Every step that posts a message through the action, with the secret of its channel. */
const posts = [
  {
    file: 'security.yaml',
    id: 'trufflehog',
    name: 'Post where the verified secrets are to Slack',
    message: 'verified-secrets',
    webhook: securityWebhook,
    withoutWebhook: failsUpstream,
  },
  {
    file: 'security.yaml',
    id: 'notify',
    name: 'Post the results to Slack',
    message: 'security-scan',
    webhook: securityWebhook,
    withoutWebhook: failsUpstream,
  },
  {
    file: 'node_sdk_publish.yaml',
    id: 'notify',
    name: 'Post the release to Slack',
    message: 'release',
    webhook: teamWebhook,
    withoutWebhook: undefined,
  },
  {
    file: 'reference-pages.yaml',
    id: 'notify',
    name: 'Post the publication to Slack',
    message: 'checks',
    webhook: teamWebhook,
    withoutWebhook: undefined,
  },
  {
    file: 'scratch-env-sweep.yaml',
    id: 'notify',
    name: 'Post the sweep to Slack',
    message: 'sweep',
    webhook: teamWebhook,
    withoutWebhook: failsUpstream,
  },
  {
    file: 'ci.yaml',
    id: 'alert',
    name: 'Post the failed CI run to Slack',
    message: 'checks',
    webhook: teamWebhook,
    withoutWebhook: 'warn',
  },
  {
    file: 'api-contract-drift.yaml',
    id: 'alert',
    name: 'Post the failed contract check to Slack',
    message: 'checks',
    webhook: teamWebhook,
    withoutWebhook: 'warn',
  },
  {
    file: 'backend-e2e.yaml',
    id: 'alert',
    name: 'Post the failed run to Slack',
    message: 'checks',
    webhook: teamWebhook,
    withoutWebhook: 'warn',
  },
] as const;

const notifyPosts = posts.filter(({ id }) => id === 'notify');
const alertPosts = posts.filter(({ id }) => id === 'alert');
const notPosted = 'Post that the message was not posted';
/*
 * Each job that posts says so itself when the action did not start. The TruffleHog job is the one
 * exception: the weekly message, which has that step, gives how its post ended.
 */
const postsWithFallback = posts.filter(({ id }) => id !== 'trufflehog');

const postStep = ({ file, id, name }: (typeof posts)[number]): WorkflowStep =>
  stepOf(jobOf(file, id), name);

interface Part {
  readonly title?: string;
  readonly job?: string;
}

interface MessageConfig {
  readonly title?: string;
  readonly parts?: readonly (Part & Values)[];
  readonly jobs?: readonly Part[];
}

function configOf(post: (typeof posts)[number]): MessageConfig {
  return JSON.parse(String(postStep(post).with?.['config'])) as MessageConfig;
}

/** The names of a job's outputs, those of the workflow that it calls included. */
function outputsOf(job: WorkflowJob): readonly string[] {
  if (job.uses === undefined) return Object.keys(job.outputs ?? {});
  const called = workflowOf(job.uses.replace('./.github/workflows/', ''));
  return Object.keys(called.on?.workflow_call?.outputs ?? {});
}

test('only the posts and their fallback read a webhook', () => {
  const readers = steps
    .filter(({ step }) => JSON.stringify(step).includes('SLACK_WEBHOOK_URL'))
    .map((located) => whereIs(located));
  expect(readers.toSorted()).toStrictEqual(
    [
      ...posts.map(({ file, id, name }) => `${file}:${id}/${name}`),
      ...postsWithFallback.map(({ file, id }) => `${file}:${id}/${notPosted}`),
    ].toSorted(),
  );
  // Nor does a job or a whole workflow hold one, where every step could read it.
  for (const file of workflowFiles) {
    const { env, jobs } = workflowOf(file);
    expect(JSON.stringify(env ?? {}), file).not.toContain('SLACK_WEBHOOK_URL');
    for (const [id, job] of Object.entries(jobs ?? {})) {
      expect(JSON.stringify(job.env ?? {}), `${file}:${id}`).not.toContain('SLACK_WEBHOOK_URL');
    }
  }
});

test('every message goes through the one Slack action', () => {
  const users = steps.filter(({ step }) => /slack/iu.test(step.uses ?? ''));
  expect(users.map((located) => whereIs(located)).toSorted()).toStrictEqual(
    posts.map(({ file, id, name }) => `${file}:${id}/${name}`).toSorted(),
  );
  for (const { step } of users) {
    expect(step.uses).toMatch(/^permitio\/actions\/slack-notify@[\da-f]{40}$/u);
  }
});

test.each(posts)(
  '$file gives $name its channel, and fails its job when Slack refuses it',
  (post) => {
    const step = postStep(post);
    expect(step.with?.['message']).toBe(post.message);
    expect(step.with?.['webhook-url']).toBe(expression(`secrets.${post.webhook}`));
    expect(step.with?.['if-no-webhook']).toBe(post.withoutWebhook);
    expect(step.with).not.toHaveProperty('dry-run');
    expect(step).not.toHaveProperty('continue-on-error');
    expect(jobOf(post.file, post.id)).not.toHaveProperty('continue-on-error');
  },
);

/*
 * The action refuses a configuration with a placeholder that has no value only when the workflow
 * runs, so a renamed output, step or variable has to show here.
 */
test.each(posts)('$file: every placeholder of $name has a source', (post) => {
  const { file, id } = post;
  const { env, jobs } = workflowOf(file);
  const job = jobOf(file, id);
  const step = postStep(post);
  const needs = [job.needs ?? []].flat();
  expect(step.with?.['needs']).toBe(needs.length > 0 ? expression('toJSON(needs)') : undefined);

  const variables = ['RUNNER_TEMP', ...Object.keys({ ...env, ...job.env, ...step.env })];
  const known = new Set([
    ...variables.map((name) => `env.${name}`),
    ...needs.flatMap((need) =>
      outputsOf(jobs?.[need] ?? {}).map((name) => `needs.${need}.outputs.${name}`),
    ),
    'release.version',
    'run.repository-url',
  ]);
  const placeholders = Array.from(
    String(step.with?.['config']).matchAll(/\{([a-z][\w-]*(?:\.[\w-]+)+)\}/gu),
    ([, name = '']) => name,
  );
  const ofSteps = placeholders.filter((name) => name.startsWith('steps.'));
  const others = placeholders.filter((name) => !name.startsWith('steps.'));
  expect(others.filter((name) => !known.has(name))).toStrictEqual([]);
  const stepIds = (job.steps ?? []).flatMap((candidate) => candidate.id ?? []);
  for (const name of ofSteps) {
    expect(stepIds, name).toContain(name.split('.')[1]);
    expect(step.with?.['steps']).toBe(expression('toJSON(steps)'));
  }
});

// A scheduled sweep that found nothing is the one run that has nothing to say.
const sweepHasNews =
  "always() && (github.event_name == 'workflow_dispatch' || (github.event_name == 'schedule' && " +
  "(needs.sweep.result != 'success' || needs.sweep.outputs.found == '' || " +
  "needs.sweep.outputs.found != '0')))";

// When a notify job runs, where that is not simply `always()`.
const notifyConditions: Readonly<Record<string, string>> = {
  'scratch-env-sweep.yaml': sweepHasNews,
};

test.each(notifyPosts)('the notify job of $file runs after anything', ({ file }) => {
  expect(jobOf(file, 'notify').if).toBe(expression(notifyConditions[file] ?? 'always()'));
});

test.each(postsWithFallback)(
  'the $id job of $file ends with a post that does not need the action',
  (post) => {
    const job = jobOf(post.file, post.id);
    expect(postStep(post).id).toBe('post');

    /*
     * Last, when the action did not start: it sets `outcome` whenever it does, and posts itself
     * that it could not build a message. The same script everywhere, with nothing from a checkout.
     */
    const last = job.steps?.at(-1);
    expect(last?.name).toBe(notPosted);
    expect(last?.if).toBe(expression("always() && steps.post.outputs.outcome == ''"));
    expect(last?.shell).toBe('bash');
    expect(last).not.toHaveProperty('continue-on-error');
    expect(last).not.toHaveProperty('uses');
    expect(last?.run).toBe(stepOf(jobOf('security.yaml', 'notify'), notPosted).run);
    expect(last?.run).not.toContain('${{');
    expect(last?.env?.['WEBHOOK']).toBe(expression(`secrets.${post.webhook}`));
    /*
     * The text is not escaped, so a tag or a branch name has no place in it. A variable of the job
     * is one of two texts that the workflow holds.
     */
    const [repository, ...values] = codeIn(last?.env?.['TEXT']);
    expect(repository).toBe('github.repository');
    for (const value of values) {
      const variable = /^env\.(?<name>\w+)$/u.exec(value)?.groups?.['name'];
      if (variable === undefined) expect(value).toMatch(/^needs\.[\w-]+\.result$/u);
      else expect(job.env?.[variable]).toMatch(/^\$\{\{ .+ && '[\w ]+' \|\| '[\w ]+' \}\}$/u);
    }
  },
);

/** Whether a step runs after a cancel and after a step before it failed, its own gate aside. */
function runsWhateverCameBefore(step: WorkflowStep): boolean {
  return /^\$\{\{ always\(\)(?: && .+)? \}\}$/u.test(step.if ?? '');
}

test.each(notifyPosts)(
  'every step of the notify job of $file runs whatever came before',
  ({ file }) => {
    /*
     * A step with no `if:` runs only on success, and the post and the fallback must run even when
     * the checkout failed.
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

test('the weekly message reports every scan, and how each input was read', () => {
  const job = jobOf('security.yaml', 'notify');
  expect(job.needs).toStrictEqual(['dependency-security', 'gitleaks', 'trufflehog']);
  expect(job.permissions).toStrictEqual({ contents: 'read', 'pull-requests': 'read' });

  const weekly = posts.find(({ message }) => message === 'security-scan');
  if (!weekly) throw new Error('No step posts the weekly message.');
  const { parts = [] } = configOf(weekly);
  expect(parts.map(({ type, job: scan, step }) => ({ type, job: scan, step }))).toStrictEqual([
    { type: 'report', job: 'dependency-security', step: 'download' },
    { type: 'trufflehog', job: 'trufflehog', step: undefined },
    { type: 'gitleaks', job: 'gitleaks', step: undefined },
    { type: 'dependabot-queue', job: undefined, step: 'queue' },
  ]);
  // How the post of the locations ended, and the outputs of .github/scripts/dependabot-queue.sh.
  expect(parts[1]).toMatchObject({ locations: '{needs.trufflehog.outputs.locations_post}' });
  expect(parts[3]).toMatchObject({
    open: '{steps.queue.outputs.open}',
    'oldest-days': '{steps.queue.outputs.oldest_days}',
  });

  const download = stepOf(job, 'Download the dependency scan reports');
  expect(download.id).toBe('download');
  expect(download).toHaveProperty('continue-on-error', true);
  expect(download.with).toStrictEqual({
    pattern: 'dependency-security-*',
    path: `${expression('runner.temp')}/audit`,
  });
  const queue = stepOf(job, 'Count the Dependabot queue');
  expect(queue.id).toBe('queue');
  expect(queue).toHaveProperty('continue-on-error', true);
  expect(queue.env).toStrictEqual({ GH_TOKEN: expression('github.token') });
});

test.each([
  ['node_sdk_publish.yaml', ['candidate', 'publish_node_sdk']],
  ['reference-pages.yaml', ['guard', 'build', 'deploy']],
])('the message of %s names every job as the workflow does', (file, ids) => {
  const post = notifyPosts.find((candidate) => candidate.file === file);
  if (!post) throw new Error(`No step of ${file} posts a message.`);
  expect(jobOf(file, 'notify').needs).toStrictEqual(ids);
  const { jobs, parts } = configOf(post);
  expect((jobs ?? parts)?.map(({ job, title }) => [job, title])).toStrictEqual(
    ids.map((id) => [id, jobOf(file, id).name]),
  );
});

test.each(posts.filter(({ message }) => message !== 'security-scan' && message !== 'sweep'))(
  '$file: $name needs no permission beyond those of its job',
  ({ file, id }) => {
    expect(jobOf(file, id).permissions).toStrictEqual(
      id === 'trufflehog' ? { contents: 'read' } : {},
    );
  },
);

test('the sweep message gets the outputs of the sweep job and the age limit', () => {
  const outputs = ['exit', 'found', 'deleted', 'failed', 'mode'];
  expect(jobOf('scratch-env-sweep.yaml', 'sweep').outputs).toStrictEqual(
    Object.fromEntries(outputs.map((name) => [name, expression(`steps.sweep.outputs.${name}`)])),
  );
  const job = jobOf('scratch-env-sweep.yaml', 'notify');
  expect(job.needs).toStrictEqual(['sweep']);
  expect(job.permissions).toStrictEqual({});

  const sweep = posts.find(({ message }) => message === 'sweep');
  if (!sweep) throw new Error('No step posts the sweep.');
  expect(configOf(sweep)).toMatchObject({
    job: 'sweep',
    'exit-code': '{needs.sweep.outputs.exit}',
    found: '{needs.sweep.outputs.found}',
    deleted: '{needs.sweep.outputs.deleted}',
    failed: '{needs.sweep.outputs.failed}',
    mode: '{needs.sweep.outputs.mode}',
    'max-age-hours': '{env.MAX_AGE_HOURS}',
  });
  // The sweep step reads the age limit from the same place.
  expect(workflowOf('scratch-env-sweep.yaml').env).toStrictEqual({ MAX_AGE_HOURS: '6' });
});

test('the guide that the sweep message links is in the contributing guide', () => {
  const guide = readFileSync(join(root, '.github/CONTRIBUTING.md'), 'utf8');
  const config = String(
    stepOf(jobOf('scratch-env-sweep.yaml', 'notify'), 'Post the sweep to Slack').with?.['config'],
  );
  const anchor = /CONTRIBUTING\.md#(?<anchor>[\w-]+)/u.exec(config)?.groups?.['anchor'];
  const anchors = Array.from(guide.matchAll(/^#+ (.+)$/gmu), ([, heading = '']) =>
    heading
      .toLowerCase()
      .replaceAll(/[^\w -]/gu, '')
      .replaceAll(' ', '-'),
  );
  expect(anchors).toContain(anchor);
});

test.each(alertPosts)('$file alerts in a job of its own, which no job waits for', (post) => {
  const { file } = post;
  const job = jobOf(file, 'alert');
  expect(job.permissions).toStrictEqual({});
  expect(job.steps?.map(({ name }) => name)).toStrictEqual([post.name, notPosted]);
  // So the post cannot change the workflow's result for a gate.
  for (const [id, other] of Object.entries(workflowOf(file).jobs ?? {})) {
    expect([other.needs].flat(), `${file}:${id}`).not.toContain('alert');
  }
});

test.each([
  ['ci.yaml', 'CI'],
  ['api-contract-drift.yaml', 'published-contracts'],
])('%s alerts when %s did not pass on main', (file, need) => {
  const job = jobOf(file, 'alert');
  expect([job.needs].flat()).toStrictEqual([need]);
  expect(job.if).toBe(
    expression(`always() && needs.${need}.result != 'success' && github.ref == 'refs/heads/main'`),
  );
});

test('the alert of the backend tests covers every job and does not name a tag', () => {
  const alert = alertPosts.find(({ file }) => file === 'backend-e2e.yaml');
  if (!alert) throw new Error('No step posts the failed backend tests.');
  const { parts = [] } = configOf(alert);
  expect(parts.map(({ job }) => job)).toStrictEqual(jobOf(alert.file, 'alert').needs);
  // A tag's name is untrusted, so the message says only that it is one, in its footer too.
  const job = jobOf(alert.file, 'alert');
  expect(JSON.stringify(job)).not.toMatch(/github\.(?:event\.|ref\b|ref_name|head_ref)/u);
  expect(job.env?.['SOURCE']).toBe(
    expression("github.ref_type == 'tag' && 'a release tag' || 'main'"),
  );
  expect(configOf(alert)).toHaveProperty('branch', '{env.SOURCE}');
});

const slackHook = 'https://hooks.slack.com/services/T000/B000/planted';

interface CurlCall {
  readonly args: readonly string[];
  readonly config: string;
  readonly payload: unknown;
}

interface PostRun {
  readonly result: SpawnSyncReturns<string>;
  readonly calls: readonly CurlCall[];
}

/*
 * Records its arguments, the file that --config names and the payload, prints FAKE_STDERR and exits
 * FAKE_EXIT, in place of the network.
 */
const fakeCurl = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
const config = readFileSync(args[args.indexOf('--config') + 1], 'utf8');
const payload = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.env.CURL_LOG, JSON.stringify({ args, config, payload }) + '\\n');
process.stderr.write(process.env.FAKE_STDERR ?? '');
process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
`;

/** Runs a job's fallback as the runner does, with a stand-in curl first on PATH. */
function runFallback(
  { file, id }: Pick<(typeof posts)[number], 'file' | 'id'>,
  env: Readonly<Record<string, string>> = {},
): PostRun {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-slack-post-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), fakeCurl, { mode: 0o755 });
  const log = join(cwd, 'curl.jsonl');
  const { run = '' } = stepOf(jobOf(file, id), notPosted);
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: bin + delimiter + (process.env['PATH'] ?? ''),
      CURL_LOG: log,
      WEBHOOK: slackHook,
      TEXT: ':x: It failed.',
      RUN: 'https://github.com/permitio/permit-node/actions/runs/42',
      ...env,
    },
  });
  const lines = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : [];
  return { result, calls: lines.map((line) => JSON.parse(line) as CurlCall) };
}

test.each(postsWithFallback)('the fallback of $file posts its text with the run', (post) => {
  const { result, calls } = runFallback(post);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(calls).toHaveLength(1);
  const [{ args, config, payload }] = calls as [CurlCall];
  expect(payload).toStrictEqual({
    text: ':x: It failed. <https://github.com/permitio/permit-node/actions/runs/42|View the run>',
  });
  // The process list shows arguments, so the webhook is not one.
  expect(config).toBe(`url = "${slackHook}"\n`);
  expect(args.join(' ')).not.toContain('planted');
  expect(args).toEqual(expect.arrayContaining(['--fail', '--max-time', '--retry']));
  expect(args[args.indexOf('--proto') + 1]).toBe('=https');
});

test('the fallback fails without printing the webhook when Slack refuses the post', () => {
  const { result } = runFallback(
    { file: 'security.yaml', id: 'notify' },
    { FAKE_EXIT: '22', FAKE_STDERR: 'curl: (22) error: 404\n' },
  );
  expect(result.status).toBe(22);
  expect(result.stdout + result.stderr).not.toContain('planted');
});

test.each([
  ['ci.yaml', 'permitio/permit-node: CI did not pass on main. The CI job ended with CI-RESULT.'],
  [
    'api-contract-drift.yaml',
    'permitio/permit-node: the published API contract check did not pass on main. Its job ended ' +
      'with published-contracts-RESULT.',
  ],
  [
    'backend-e2e.yaml',
    'permitio/permit-node: the run of the backend tests on SOURCE did not pass. The tests with ' +
      'the PDP PDP ended with test-RESULT, those with the cloud PDP with cloud-RESULT, and the ' +
      'cleanup with cleanup-RESULT. Unless the cleanup ended with success, a scratch environment ' +
      'may still exist.',
  ],
])('the fallback of %s says what did not pass and how each job ended', (file, sentence) => {
  const { env } = stepOf(jobOf(file, 'alert'), notPosted);
  const text = String(env?.['TEXT'])
    .replaceAll(expression('github.repository'), 'permitio/permit-node')
    .replaceAll(/\$\{\{ needs\.([\w-]+)\.result \}\}/gu, '$1-RESULT')
    .replaceAll(/\$\{\{ env\.(\w+) \}\}/gu, '$1');
  expect(text).toBe(`:rotating_light: ${sentence}`);
});
