import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { expect, onTestFinished, test } from 'vitest';
import { parse } from 'yaml';

import { pinnedAction } from '#src/tests/helpers/action-pins';

// YAML parses unquoted scalars as numbers or booleans, so values are not known to be strings.
type Values = Readonly<Record<string, unknown>>;

interface WorkflowStep {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Values;
  readonly with?: Values;
}

interface WorkflowJob {
  readonly if?: string;
  readonly needs?: unknown;
  readonly permissions?: Values;
  readonly outputs?: Values;
  readonly steps?: readonly WorkflowStep[];
}

interface Workflow {
  readonly on?: unknown;
  readonly permissions?: unknown;
  readonly defaults?: { readonly run?: { readonly shell?: string } };
  readonly jobs: Readonly<Record<string, WorkflowJob>>;
}

const root = resolve(import.meta.dirname, '../../..');
const workflowDir = join(root, '.github/workflows');

function loadWorkflow(file: string): Workflow {
  return parse(readFileSync(join(workflowDir, file), 'utf8')) as Workflow;
}

const ci = loadWorkflow('ci.yaml');
const history = loadWorkflow('security.yaml');

function jobOf(workflow: Workflow, id: string): WorkflowJob {
  const job = workflow.jobs[id];
  if (!job) throw new Error(`Cannot find workflow job: ${id}`);
  return job;
}

function stepOf(job: WorkflowJob, name: string): WorkflowStep {
  const step = job.steps?.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`Cannot find workflow step: ${name}`);
  return step;
}

const checkoutAction = pinnedAction('actions/checkout');
const ciScan = jobOf(ci, 'secret-scan');
const scanStep = stepOf(ciScan, 'Scan the commits this event adds for secrets');
const historyGitleaks = jobOf(history, 'gitleaks');
const historyTrufflehog = jobOf(history, 'trufflehog');
const countStep = stepOf(historyGitleaks, 'Count the findings');
const scanVerifiedStep = stepOf(historyTrufflehog, 'Scan the history for verified secrets');
const failVerifiedStep = stepOf(historyTrufflehog, 'Fail on verified secrets');

// Developer settings such as format.pretty must not change what Git prints in these fixtures.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd, env: gitEnv, encoding: 'utf8' },
  ).trim();
}

function temporary(prefix: string): string {
  const pathPrefix = join(tmpdir(), prefix);
  const directory = realpathSync(mkdtempSync(pathPrefix));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function executable(path: string, contents: string): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/bash\nset -euo pipefail\n${contents}`, { mode: 0o755 });
}

function stringValues(values: Values | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([key, value]) => [key, String(value)]),
  );
}

interface StepRun {
  readonly cwd: string;
  readonly runnerTemp: string;
  readonly env?: Record<string, string>;
  readonly bin?: string;
}

// Runs a step's script through its workflow's default shell, with the step's own env first.
function runStep(workflow: Workflow, step: WorkflowStep, options: StepRun) {
  const shell = workflow.defaults?.run?.shell;
  if (!shell || !step.run) throw new Error(`Cannot run workflow step: ${step.name}`);
  const script = join(options.runnerTemp, 'step.sh');
  writeFileSync(script, step.run);
  const [command, ...args] = shell.split(' ').map((part) => (part === '{0}' ? script : part));
  if (!command) throw new Error(`Workflow shell is empty: ${shell}`);
  const path = [options.bin, process.env['PATH']].filter(Boolean).join(delimiter);
  return spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    env: {
      ...gitEnv,
      PATH: path,
      RUNNER_TEMP: options.runnerTemp,
      ...stringValues(step.env),
      ...options.env,
    },
  });
}

// A stand-in for a scanner binary: it records its arguments, prints a fixture and exits as told.
function stubScanner(runnerTemp: string, name: string): string {
  const args = join(runnerTemp, `${name}-args`);
  executable(
    join(runnerTemp, name, name),
    [
      `printf '%s\\n' "$@" > '${args}'`,
      'cat "${STUB_OUTPUT:-/dev/null}"',
      'cat "${STUB_LOG:-/dev/null}" >&2',
      'exit "${STUB_STATUS:-0}"',
      '',
    ].join('\n'),
  );
  return args;
}

function recordedArgs(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

// Steps that record a count import scripts/github-output.mjs from the checkout they run in.
function checkoutOutputScript(cwd: string): void {
  mkdirSync(join(cwd, 'scripts'));
  copyFileSync(join(root, 'scripts/github-output.mjs'), join(cwd, 'scripts/github-output.mjs'));
}

// Reads the step outputs that appendGithubOutput wrote; any other line in the file fails the test.
function stepOutputs(file: string): Record<string, string> {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const outputs: Record<string, string> = {};
  let parsed = '';
  for (const match of text.matchAll(/^([\w-]+)<<(ghadelimiter_[0-9a-f]{32})\n(.*)\n\2\n/gmu)) {
    outputs[match[1] ?? ''] = match[3] ?? '';
    parsed += match[0];
  }
  expect(parsed).toBe(text);
  return outputs;
}

// root, base and head commits, so a depth-2 clone holds base and head but is still shallow.
function repository() {
  const directory = temporary('permit-secret-scan-');
  git(directory, 'init', '--quiet');
  git(directory, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'root');
  writeFileSync(join(directory, 'base.txt'), 'base\n');
  git(directory, 'add', 'base.txt');
  git(directory, 'commit', '--quiet', '--no-gpg-sign', '-m', 'base');
  const base = git(directory, 'rev-parse', 'HEAD');
  writeFileSync(join(directory, 'head.txt'), 'head\n');
  git(directory, 'add', 'head.txt');
  git(directory, 'commit', '--quiet', '--no-gpg-sign', '-m', 'head');
  return { directory, base, head: git(directory, 'rev-parse', 'HEAD') };
}

// A depth-2 clone holds the base and head commits of repository(), but not its root commit.
function shallowClone(directory: string): string {
  const clone = join(temporary('permit-secret-scan-clone-'), 'clone');
  git(directory, 'clone', '--quiet', '--depth', '2', `file://${directory}`, clone);
  expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
  return clone;
}

// What gitleaks 8.30.1 logs when git fails during its scan. It then exits 0 with no finding.
const gitFailedLog = [
  '9:17AM ERR [git] fatal: unable to read c81f9f8c6a6cba709256bd6f9be56a5f09404ec8',
  '9:17AM ERR error="stderr is not empty"',
  '9:17AM INF 0 commits scanned.',
  '9:17AM INF no leaks found',
  '',
].join('\n');

function runScan(cwd: string, base: string, head: string, status = 0, log = '') {
  const runnerTemp = temporary('permit-secret-scan-temp-');
  const args = stubScanner(runnerTemp, 'gitleaks');
  const stubLog = join(runnerTemp, 'stub-log');
  writeFileSync(stubLog, log);
  const result = runStep(ci, scanStep, {
    cwd,
    runnerTemp,
    env: {
      SCAN_BASE: base,
      SCAN_HEAD: head,
      STUB_STATUS: String(status),
      STUB_LOG: stubLog,
    },
  });
  return { result, args };
}

test('the CI secret scan passes the event range from env to gitleaks', () => {
  const { directory, base, head } = repository();
  const { result, args } = runScan(directory, base, head);
  expect(result.status, result.stderr).toBe(0);
  expect(recordedArgs(args)).toStrictEqual([
    'git',
    '--config',
    '.gitleaks.toml',
    '--redact',
    '--no-banner',
    '--verbose',
    `--log-opts=${base}..${head}`,
    '.',
  ]);
});

test('gitleaks findings fail the CI secret scan', () => {
  const { directory, base, head } = repository();
  expect(runScan(directory, base, head, 1).result.status).toBe(1);
});

test('the CI secret scan fails when git failed during it, and shows the log', () => {
  const { directory, base, head } = repository();
  const { result } = runScan(directory, base, head, 0, gitFailedLog);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('fatal: unable to read');
  expect(result.stderr).toContain('::error::git failed during the gitleaks scan');
});

test.each([
  ['absent from the checkout', 'e'.repeat(40)],
  ['the all-zero push base of a new branch', '0'.repeat(40)],
  ['empty', ''],
  ['option-shaped', '--all'],
  ['a ref name that resolves but is not a commit SHA', 'HEAD~1'],
])('a base commit that is %s fails before gitleaks runs', (_label, base) => {
  const { directory, head } = repository();
  const { result, args } = runScan(directory, base, head);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('is not a full commit SHA present in this checkout');
  expect(existsSync(args)).toBe(false);
});

test('a head commit absent from the checkout fails before gitleaks runs', () => {
  const { directory, base } = repository();
  const { result, args } = runScan(directory, base, 'e'.repeat(40));
  expect(result.status).toBe(1);
  expect(existsSync(args)).toBe(false);
});

test('a shallow checkout fails even when it holds both commits', () => {
  const { directory, base, head } = repository();
  const clone = shallowClone(directory);
  expect(git(clone, 'cat-file', '-t', base)).toBe('commit');
  const { result, args } = runScan(clone, base, head);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('The checkout is shallow');
  expect(existsSync(args)).toBe(false);
});

function collapseWhitespace(value: unknown): string {
  return String(value).replaceAll(/\s+/gu, ' ').trim();
}

test('the CI secret scan runs on every event with full history and env-passed commits', () => {
  expect(ciScan.if).toBeUndefined();
  expect(ciScan.needs).toBeUndefined();
  expect(ciScan.permissions).toBeUndefined();
  expect(ci.permissions).toStrictEqual({ contents: 'read' });
  const checkout = stepOf(ciScan, 'Checkout full history without credentials');
  expect(checkout.uses).toBe(checkoutAction);
  expect(checkout.with).toStrictEqual({ 'fetch-depth': 0, 'persist-credentials': false });
  expect(collapseWhitespace(scanStep.env?.['SCAN_BASE'])).toBe(
    "${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || " +
      'github.event.before }}',
  );
  expect(collapseWhitespace(scanStep.env?.['SCAN_HEAD'])).toBe(
    "${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || " +
      'github.sha }}',
  );
  expect(scanStep.run).not.toContain('${{');
});

const gitleaksRelease = 'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1';
const trufflehogRelease =
  'https://github.com/trufflesecurity/trufflehog/releases/download/v3.100.1';
const gitleaksPin = {
  GITLEAKS_VERSION: '8.30.1',
  GITLEAKS_SHA256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
};
const gitleaksInstall = 'Install the pinned gitleaks release after checking its checksum';
const installs = [
  {
    label: 'CI gitleaks',
    workflow: ci,
    step: stepOf(ciScan, gitleaksInstall),
    binary: 'gitleaks',
    pin: gitleaksPin,
    url: `${gitleaksRelease}/gitleaks_8.30.1_linux_x64.tar.gz`,
  },
  {
    label: 'history TruffleHog',
    workflow: history,
    step: stepOf(
      historyTrufflehog,
      'Install the pinned TruffleHog release after checking its checksum',
    ),
    binary: 'trufflehog',
    pin: {
      TRUFFLEHOG_VERSION: '3.100.1',
      TRUFFLEHOG_SHA256: 'b2460688116f29ce33f1afe16d14fef3fa3db928e74ba55a6c9fed392c60ad69',
    },
    url: `${trufflehogRelease}/trufflehog_3.100.1_linux_amd64.tar.gz`,
  },
] as const;

// Serves a fixture archive in place of the release download and records the requested URL.
// checksumFor replaces the step's pinned checksum, given the fixture archive's real digest.
function runInstall(
  install: (typeof installs)[number],
  checksumFor?: (fixtureSha256: string) => string,
) {
  const runnerTemp = temporary('permit-secret-scan-install-');
  const content = join(runnerTemp, 'content');
  mkdirSync(content);
  writeFileSync(join(content, install.binary), 'fixture binary\n');
  const archive = join(runnerTemp, 'fixture.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', content, install.binary]);
  const bin = join(runnerTemp, 'bin');
  const curlLog = join(runnerTemp, 'curl-log');
  executable(
    join(bin, 'curl'),
    [
      'output=""',
      'url=""',
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    --output) output="$2"; shift 2 ;;',
      '    --proto | --retry) shift 2 ;;',
      '    -*) shift ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      `printf '%s\\n' "$url" >> '${curlLog}'`,
      `cp '${archive}' "$output"`,
      '',
    ].join('\n'),
  );
  // Older macOS has only shasum; Linux runners use GNU sha256sum. Both compute the real digest.
  if (spawnSync('bash', ['-c', 'command -v sha256sum']).status !== 0) {
    executable(join(bin, 'sha256sum'), 'exec shasum -a 256 "$@"\n');
  }
  const checksumName = Object.keys(install.pin).find((name) => name.endsWith('_SHA256')) ?? '';
  const fixtureSha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const result = runStep(install.workflow, install.step, {
    cwd: runnerTemp,
    runnerTemp,
    bin,
    env: checksumFor ? { [checksumName]: checksumFor(fixtureSha256) } : {},
  });
  const installed = join(runnerTemp, install.binary, install.binary);
  return {
    result,
    installed: existsSync(installed) ? readFileSync(installed, 'utf8') : undefined,
    requested: existsSync(curlLog) ? readFileSync(curlLog, 'utf8').trimEnd() : undefined,
  };
}

test.each(installs)('the $label install pins the reviewed release and checksum', (install) => {
  expect(install.step.env).toStrictEqual(install.pin);
});

test.each(installs)('the $label install refuses bytes that miss its pinned checksum', (install) => {
  const { result, installed, requested } = runInstall(install);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('archive checksum mismatch');
  expect(installed).toBeUndefined();
  expect(requested).toBe(install.url);
});

test.each(installs)('the $label install fails closed on an empty checksum', (install) => {
  const { result, installed } = runInstall(install, () => '');
  expect(result.status).toBe(1);
  expect(installed).toBeUndefined();
});

test.each(installs)('the $label install extracts the binary whose checksum matches', (install) => {
  const { result, installed, requested } = runInstall(install, (fixtureSha256) => fixtureSha256);
  expect(result.status, result.stderr).toBe(0);
  expect(installed).toBe('fixture binary\n');
  expect(requested).toBe(install.url);
});

// An identical step under the same shell behaves the same, so the CI gitleaks rows cover both.
test('the history scan installs gitleaks with the CI step and shell', () => {
  expect(stepOf(historyGitleaks, gitleaksInstall)).toStrictEqual(stepOf(ciScan, gitleaksInstall));
  expect(history.defaults?.run?.shell).toBe(ci.defaults?.run?.shell);
});

test('the CI gitleaks release is the version the prek hook freezes', () => {
  const hooks = readFileSync(join(root, '.pre-commit-config.yaml'), 'utf8');
  const frozen = /gitleaks\/gitleaks\n {4}rev: [0-9a-f]{40} # frozen: v([\d.]+)\n/u.exec(hooks);
  expect(frozen?.[1]).toBe(gitleaksPin.GITLEAKS_VERSION);
});

test('the security scans run twice a week and on dispatch, never on code events', () => {
  expect(history.on).toStrictEqual({
    schedule: [{ cron: '17 9 * * 1,4' }],
    workflow_dispatch: {},
  });
});

test('only the gitleaks history job may write code scanning results', () => {
  expect(history.permissions).toStrictEqual({});
  expect(historyGitleaks.permissions).toStrictEqual({
    contents: 'read',
    'security-events': 'write',
  });
  expect(historyTrufflehog.permissions).toStrictEqual({ contents: 'read' });
  const writers = readdirSync(workflowDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .flatMap((file) =>
      Object.entries(loadWorkflow(file).jobs)
        .filter(([, job]) => job.permissions?.['security-events'] === 'write')
        .map(([id]) => `${file}:${id}`),
    );
  expect(writers).toStrictEqual(['security.yaml:gitleaks']);
});

test.each([
  ['gitleaks', historyGitleaks],
  ['trufflehog', historyTrufflehog],
])('the %s history job checks out every commit without credentials', (_id, job) => {
  const checkout = stepOf(job, 'Checkout every branch and tag without credentials');
  expect(checkout.uses).toBe(checkoutAction);
  expect(checkout.with).toStrictEqual({ 'fetch-depth': 0, 'persist-credentials': false });
});

function runHistoryScan(cwd: string, log = '') {
  const runnerTemp = temporary('permit-secret-history-');
  const args = stubScanner(runnerTemp, 'gitleaks');
  const stubLog = join(runnerTemp, 'stub-log');
  writeFileSync(stubLog, log);
  const scan = stepOf(historyGitleaks, 'Scan the full history into a redacted SARIF report');
  const result = runStep(history, scan, { cwd, runnerTemp, env: { STUB_LOG: stubLog } });
  return { result, args, runnerTemp };
}

test('the history scan fails on a shallow checkout before gitleaks runs', () => {
  const { result, args } = runHistoryScan(shallowClone(repository().directory));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('The checkout is shallow');
  expect(existsSync(args)).toBe(false);
});

test('the history scan fails when git failed during it, and shows the log', () => {
  const { result } = runHistoryScan(repository().directory, gitFailedLog);
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('fatal: unable to read');
  expect(result.stderr).toContain('::error::git failed during the gitleaks scan');
});

test('gitleaks reports the full history as SARIF without failing and uploads it', () => {
  const { result, args, runnerTemp } = runHistoryScan(repository().directory);
  expect(result.status, result.stderr).toBe(0);
  const report = `${runnerTemp}/gitleaks.sarif`;
  expect(recordedArgs(args)).toStrictEqual([
    'git',
    '--config',
    '.gitleaks.toml',
    '--redact',
    '--no-banner',
    '--exit-code',
    '0',
    '--report-format',
    'sarif',
    '--report-path',
    report,
    '.',
  ]);
  const upload = stepOf(historyGitleaks, 'Upload the report to code scanning');
  expect(upload.uses).toBe(pinnedAction('github/codeql-action/upload-sarif'));
  expect(String(upload.with?.['sarif_file']).replace('${{ runner.temp }}', runnerTemp)).toBe(
    report,
  );
  expect(upload.with?.['category']).toBe('gitleaks-history');
});

test.each([
  ['two results', { runs: [{ results: [{}, {}] }] }, '2'],
  ['a run without results', { runs: [{ tool: {} }] }, '0'],
  ['no runs', { runs: [] }, '0'],
])('the gitleaks count reads the SARIF results of %s', (_label, sarif, expected) => {
  const runnerTemp = temporary('permit-secret-history-count-');
  checkoutOutputScript(runnerTemp);
  writeFileSync(join(runnerTemp, 'gitleaks.sarif'), JSON.stringify(sarif));
  const githubOutput = join(runnerTemp, 'github-output');
  const result = runStep(history, countStep, {
    cwd: runnerTemp,
    runnerTemp,
    env: { GITHUB_OUTPUT: githubOutput },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(stepOutputs(githubOutput)).toStrictEqual({ findings: expected });
});

test.each([
  ['gitleaks', historyGitleaks, countStep],
  ['trufflehog', historyTrufflehog, scanVerifiedStep],
])('the %s job sets up Node 24.24.0 before it records its count', (_id, job, counter) => {
  const setup = stepOf(job, 'Set up Node.js');
  expect(setup.if).toBeUndefined();
  expect(setup.uses).toBe(pinnedAction('actions/setup-node'));
  expect(setup.with).toStrictEqual({ 'node-version': '24.24.0', 'package-manager-cache': false });
  const steps = job.steps ?? [];
  expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(counter));
});

// Fixture values that look nothing like keys, so no secret scanner flags this file.
const rawValues = ['raw-canary-alpha', 'raw-canary-beta'];
const verifiedFindings = [
  {
    DetectorName: 'FixtureDetector',
    Verified: true,
    Raw: rawValues[0],
    RawV2: `${rawValues[0]}-v2`,
    SecretParts: { secret: rawValues[0] },
    Redacted: 'redacted-canary',
  },
  {
    DetectorName: 'FixtureDetector',
    Verified: true,
    Raw: rawValues[1],
    RawV2: `${rawValues[1]}-v2`,
    SecretParts: { secret: rawValues[1] },
    Redacted: '',
  },
];

function runTrufflehog(output: string, status = 0) {
  const runnerTemp = temporary('permit-trufflehog-');
  checkoutOutputScript(runnerTemp);
  const args = stubScanner(runnerTemp, 'trufflehog');
  const findings = join(runnerTemp, 'stub-findings');
  writeFileSync(findings, output);
  const workspace = join(runnerTemp, 'workspace');
  const githubOutput = join(runnerTemp, 'github-output');
  const result = runStep(history, scanVerifiedStep, {
    cwd: runnerTemp,
    runnerTemp,
    env: {
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: githubOutput,
      STUB_OUTPUT: findings,
      STUB_STATUS: String(status),
    },
  });
  const locations = join(runnerTemp, 'trufflehog.jsonl');
  return {
    result,
    args,
    workspace,
    outputs: stepOutputs(githubOutput),
    locations: existsSync(locations) ? readFileSync(locations, 'utf8') : undefined,
  };
}

// What TruffleHog writes for a candidate whose check at its provider failed. The error can hold the
// secret: here it is in the URL of the failed request.
function uncheckedFinding(raw: string, changes: Values = {}): Values {
  return {
    DetectorName: 'FixtureDetector',
    Verified: false,
    VerificationError: `Get "https://provider.example/${raw}": connection refused`,
    Raw: raw,
    RawV2: `${raw}-v2`,
    SecretParts: { secret: raw },
    Redacted: `${raw}-redacted`,
    ...changes,
  };
}

function urlLogin(host: string, changes: Values = {}): Values {
  return uncheckedFinding('raw-canary-url', {
    DetectorName: 'URI',
    SecretParts: { host, username: 'bob', password: 'raw-canary-password' },
    ...changes,
  });
}

function jsonLines(findings: readonly Values[]): string {
  return findings.map((finding) => `${JSON.stringify(finding)}\n`).join('');
}

test('verified TruffleHog findings are counted and print only the Redacted field', () => {
  const { result, args, workspace, outputs } = runTrufflehog(jsonLines(verifiedFindings));
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toStrictEqual({ verified: '2', unchecked: '0' });
  expect(result.stdout.trimEnd().split('\n')).toStrictEqual([
    'redacted-canary',
    '(no redacted form)',
  ]);
  for (const hidden of [...rawValues, 'FixtureDetector']) {
    expect(result.stdout + result.stderr).not.toContain(hidden);
  }
  expect(recordedArgs(args)).toStrictEqual([
    'git',
    `file://${workspace}`,
    '--results=verified,unknown',
    '--json',
    '--no-update',
  ]);
});

test('candidates TruffleHog could not check are counted apart and never printed', () => {
  const unchecked = [uncheckedFinding('raw-canary-gamma'), uncheckedFinding('raw-canary-delta')];
  const { result, outputs, locations } = runTrufflehog(
    jsonLines([...unchecked, ...verifiedFindings]),
  );
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toStrictEqual({ verified: '2', unchecked: '2' });
  expect(result.stdout).toContain('::warning::TruffleHog could not check 2 secret candidate(s)');
  for (const hidden of ['raw-canary-gamma', 'raw-canary-delta', 'provider.example']) {
    expect(result.stdout + result.stderr).not.toContain(hidden);
  }
  // The file that the verified-secrets post reads holds the verified secrets alone.
  expect(locations).toBe(jsonLines(verifiedFindings));
});

test('a scan with only unchecked candidates passes but does not claim a clean history', () => {
  const { result, outputs, locations } = runTrufflehog(
    jsonLines([uncheckedFinding('raw-canary-gamma')]),
  );
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toStrictEqual({ verified: '0', unchecked: '1' });
  expect(result.stdout).toContain('::warning::TruffleHog could not check 1 secret candidate(s)');
  expect(result.stdout).not.toContain('verified no secrets');
  expect(locations).toBe('');
});

// This repository's tests hold logins for such hosts. Their check fails in every scan.
test.each([
  'pdp:7766',
  'host',
  'localhost:8080',
  'example.test',
  'pdp.example.com:7766',
  'example.org',
  'PDP.Example.COM',
  'nothing.invalid',
])('a URL login for %s, a test or local host, is not an unchecked candidate', (host) => {
  const { result, outputs } = runTrufflehog(jsonLines([urlLogin(host)]));
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toStrictEqual({ verified: '0', unchecked: '0' });
  expect(result.stdout).toContain('Left out 1 URL login(s) for test or local hosts');
  expect(result.stdout).not.toContain('::warning::');
});

test.each([
  ['a public host', urlLogin('files.contoso.com')],
  ['a host that only ends like a reserved one', urlLogin('notexample.com')],
  ['a reserved name below a public host', urlLogin('example.com.contoso.com')],
  ['an unknown host', urlLogin('', { SecretParts: {} })],
  ['another detector, whatever its host', urlLogin('pdp', { DetectorName: 'Postgres' })],
])('a login for %s that could not be checked is counted', (_label, finding) => {
  expect(runTrufflehog(jsonLines([finding])).outputs).toStrictEqual({
    verified: '0',
    unchecked: '1',
  });
});

test('a verified URL login counts as verified whatever its host', () => {
  const { outputs } = runTrufflehog(jsonLines([urlLogin('pdp', { Verified: true })]));
  expect(outputs).toStrictEqual({ verified: '1', unchecked: '0' });
});

const locationsPost = stepOf(historyTrufflehog, 'Post where the verified secrets are to Slack');

test('verified secrets fail the job after the post, even when the post failed', () => {
  const runnerTemp = temporary('permit-trufflehog-fail-');
  const result = runStep(history, failVerifiedStep, {
    cwd: runnerTemp,
    runnerTemp,
    env: { VERIFIED: '2' },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('TruffleHog verified 2 live secret(s)');
  expect(result.stderr).toContain('Rotate each one');

  expect(locationsPost.if).toBe('${{ steps.scan.outputs.verified > 0 }}');
  expect(failVerifiedStep.if).toBe('${{ !cancelled() && steps.scan.outputs.verified > 0 }}');
  const steps = historyTrufflehog.steps ?? [];
  expect(steps.indexOf(locationsPost)).toBeLessThan(steps.indexOf(failVerifiedStep));
});

test('the verified-secrets post uses the security webhook and no step uploads the scan', () => {
  expect(locationsPost.with).toMatchObject({
    'webhook-url': '${{ secrets.PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL }}',
    message: 'verified-secrets',
    steps: '${{ toJSON(steps) }}',
  });
  expect(JSON.parse(String(locationsPost.with?.['config']))).toMatchObject({
    file: '{env.RUNNER_TEMP}/trufflehog.jsonl',
    format: 'trufflehog',
    count: '{steps.scan.outputs.verified}',
  });
  // The weekly message says whether this post went out.
  expect(locationsPost.id).toBe('locations');
  expect(historyTrufflehog.outputs).toStrictEqual({
    verified: '${{ steps.scan.outputs.verified }}',
    unchecked: '${{ steps.scan.outputs.unchecked }}',
    locations_post: '${{ steps.locations.outcome }}',
  });
  // The JSON lines hold Raw and RawV2, so no action in this job may publish or cache them. The
  // Slack action reads them, and shows a secret's detector, file, line and commit only.
  const actions = (historyTrufflehog.steps ?? []).flatMap((step) =>
    step.uses ? [step.uses.replace(/@.*/u, '')] : [],
  );
  expect(actions).toStrictEqual([
    'actions/checkout',
    'actions/setup-node',
    'permitio/actions/slack-notify',
  ]);
});

test('a TruffleHog run without verified findings passes and counts none', () => {
  const { result, outputs } = runTrufflehog('');
  expect(result.status, result.stderr).toBe(0);
  expect(outputs).toStrictEqual({ verified: '0', unchecked: '0' });
  expect(result.stdout).toContain('TruffleHog verified no secrets');
});

test.each([
  ['a TruffleHog error', '', 2],
  ['output that is not JSON lines', 'not json\n', 0],
])('%s fails the run', (_label, output, status) => {
  expect(runTrufflehog(output, status).result.status).not.toBe(0);
});
