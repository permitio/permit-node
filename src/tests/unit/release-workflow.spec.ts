import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';

import { expect, onTestFinished, test } from 'vitest';
import { parse, stringify } from 'yaml';

import { pinnedAction } from '#src/tests/helpers/action-pins';

const root = process.cwd();
const workflow = readFileSync(join(root, '.github/workflows/node_sdk_publish.yaml'), 'utf8');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function stepScript(name: string): string {
  const step = workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - name: ')[0];
  const script = step?.split('        run: |\n')[1];
  if (!script) {
    throw new Error(`Cannot find the run block for release workflow step: ${name}`);
  }
  return script.replaceAll(/^ {10}/gmu, '');
}

const publishScript = stepScript('Publish package to NPM');

/** A directory with the script the publish job's bash runs, and its own commands first on PATH. */
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-release-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  mkdirSync(join(cwd, 'scripts'));
  for (const file of ['download-published.mjs', 'package.json']) {
    copyFileSync(join(root, 'scripts', file), join(cwd, 'scripts', file));
  }
  return {
    cwd,
    run(script: string, variables: NodeJS.ProcessEnv) {
      return spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], {
        cwd,
        env: { ...process.env, PATH: bin + delimiter + process.env['PATH'], ...variables },
        encoding: 'utf8',
      });
    },
    stub(command: string, script: string) {
      writeFileSync(join(bin, command), `#!/bin/bash\nset -euo pipefail\n${script}`, {
        mode: 0o755,
      });
    },
  };
}

test('the publish job runs only after the candidate succeeded', () => {
  const { jobs } = parse(workflow) as {
    jobs: Record<string, { needs?: unknown; if?: string; environment?: unknown }>;
  };
  expect(jobs['publish_node_sdk']?.needs).toBe('candidate');
  // No status function in the condition, so a failed, cancelled or skipped candidate skips it.
  expect(jobs['publish_node_sdk']?.if).toBe("github.repository == 'permitio/permit-node'");
  expect(jobs['publish_node_sdk']?.environment).toBe('production');
});

for (const distTag of ['latest', 'rc']) {
  for (const status of [0, 42]) {
    test(`publish uses the chosen dist-tag ${distTag} and propagates exit ${status}`, () => {
      const { cwd, run, stub } = fixture();
      stub('npm', `printf '%s\\n' "$@" > publish-args\nexit ${status}\n`);
      const result = run(publishScript, { DIST_TAG: distTag });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(join(cwd, 'publish-args'), 'utf8').trim().split('\n')).toStrictEqual([
        'publish',
        '.test-results/release-candidate/permitio.tgz',
        '--ignore-scripts',
        '--access',
        'public',
        '--tag',
        distTag,
      ]);
    });
  }
}

test('publish without a chosen dist-tag cannot publish', () => {
  const { cwd, run, stub } = fixture();
  stub('npm', 'touch published\n');
  const result = run(publishScript, { DIST_TAG: '' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('No npm dist-tag was chosen');
  expect(existsSync(join(cwd, 'published'))).toBe(false);
});

for (const distTag of ['next', 'latest-2', 'Latest', 'none']) {
  test(`publish refuses an unknown dist-tag ${distTag} without publishing`, () => {
    const { cwd, run, stub } = fixture();
    stub('npm', 'touch published\n');
    const result = run(publishScript, { DIST_TAG: distTag });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown npm dist-tag');
    expect(existsSync(join(cwd, 'published'))).toBe(false);
  });
}

test('always() stays only on cleanup, aggregate and Slack jobs', () => {
  const found: string[] = [];
  const directory = join(root, '.github/workflows');
  for (const file of readdirSync(directory)) {
    const jobs = parse(readFileSync(join(directory, file), 'utf8')).jobs ?? {};
    for (const [id, job] of Object.entries<{
      if?: string;
      steps?: { name: string; if?: string }[];
    }>(jobs)) {
      if (String(job.if ?? '').includes('always()')) found.push(`${file}:${id}`);
      // Every step of a notify job runs whatever came before; slack-workflows.spec.ts checks them.
      for (const step of id === 'notify' ? [] : (job.steps ?? [])) {
        if (String(step.if ?? '').includes('always()')) found.push(`${file}:${id}/${step.name}`);
      }
    }
  }
  expect(found.toSorted()).toEqual(
    [
      'api-contract-drift.yaml:alert',
      'api-contract-drift.yaml:alert/Post that the message was not posted',
      'backend-e2e.yaml:alert',
      'backend-e2e.yaml:alert/Post that the message was not posted',
      'backend-e2e.yaml:cleanup',
      'ci.yaml:CI',
      'ci.yaml:alert',
      'ci.yaml:alert/Post that the message was not posted',
      'ci.yaml:cleanup',
      'node_sdk_publish.yaml:notify',
      'reference-pages.yaml:notify',
      'release-candidate.yaml:candidate-ready',
      'scratch-env-sweep.yaml:notify',
      'security.yaml:notify',
    ].toSorted(),
  );
});

test('zizmor, actionlint, gitleaks and typos run as prek hooks pinned to reviewed commits', () => {
  const raw = readFileSync(join(root, '.pre-commit-config.yaml'), 'utf8');
  const remotes = parse(raw).repos.filter((repo: { repo: string }) => repo.repo !== 'local');
  expect(
    remotes.map((repo: { repo: string; rev: string; hooks: { id: string }[] }) => [
      repo.repo,
      repo.rev,
      repo.hooks.map((hook) => hook.id),
    ]),
  ).toEqual([
    [
      'https://github.com/zizmorcore/zizmor-pre-commit',
      'c7d31dc612dffdd4d3b2f2b88b9660d3ab057ee8',
      ['zizmor'],
    ],
    [
      'https://github.com/rhysd/actionlint',
      '914e7df21a07ef503a81201c76d2b11c789d3fca',
      ['actionlint'],
    ],
    [
      'https://github.com/gitleaks/gitleaks',
      '83d9cd684c87d95d656c1458ef04895a7f1cbd8e',
      ['gitleaks'],
    ],
    ['https://github.com/crate-ci/typos', '530a344fe896d73d3051f14d9985d10463c95fba', ['typos']],
  ]);
  expect(raw).toContain('rev: c7d31dc612dffdd4d3b2f2b88b9660d3ab057ee8 # frozen: v1.33.1');
  expect(raw).toContain('rev: 914e7df21a07ef503a81201c76d2b11c789d3fca # frozen: v1.7.12');
  expect(raw).toContain('rev: 83d9cd684c87d95d656c1458ef04895a7f1cbd8e # frozen: v8.30.1');
  expect(raw).toContain('rev: 530a344fe896d73d3051f14d9985d10463c95fba # frozen: v1.53.0');
  // Hooks report without rewriting files; the typos hook would otherwise pass --write-changes.
  expect(remotes.at(-1).hooks[0].args).toEqual(['--force-exclude']);
});

interface PrekRepo {
  repo: string;
  hooks: { id: string; name: string }[];
}

/**
 * Reports what prek would do with each local hook when a commit changes only the given files.
 *
 * The dry run happens in a throwaway repository holding the local hooks of
 * `.pre-commit-config.yaml`, so prek fetches no remote hook and runs no hook command.
 *
 * @param files Top-level file names to stage and select.
 * @returns The final status prek prints for each local hook id, such as `Dry Run` or `Skipped`.
 * @throws {Error} When prek cannot start or prints no status for a local hook.
 */
function prekDryRun(files: string[]): Record<string, string> {
  const config = parse(readFileSync(join(root, '.pre-commit-config.yaml'), 'utf8'));
  config.repos = config.repos.filter((repo: PrekRepo) => repo.repo === 'local');
  const hooks = (config.repos as PrekRepo[]).flatMap((repo) => repo.hooks);
  const cwd = mkdtempSync(join(tmpdir(), 'permit-prek-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, '.pre-commit-config.yaml'), stringify(config));
  for (const file of files) writeFileSync(join(cwd, file), '{}\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]): void => {
    const run = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
  };
  git('init', '--quiet');
  git('add', '--', ...files);
  const prek = join(root, 'node_modules/.bin/prek');
  const args = ['run', '--config', '.pre-commit-config.yaml', '--dry-run', '--color', 'never'];
  const result = spawnSync(prek, [...args, '--files', ...files], { cwd, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  return Object.fromEntries(
    hooks.map(({ id, name }) => {
      const line = output.split('\n').find((candidate) => candidate.startsWith(`${name}.`));
      const status = /(Dry Run|Skipped|Passed|Failed)$/u.exec(line ?? '')?.[1];
      if (!status) throw new Error(`prek printed no status for hook ${id}:\n${output}`);
      return [id, status];
    }),
  );
}

test.each(['tsconfig.json', 'tsconfig.test.json', '.oxlintrc.json', 'package.json'])(
  'Oxlint and strict TypeScript hooks run when a commit changes only %s',
  (file) => {
    const status = prekDryRun([file]);
    expect([status['oxlint'], status['typescript']]).toEqual(['Dry Run', 'Dry Run']);
  },
);

test('the required candidate lint job runs every prek hook on all tracked files', () => {
  const candidate = parse(
    readFileSync(join(root, '.github/workflows/release-candidate.yaml'), 'utf8'),
  ) as {
    jobs: Record<string, { needs?: string[]; steps?: { run?: string; env?: object }[] }>;
  };
  const prekSteps = (candidate.jobs['lint']?.steps ?? []).filter((step) =>
    step.run?.includes('prek'),
  );
  expect(prekSteps).toHaveLength(1);
  // prek's SKIP variable would drop hooks without changing the command line.
  expect(prekSteps[0]?.env).toBeUndefined();
  const bin = mkdtempSync(join(tmpdir(), 'permit-prek-ci-'));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  const argsFile = join(bin, 'pnpm-args');
  writeFileSync(join(bin, 'pnpm'), '#!/bin/bash\nprintf \'%s\\n\' "$@" > "$PNPM_ARGS"\n', {
    mode: 0o755,
  });
  const result = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-euo', 'pipefail', '-c', prekSteps[0]?.run ?? ''],
    {
      cwd: bin,
      env: { ...process.env, PATH: bin + delimiter + process.env['PATH'], PNPM_ARGS: argsFile },
      encoding: 'utf8',
    },
  );
  expect(result.status, result.stderr).toBe(0);
  // No hook ids and no --skip: every configured hook runs.
  expect(readFileSync(argsFile, 'utf8').trimEnd().split('\n')).toEqual([
    'exec',
    'prek',
    'run',
    '--config',
    '.pre-commit-config.yaml',
    '--all-files',
    '--show-diff-on-failure',
  ]);
  expect(candidate.jobs['candidate-ready']?.needs).toEqual(
    expect.arrayContaining(['lint', 'types']),
  );
});

test('the candidate docs job fails when tracked docs/ differs from the source build', () => {
  const candidate = parse(
    readFileSync(join(root, '.github/workflows/release-candidate.yaml'), 'utf8'),
  ) as { jobs: Record<string, { needs?: string[]; steps?: { run?: string }[] }> };
  const runs = (candidate.jobs['docs']?.steps ?? []).flatMap((step) => step.run ?? []);
  expect(runs).toContain('pnpm run check:docs:fresh');
  expect(manifest.scripts['check:docs:fresh']).toBe('node scripts/check-docs-fresh.mjs');
  expect(candidate.jobs['candidate-ready']?.needs).toContain('docs');
});

const ci = readFileSync(join(root, '.github/workflows/ci.yaml'), 'utf8');
test('required aggregates always evaluate missing or failed dependencies', () => {
  const candidate = readFileSync(join(root, '.github/workflows/release-candidate.yaml'), 'utf8');
  for (const [source, job] of [
    [ci, 'CI'],
    [candidate, 'candidate-ready'],
  ] as const) {
    const [, block] = source.split(`  ${job}:\n`);
    expect(block).toContain('    if: always()');
    expect(block).toContain('GATE_RESULTS: ${{ toJSON(needs) }}');
    expect(block).toContain('node scripts/check-release-gates.mjs');
  }
  expect(workflow).not.toContain('pnpm pack');
  expect(workflow).not.toContain('pnpm build');
  expect(workflow).not.toContain('pnpm install');
});

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
type WorkflowJobs = Record<
  string,
  { if?: string; permissions?: Record<string, string>; steps?: WorkflowStep[] }
>;

const ciJobs: WorkflowJobs = parse(ci).jobs;

function stepNamed(steps: WorkflowStep[] | undefined, name: string): WorkflowStep {
  const step = steps?.find((candidate) => candidate.name === name);
  if (!step) {
    throw new Error(`Cannot find workflow step: ${name}`);
  }
  return step;
}

test('dependency review runs on pull requests with a pinned action and job-scoped access', () => {
  const job = ciJobs['dependency-review'];
  expect(job?.if).toBe("github.event_name == 'pull_request'");
  expect(job?.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
  expect(job?.steps).toHaveLength(1);
  const [step] = job?.steps ?? [];
  expect(step?.uses).toBe(pinnedAction('actions/dependency-review-action'));
  expect(step?.with).toEqual({ 'fail-on-severity': 'high', 'comment-summary-in-pr': 'on-failure' });
});

test('only the dependency review job in CI requests pull-requests write', () => {
  const writers = Object.entries(ciJobs)
    .filter(([, job]) => job.permissions?.['pull-requests'] === 'write')
    .map(([id]) => id);
  expect(writers).toEqual(['dependency-review']);
});

test('the PDP diagnostics run only after the checkout that provides their script', () => {
  const steps = ciJobs['test']?.steps;
  const checkout = stepNamed(steps, 'Checkout code');
  const diagnostics = stepNamed(steps, 'Dump PDP diagnostics on failure');
  expect(checkout.id).toBe('checkout');
  expect(diagnostics.if).toContain("steps.checkout.outcome == 'success'");
  expect(steps?.indexOf(diagnostics)).toBeGreaterThan(steps?.indexOf(checkout) ?? Infinity);
});

test('the actionlint and zizmor versions match their frozen prek pins', () => {
  const pins = readFileSync(join(root, '.pre-commit-config.yaml'), 'utf8');
  const frozenVersion = (hook: string): string | undefined =>
    new RegExp(`# frozen: v([\\d.]+)\\n    hooks:\\n      - id: ${hook}\\n`, 'u').exec(pins)?.[1];
  const installer = readFileSync(join(root, 'scripts/install-actionlint.mjs'), 'utf8');
  const actionlintVersion = /const actionlintVersion = '([\d.]+)';/u.exec(installer)?.[1];
  const candidate: WorkflowJobs = parse(
    readFileSync(join(root, '.github/workflows/release-candidate.yaml'), 'utf8'),
  ).jobs;
  const zizmor = Object.values(candidate)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.uses?.startsWith('zizmorcore/zizmor-action@'));
  expect(actionlintVersion).toBe(frozenVersion('actionlint'));
  expect(zizmor?.with?.['version']).toBe(frozenVersion('zizmor'));
});

test('GITHUB_OUTPUT is written only through appendGithubOutput', () => {
  const allowed = [
    /appendGithubOutput\(\{ file: (?:env\.GITHUB_OUTPUT|output),/u,
    /[=:]\s*(?:process\.)?env(?:\.GITHUB_OUTPUT|\['GITHUB_OUTPUT'\])/u,
    /GITHUB_OUTPUT is not set/u,
  ];
  const scripts = readdirSync(join(root, 'scripts'))
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
    .filter((name) => name !== 'github-output.mjs')
    .map((name) => join(root, 'scripts', name));
  const workflows = readdirSync(join(root, '.github/workflows'))
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => join(root, '.github/workflows', name));
  const unexpected: string[] = [];
  for (const file of [...scripts, ...workflows]) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (line.includes('GITHUB_OUTPUT') && !allowed.some((pattern) => pattern.test(line))) {
          unexpected.push(`${file}:${index + 1}`);
        }
      });
  }
  expect(unexpected).toEqual([]);
  expect(allowed.some((pattern) => pattern.test('echo "tag=$TAG" >> "$GITHUB_OUTPUT"'))).toBe(
    false,
  );
  expect(allowed.some((pattern) => pattern.test('appendFileSync(process.env.GITHUB_OUTPUT,'))).toBe(
    false,
  );
});

interface ReleaseStep {
  name?: string;
  id?: string;
  'timeout-minutes'?: number;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface ReleaseJob {
  'timeout-minutes'?: number;
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  steps: ReleaseStep[];
}

const releaseOnly = "inputs.release-tag != ''";
const attestAction = pinnedAction('actions/attest');
const archivePath = '.test-results/release-candidate/permitio.tgz';
const sbomPath = '.test-results/release-candidate/sbom.cdx.json';
const sbomCheckName = "Check the SBOM against the candidate build's";
const registryStepName = 'Look the version up on npm and choose its dist-tag';
const verifyStepName = 'Verify the published archive and its attestation';
const candidateBytes = 'candidate archive bytes';
const candidateWorkflow = readFileSync(
  join(root, '.github/workflows/release-candidate.yaml'),
  'utf8',
);

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function releaseJob(text: string, name: string): ReleaseJob {
  const job = (parse(text) as { jobs: Record<string, ReleaseJob | undefined> }).jobs[name];
  if (!job) {
    throw new Error(`Cannot find release workflow job: ${name}`);
  }
  return job;
}

function releaseStep(job: ReleaseJob, name: string): ReleaseStep {
  const step = job.steps.find((candidate) => candidate.name === name);
  if (!step) {
    throw new Error(`Cannot find release workflow step: ${name}`);
  }
  return step;
}

test('the release workflow that attests and publishes runs only on published releases', () => {
  expect((parse(workflow) as { on: unknown }).on).toStrictEqual({
    release: { types: ['published'] },
  });
});

function latest24(file: string, job: string): string[] {
  const { jobs } = parse(readFileSync(join(root, '.github/workflows', file), 'utf8')) as {
    jobs: Record<string, { strategy?: { matrix?: { node?: string[] } } } | undefined>;
  };
  const nodes = jobs[job]?.strategy?.matrix?.node ?? [];
  return nodes.filter((version) => version.startsWith('24.') && version !== '24.0.0');
}

test('the publish job runs the Node 24 version of the packed-consumer matrix', () => {
  const setup = releaseStep(releaseJob(workflow, 'publish_node_sdk'), 'Setup Node.js');
  expect(latest24('release-candidate.yaml', 'packed-consumers')).toStrictEqual([
    setup.with?.['node-version'],
  ]);
});

test('the packed-consumer job tests the archive files and never a build of its own', () => {
  const { steps } = releaseJob(candidateWorkflow, 'packed-consumers');
  const verified = releaseStep({ steps }, 'Verify candidate bytes and source identity');
  const tested = releaseStep({ steps }, "Run the built-package tests on the archive's files");
  expect(steps.indexOf(verified)).toBeLessThan(steps.indexOf(tested));
  expect(tested.run?.trim().split('\n')).toStrictEqual([
    'test ! -e build',
    `tar -xzf ${archivePath} --strip-components=1 package/build`,
    'node scripts/run-tests.mjs module-imports',
  ]);
  expect(steps.filter((step) => /pnpm (run )?(build|test)/u.test(step.run ?? ''))).toEqual([]);
});

test('the release passes its tag and prerelease flag to the candidate', () => {
  const { jobs } = parse(workflow) as { jobs: Record<string, { uses?: string; with?: unknown }> };
  expect(jobs['candidate']?.uses).toBe('./.github/workflows/release-candidate.yaml');
  expect(jobs['candidate']?.with).toStrictEqual({
    'release-tag': '${{ github.event.release.tag_name }}',
    prerelease: '${{ github.event.release.prerelease }}',
  });
});

test('the candidate compares the tag with the reviewed version before it builds', () => {
  const build = releaseJob(candidateWorkflow, 'build-candidate');
  const check = releaseStep(build, 'Validate the reviewed release version');
  expect(check).toStrictEqual({
    name: 'Validate the reviewed release version',
    env: {
      RELEASE_TAG: '${{ inputs.release-tag }}',
      IS_PRERELEASE: '${{ inputs.prerelease }}',
    },
    run: 'node scripts/check-release-tag.mjs',
  });
  expect(build.steps.indexOf(check)).toBeLessThan(
    build.steps.indexOf(releaseStep(build, 'Build and pack the single candidate')),
  );
});

test('the candidate hands the archive and SBOM hashes and the version to its caller', () => {
  const build = releaseJob(candidateWorkflow, 'build-candidate');
  expect(build.outputs).toStrictEqual({
    sha256: '${{ steps.identity.outputs.sha256 }}',
    'sbom-sha256': '${{ steps.sbom.outputs.sha256 }}',
    version: '${{ steps.identity.outputs.version }}',
  });
  const { on } = parse(candidateWorkflow) as { on: { workflow_call: { outputs: unknown } } };
  expect(on.workflow_call.outputs).toStrictEqual({
    sha256: { value: '${{ jobs.build-candidate.outputs.sha256 }}' },
    'sbom-sha256': { value: '${{ jobs.build-candidate.outputs.sbom-sha256 }}' },
    version: { value: '${{ jobs.build-candidate.outputs.version }}' },
  });
});

test('the publish job rechecks the archive against the hash of the candidate build', () => {
  const job = releaseJob(workflow, 'publish_node_sdk');
  const name = 'Recheck archive hash, metadata and source identity';
  expect(releaseStep(job, name)).toStrictEqual({
    name,
    env: { EXPECTED_SHA256: '${{ needs.candidate.outputs.sha256 }}' },
    run:
      `node scripts/release-artifact.mjs --artifact ${archivePath} ` +
      '--identity .test-results/release-candidate/identity.json --sha256 "$EXPECTED_SHA256"',
  });
});

test('the publish job looks the version up first and publishes only when npm lacks it', () => {
  const job = releaseJob(workflow, 'publish_node_sdk');
  const lookup = releaseStep(job, registryStepName);
  expect(lookup).toStrictEqual({
    name: registryStepName,
    id: 'dist-tag',
    'timeout-minutes': 2,
    env: {
      RELEASE_VERSION: '${{ needs.candidate.outputs.version }}',
      IS_PRERELEASE: '${{ github.event.release.prerelease }}',
    },
    run: 'node scripts/npm-dist-tag.mjs',
  });
  const publish = releaseStep(job, 'Publish package to NPM');
  expect(job.steps.indexOf(lookup)).toBeLessThan(job.steps.indexOf(publish));
  // Without an answer the step is skipped, and the check after it finds no such version.
  expect(publish.if).toBe("steps.dist-tag.outputs.published == 'false'");
  // Only the publish step is skipped on a rerun: the published archive is always checked.
  const conditions = job.steps.filter((step) => step.if !== undefined).map((step) => step.name);
  expect(conditions).toStrictEqual(['Publish package to NPM']);
});

test('the publish job leaves time for npm to serve a version ten minutes late', () => {
  const job = releaseJob(workflow, 'publish_node_sdk');
  const limits = job.steps.map((step) => step['timeout-minutes'] ?? 0);
  expect(releaseStep(job, verifyStepName)['timeout-minutes']).toBeGreaterThanOrEqual(12);
  expect(job['timeout-minutes']).toBeGreaterThan(limits.reduce((sum, limit) => sum + limit, 0));
});

test('every release run shares one concurrency group so dist-tag reads cannot race', () => {
  expect((parse(workflow) as { concurrency: unknown }).concurrency).toStrictEqual({
    group: '${{ github.workflow }}',
    'cancel-in-progress': false,
  });
});

test('the publish job attests archive provenance and SBOM between recheck and publish', () => {
  const job = releaseJob(workflow, 'publish_node_sdk');
  const provenance = releaseStep(job, 'Attest the candidate archive provenance');
  const sbom = releaseStep(job, 'Attest the candidate archive SBOM');
  expect(provenance.uses).toBe(attestAction);
  expect(provenance.with).toStrictEqual({ 'subject-path': archivePath });
  expect(sbom.uses).toBe(attestAction);
  expect(sbom.with).toStrictEqual({ 'subject-path': archivePath, 'sbom-path': sbomPath });
  const checks = ['Recheck archive hash, metadata and source identity', sbomCheckName];
  const publish = job.steps.indexOf(releaseStep(job, 'Publish package to NPM'));
  for (const attest of [provenance, sbom]) {
    for (const check of checks) {
      expect(job.steps.indexOf(releaseStep(job, check))).toBeLessThan(job.steps.indexOf(attest));
    }
    expect(job.steps.indexOf(attest)).toBeLessThan(publish);
  }
});

const sbomBytes = '{"bomFormat":"CycloneDX"}';
test.each([
  ['the SBOM of the candidate build', sha256(sbomBytes), 0],
  ['another SBOM', sha256('{}'), 1],
  ['an SBOM whose hash the build did not give', '', 1],
])('the SBOM check of %s exits as it should', (_name, expected, status) => {
  const job = releaseJob(workflow, 'publish_node_sdk');
  expect(releaseStep(job, sbomCheckName).env).toStrictEqual({
    EXPECTED_SHA256: '${{ needs.candidate.outputs.sbom-sha256 }}',
  });
  const { cwd, run } = fixture();
  mkdirSync(join(cwd, '.test-results/release-candidate'), { recursive: true });
  writeFileSync(join(cwd, sbomPath), sbomBytes);
  const result = run(stepScript(sbomCheckName), { EXPECTED_SHA256: expected });
  expect(result.status, result.stderr).toBe(status);
  if (status !== 0) {
    expect(result.stderr).toContain('differs from the candidate build');
  }
});

test('attestation permissions are granted to the publish job only', () => {
  expect(releaseJob(workflow, 'publish_node_sdk').permissions).toStrictEqual({
    contents: 'read',
    checks: 'read',
    'id-token': 'write',
    attestations: 'write',
    'artifact-metadata': 'write',
  });
  expect(releaseJob(workflow, 'candidate').permissions).toStrictEqual({ contents: 'read' });
});

test('the candidate SBOM uses the pinned Trivy and is generated only for release builds', () => {
  const build = releaseJob(candidateWorkflow, 'build-candidate');
  const setup = releaseStep(build, 'Setup Trivy');
  const sbom = releaseStep(build, 'Generate the release SBOM');
  expect(setup.if).toBe(releaseOnly);
  expect(setup.uses).toBe(pinnedAction('aquasecurity/setup-trivy'));
  expect(setup.with).toStrictEqual({ version: 'v0.74.0', cache: false });
  expect(sbom.if).toBe(releaseOnly);
  expect(sbom.run).toContain('--format cyclonedx');
  expect(sbom.run).toContain(`--output ${sbomPath}`);
  expect(sbom.id).toBe('sbom');
  expect(sbom.run?.trimEnd().split('\n').at(-1)).toBe(
    `node scripts/release-sbom-output.mjs ${sbomPath}`,
  );
  const { steps } = build;
  expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(sbom));
  expect(steps.indexOf(sbom)).toBeLessThan(
    steps.indexOf(releaseStep(build, 'Save the exact candidate archive')),
  );
});

function runPublishedVerify(published: string, ghStatus: number) {
  const job = releaseJob(workflow, 'publish_node_sdk');
  const script = stepScript(verifyStepName);
  expect(job.steps.indexOf(releaseStep(job, verifyStepName))).toBeGreaterThan(
    job.steps.indexOf(releaseStep(job, 'Publish package to NPM')),
  );
  const { cwd, run, stub } = fixture();
  writeFileSync(join(cwd, 'published.tgz'), published);
  stub('npm', 'cp "$PUBLISHED_FIXTURE" "$4/permitio-${RELEASE_VERSION}.tgz"\n');
  stub('gh', `printf '%s\\n' "$@" > gh-args\nexit ${ghStatus}\n`);
  const result = run(script, {
    RELEASE_VERSION: manifest.version,
    EXPECTED_SHA256: sha256(candidateBytes),
    PUBLISHED_FIXTURE: join(cwd, 'published.tgz'),
    GH_TOKEN: 'token',
  });
  return { cwd, result };
}

test('the published archive must hash to the candidate before attestation is verified', () => {
  const { cwd, result } = runPublishedVerify('tampered archive bytes', 0);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('differs from the candidate');
  expect(existsSync(join(cwd, 'gh-args'))).toBe(false);
});

test('a matching published archive is verified against this repository attestation', () => {
  const { cwd, result } = runPublishedVerify(candidateBytes, 0);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(cwd, 'gh-args'), 'utf8')).toBe(
    [
      'attestation',
      'verify',
      `.test-results/published/permitio-${manifest.version}.tgz`,
      '--repo',
      'permitio/permit-node',
      '',
    ].join('\n'),
  );
});

test('an npm pack that fails for good stops the checks', () => {
  const { cwd, run, stub } = fixture();
  stub('npm', 'echo "npm error code EINTEGRITY" >&2\nexit 1\n');
  stub('gh', 'touch gh-ran\n');
  const result = run(stepScript(verifyStepName), {
    RELEASE_VERSION: manifest.version,
    EXPECTED_SHA256: sha256(candidateBytes),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Cannot download the published archive: npm pack failed');
  expect(result.stderr).toContain('EINTEGRITY');
  expect(existsSync(join(cwd, 'gh-ran'))).toBe(false);
});

test('a failed attestation verification fails the publish job', () => {
  const { result } = runPublishedVerify(candidateBytes, 1);
  expect(result.status).toBe(1);
});

function workflowStep(file: string, jobId: string, stepName: string) {
  const { jobs } = parse(readFileSync(join(root, '.github/workflows', file), 'utf8'));
  const step = jobs[jobId].steps.find((candidate: { name: string }) => candidate.name === stepName);
  if (!step) {
    throw new Error(`Cannot find step "${stepName}" in job ${jobId} of ${file}`);
  }
  return step;
}

test('the publish job accepts a tagged main commit that main has moved past', () => {
  expect(
    workflowStep(
      'node_sdk_publish.yaml',
      'publish_node_sdk',
      "Require the tagged commit's CI check to have passed",
    ),
  ).toStrictEqual({
    name: "Require the tagged commit's CI check to have passed",
    env: { GITHUB_TOKEN: '${{ github.token }}' },
    run: 'node scripts/check-commit-ci.mjs',
  });
});

test('the release job publishes the dist-tag its notice reads', () => {
  const { jobs } = parse(workflow);
  expect(jobs.publish_node_sdk.outputs).toStrictEqual({
    'dist-tag': '${{ steps.dist-tag.outputs.tag }}',
  });
});
