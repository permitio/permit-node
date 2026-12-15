import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

/*
 * The workflow outside-prs.yml runs on pull_request_target: with a secret, for a pull request that
 * anyone can open.
 * This file checks that it stays safe to run, and how it reads the author's access.
 * slack-workflows.spec.ts checks how it posts, and .github/scripts/outside-prs-slack.test.ts what.
 */

interface WorkflowStep {
  readonly name?: string;
  readonly run?: string;
}

interface Workflow {
  readonly on: unknown;
  readonly permissions?: unknown;
  readonly jobs: Readonly<Record<string, { readonly steps: readonly WorkflowStep[] }>>;
}

const root = resolve(import.meta.dirname, '../../..');
const workflowDir = join(root, '.github/workflows');
// The organization needs an Actions policy that allows pull_request_target for this path.
const outsidePrs = 'outside-prs.yml';
const text = readFileSync(join(workflowDir, outsidePrs), 'utf8');
const workflow = parse(text) as Workflow;

/** The GitHub expression as a workflow holds it, for example `github.token`. */
function expression(code: string): string {
  return `\${{ ${code} }}`;
}

function stepsOf({ jobs }: Workflow): readonly WorkflowStep[] {
  return Object.values(jobs).flatMap((job) => job.steps);
}

/** The names of the events a workflow runs on, from any of the three forms `on` takes. */
function eventsOf(on: unknown): readonly string[] {
  if (typeof on === 'string') return [on];
  return Array.isArray(on) ? on.map(String) : Object.keys(on ?? {});
}

/** Every `${{ }}` expression in the workflow, comments aside, each once. */
function expressionsOf(value: Workflow): readonly string[] {
  const found = JSON.stringify(value).matchAll(/\$\{\{(?<code>.*?)\}\}/gu);
  return [
    ...new Set(Array.from(found, ({ groups }) => (groups?.['code'] ?? '').trim())),
  ].toSorted();
}

/**
 * The usual ways to name a pull request's code, or to fetch it: its head or merge commit, in an
 * expression or in the variables and the event file the runner gives a step; its refs; and the
 * commands and the input that check it out. The list of steps below catches any other way.
 */
const pullRequestCode = [
  /\bhead\b/iu,
  /head_(?:ref|sha|repo)/iu,
  /merge_commit_sha/iu,
  /refs\/(?:remotes\/)?pull/iu,
  /\bpull\/\S*\/(?:head|merge)/iu,
  /\bgh (?:pr|repo|run)\b/iu,
  /\bgit\s+(?:clone|fetch|pull|checkout|switch|worktree|submodule)\b/iu,
  /GITHUB_EVENT_PATH|\btoJSON\b/iu,
  /allow-unsafe-pr-checkout/iu,
];

/** What in the workflow, comments aside, names a pull request's code or fetches it. */
function pullRequestCodeIn(value: Workflow): readonly string[] {
  // In JSON a line break is the two characters `\n`, which would hide the start of a word.
  const content = JSON.stringify(value).replaceAll(String.raw`\n`, ' ');
  return pullRequestCode.flatMap((pattern) => pattern.exec(content)?.[0] ?? []);
}

test('it runs once, when a pull request is opened, and no other workflow has its trust', () => {
  expect(workflow.on).toStrictEqual({ pull_request_target: { types: ['opened'] } });
  const trusted = readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .filter((file) => {
      const { on } = parse(readFileSync(join(workflowDir, file), 'utf8')) as Workflow;
      return eventsOf(on).some((event) =>
        ['pull_request_target', 'workflow_run', 'issue_comment'].includes(event),
      );
    });
  expect(trusted).toStrictEqual([outsidePrs]);
});

test('it never names or fetches the code of the pull request', () => {
  expect(pullRequestCodeIn(workflow)).toStrictEqual([]);
});

// A `with:` for the checkout, or a command before the script, that would bring that code.
test.each([
  ['ref', expression('github.event.pull_request.head.sha')],
  ['ref', expression('github.event.pull_request.head.ref')],
  ['ref', expression("github.event.pull_request['head']['sha']")],
  ['ref', expression('github.event.pull_request.merge_commit_sha')],
  ['ref', expression('github.head_ref')],
  ['ref', `refs/pull/${expression('github.event.pull_request.number')}/merge`],
  ['ref', `pull/${expression('github.event.number')}/head`],
  ['repository', expression('github.event.pull_request.head.repo.full_name')],
  ['allow-unsafe-pr-checkout', 'true'],
  ['run', 'git checkout "$GITHUB_HEAD_REF"'],
  ['run', 'gh pr checkout "$PR_NUMBER"'],
  ['run', 'git fetch origin "pull/$PR_NUMBER/merge"'],
  ['run', 'jq -r .pull_request.title "$GITHUB_EVENT_PATH"'],
])('that check finds %s: %s', (key, value) => {
  const changed = parse(
    key === 'run'
      ? text.replace(/run: (?<script>node .+)/u, (_run, script: string) => {
          const lines = ['true', value, script];
          return `run: ${JSON.stringify(lines.join('\n'))}`;
        })
      : text.replace(
          'persist-credentials: false',
          (input) => `${input}\n          ${key}: ${JSON.stringify(value)}`,
        ),
  ) as Workflow;
  expect(changed).not.toStrictEqual(workflow);
  expect(pullRequestCodeIn(changed)).not.toStrictEqual([]);
});

test('it uses nothing of the event but the number, title and author, and one secret', () => {
  expect(expressionsOf(workflow)).toStrictEqual(
    [
      'always()',
      "always() && github.event.pull_request.user.type != 'Bot'",
      "always() && steps.post.outcome != 'success'",
      'github.event.pull_request.author_association',
      'github.event.pull_request.number',
      'github.event.pull_request.title',
      'github.event.pull_request.user.login',
      'github.repository',
      'github.token',
      'secrets.PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL',
      'steps.access.outputs.permission',
    ].toSorted(),
  );
  for (const { name, run } of stepsOf(workflow)) expect(run ?? '', name).not.toContain('${{');
});

/*
 * Any other step fails this test, and so does any change to one of these but an action's commit.
 * Before you add it here, check that it brings nothing of the pull request but the data above.
 */
test('it runs these steps and no others, with a token that reads', () => {
  expect(workflow.permissions).toStrictEqual({});
  const security = parse(readFileSync(join(workflowDir, 'security.yaml'), 'utf8')) as Workflow;
  const runFailed = 'Post that the run failed';
  const withoutCommits = text.replaceAll(/(?<action>uses: \S+)@[0-9a-f]{40}\b/gu, '$<action>');
  expect(stepsOf(parse(withoutCommits) as Workflow)).toStrictEqual([
    {
      name: 'Checkout code',
      if: expression('always()'),
      uses: 'actions/checkout',
      // With no ref or repository, this takes the default branch under pull_request_target.
      with: { 'persist-credentials': false },
    },
    {
      name: 'Set up Node.js',
      if: expression('always()'),
      uses: 'actions/setup-node',
      with: { 'node-version': '24.24.0', 'package-manager-cache': false },
    },
    {
      name: "Read the author's access to the repository",
      id: 'access',
      if: expression('always()'),
      'continue-on-error': true,
      env: {
        GH_TOKEN: expression('github.token'),
        PR_AUTHOR: expression('github.event.pull_request.user.login'),
      },
      run: '.github/scripts/pr-author-permission.sh',
    },
    {
      name: 'Post the pull request to Slack',
      id: 'post',
      if: expression('always()'),
      env: {
        PR_NUMBER: expression('github.event.pull_request.number'),
        PR_TITLE: expression('github.event.pull_request.title'),
        PR_AUTHOR: expression('github.event.pull_request.user.login'),
        PR_AUTHOR_ASSOCIATION: expression('github.event.pull_request.author_association'),
        PR_AUTHOR_PERMISSION: expression('steps.access.outputs.permission'),
        PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: expression(
          'secrets.PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL',
        ),
      },
      run: 'node .github/scripts/outside-prs-slack.ts',
    },
    {
      name: runFailed,
      if: expression("always() && steps.post.outcome != 'success'"),
      shell: 'bash',
      env: {
        WEBHOOK: expression('secrets.PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL'),
        SECRET_NAME: 'PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL',
        TITLE: ':x: Outside PR alert: the Outside PRs to Slack workflow failed',
        DETAIL:
          `Pull request #${expression('github.event.pull_request.number')} of ` +
          `${expression('github.repository')} was opened, and the workflow could not post it. ` +
          'It may come from outside the team.',
      },
      // Every notify job ends with the same bash.
      run: security.jobs['notify']?.steps.find(({ name }) => name === runFailed)?.run,
    },
  ]);
});

interface AccessRun {
  readonly result: SpawnSyncReturns<string>;
  readonly args: string;
  readonly outputs: string;
}

/** Runs the step that reads the author's access, with a `gh` that answers and exits as given. */
function readAccess(answer: string, status = 0): AccessRun {
  const step = stepsOf(workflow).find(({ name }) => name?.startsWith("Read the author's access"));
  const cwd = mkdtempSync(join(tmpdir(), 'permit-pr-access-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  writeFileSync(join(cwd, 'answer'), answer);
  writeFileSync(join(cwd, 'outputs'), '');
  const gh = [
    '#!/bin/bash',
    'printf \'%s\' "$*" >"$CAPTURE/args"',
    'cat "$CAPTURE/answer"',
    `exit ${status}`,
    '',
  ];
  writeFileSync(join(bin, 'gh'), gh.join('\n'), { mode: 0o755 });
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step?.run ?? 'exit 99'],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: bin + delimiter + (process.env['PATH'] ?? ''),
        CAPTURE: cwd,
        GITHUB_OUTPUT: join(cwd, 'outputs'),
        GITHUB_REPOSITORY: 'permitio/permit-node',
        GH_TOKEN: 'x',
        PR_AUTHOR: 'octocat',
      },
    },
  );
  const read = (name: string): string => readFileSync(join(cwd, name), 'utf8');
  return { result, args: read('args'), outputs: read('outputs') };
}

test("the author's access is the permission GitHub gives for the repository", () => {
  const { result, args, outputs } = readAccess('write\n');
  expect(result.status, result.stderr).toBe(0);
  expect(args).toBe(
    'api repos/permitio/permit-node/collaborators/octocat/permission --jq .permission',
  );
  // A random delimiter, so no value can end its output early and add another.
  expect(outputs).toMatch(
    /^permission<<(?<delimiter>output-[0-9a-f]{32})\nwrite\n\k<delimiter>\n$/u,
  );
});

test('a refused read fails the step and gives no access, though gh prints the refusal', () => {
  const refusal = '{"message":"Must have push access to view collaborator permission."}';
  const { result, outputs } = readAccess(refusal, 1);
  expect(result.status).toBe(1);
  expect(outputs).toBe('');
});
