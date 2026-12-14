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
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';

import { expect, onTestFinished, test } from 'vitest';
import { parse, stringify } from 'yaml';

const root = process.cwd();
const workflow = readFileSync(join(root, '.github/workflows/node_sdk_publish.yaml'), 'utf8');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function stepScript(name: string): string {
  const step = workflow.split(`      - name: ${name}\n`)[1]?.split('\n      - name: ')[0];
  const script = step?.split('        run: |\n')[1];
  if (!script) {
    throw new Error(`Cannot find the run block for release workflow step: ${name}`);
  }
  return script.replace(/^ {10}/gm, '');
}

const bumpScript = 'node scripts/set-release-version.mjs';
const publishScript = stepScript('Publish package to NPM');

function fixture(version = manifest.version) {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-release-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  mkdirSync(join(cwd, 'scripts'));
  for (const file of [
    'set-release-version.mjs',
    'check-release-tag.mjs',
    'npm-dist-tag.mjs',
    'github-output.mjs',
    'package.json',
  ]) {
    copyFileSync(join(root, 'scripts', file), join(cwd, 'scripts', file));
  }
  symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir');
  writeFileSync(
    join(cwd, 'scripts/audit-dependencies.mjs'),
    'process.exitCode = Number(process.env.AUDIT_STATUS ?? 0);',
  );
  writeFileSync(
    join(bin, 'standard-version'),
    '#!/bin/bash\nset -euo pipefail\ntouch lifecycle-ran\nexit 73\n',
    { mode: 0o755 },
  );
  const pkg = {
    ...manifest,
    version,
    scripts: {
      ...manifest.scripts,
      version: 'standard-version',
      preversion: 'standard-version',
      postversion: 'standard-version',
    },
  };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
  writeFileSync(join(cwd, 'pnpm-lock.yaml'), lockfile);
  const env = {
    ...process.env,
    NODE_PATH: join(root, 'node_modules'),
    PATH: bin + delimiter + process.env['PATH'],
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false',
  };
  const git = spawnSync('git', ['init', '--quiet'], { cwd, env, encoding: 'utf8' });
  expect(git.status, git.stderr).toBe(0);
  const gitHead = readFileSync(join(cwd, '.git/HEAD'), 'utf8');
  return {
    cwd,
    pkg,
    run(script: string, variables: NodeJS.ProcessEnv) {
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd,
        env: { ...env, ...variables },
        encoding: 'utf8',
      });
    },
    stubNpm(script: string) {
      writeFileSync(join(bin, 'npm'), '#!/bin/bash\nset -euo pipefail\n' + script, {
        mode: 0o755,
      });
    },
    readPackage() {
      return JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    },
    assertUnchangedState() {
      expect(existsSync(join(cwd, 'lifecycle-ran'))).toBe(false);
      expect(existsSync(join(cwd, 'package-lock.json'))).toBe(false);
      expect(readFileSync(join(cwd, 'pnpm-lock.yaml'), 'utf8')).toBe(lockfile);
      expect(readFileSync(join(cwd, '.git/HEAD'), 'utf8')).toBe(gitHead);
      expect(readdirSync(join(cwd, '.git/refs/heads'))).toStrictEqual([]);
      expect(readdirSync(join(cwd, '.git/refs/tags'))).toStrictEqual([]);
    },
  };
}

for (const [tag, version] of [
  ['v2.7.7', '2.7.7'],
  ['2.7.7', '2.7.7'],
  ['v2.7.7-rc', '2.7.7-rc'],
  ['2.7.7-rc.1', '2.7.7-rc.1'],
  [manifest.version, manifest.version],
  [`v${manifest.version}`, manifest.version],
  ['v2.7.7+build.1', '2.7.7'],
  ['2.7.7-rc.1+build.1', '2.7.7-rc.1'],
]) {
  test(`release bump normalizes ${tag} and permits reruns`, () => {
    const f = fixture(version);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = f.run(bumpScript, {
        RELEASE_TAG: tag,
        IS_PRERELEASE: String(version.includes('-')),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(f.readPackage()).toStrictEqual({ ...f.pkg, version });
      f.assertUnchangedState();
    }
  });
}

for (const tag of [
  '',
  'minor',
  'patch',
  'major',
  'prepatch',
  'preminor',
  'premajor',
  'prerelease',
  'from-git',
  'release-2.7.7',
  'vv2.7.7',
  '2.7.7-01',
  '2.7',
  'v2.7.7$(touch${IFS}injected)',
  'v2.7.7`touch${IFS}injected`',
]) {
  test(`release bump rejects ${JSON.stringify(tag)} before changing the manifest`, () => {
    const f = fixture();
    const before = readFileSync(join(f.cwd, 'package.json'), 'utf8');
    const result = f.run(bumpScript, { RELEASE_TAG: tag });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/not a valid semantic version/);
    expect(readFileSync(join(f.cwd, 'package.json'), 'utf8')).toBe(before);
    expect(existsSync(join(f.cwd, 'injected'))).toBe(false);
    f.assertUnchangedState();
  });
}

test('the legacy version command cannot replace a reviewed package version', () => {
  const f = fixture();
  f.stubNpm('touch npm-ran\n');
  const before = readFileSync(join(f.cwd, 'package.json'), 'utf8');
  const result = f.run(bumpScript, { RELEASE_TAG: 'v9.9.9', IS_PRERELEASE: 'false' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('match the committed package version');
  expect(existsSync(join(f.cwd, 'npm-ran'))).toBe(false);
  expect(readFileSync(join(f.cwd, 'package.json'), 'utf8')).toBe(before);
  f.assertUnchangedState();
});

test('the legacy version command cannot bypass prerelease consistency', () => {
  const f = fixture();
  f.stubNpm('touch npm-ran\n');
  const result = f.run(bumpScript, { RELEASE_TAG: `v${manifest.version}`, IS_PRERELEASE: 'true' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('prerelease setting');
  expect(existsSync(join(f.cwd, 'npm-ran'))).toBe(false);
  f.assertUnchangedState();
});

test('release bump propagates npm failure', () => {
  const f = fixture();
  f.stubNpm('exit 42\n');
  const result = f.run(bumpScript, { RELEASE_TAG: `v${manifest.version}`, IS_PRERELEASE: 'false' });
  expect(result.status, result.stderr).toBe(42);
  expect(f.readPackage()).toStrictEqual(f.pkg);
});

test('release bump catches an npm success that leaves the wrong version', () => {
  const f = fixture();
  f.stubNpm(
    `node <<'NODE'
const fs = require('fs');
const p = require('./package.json');
p.version = '0.0.0';
fs.writeFileSync('package.json', JSON.stringify(p));
NODE`,
  );
  const result = f.run(bumpScript, { RELEASE_TAG: `v${manifest.version}`, IS_PRERELEASE: 'false' });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toMatch(/Version mismatch/);
});

test('release bump detects npm corruption of unrelated package metadata', () => {
  const f = fixture();
  f.stubNpm(
    `node <<'NODE'
const fs = require('fs');
const p = require('./package.json');
p.scripts.version = 'corrupted';
fs.writeFileSync('package.json', JSON.stringify(p));
NODE`,
  );
  const result = f.run(bumpScript, { RELEASE_TAG: `v${manifest.version}`, IS_PRERELEASE: 'false' });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toMatch(/changed package metadata/);
});

test('the publish job runs only after the candidate succeeded', () => {
  const { jobs } = parse(workflow) as {
    jobs: Record<string, { needs?: unknown; if?: string; environment?: unknown }>;
  };
  expect(jobs['publish_node_sdk']?.needs).toBe('candidate');
  // No status function in the condition, so a failed, cancelled or skipped candidate skips it.
  expect(jobs['publish_node_sdk']?.if).toBe("github.repository == 'permitio/permit-node'");
  expect(jobs['publish_node_sdk']?.environment).toBe('production');
});

for (const distTag of ['latest', 'latest-2', 'rc']) {
  for (const status of [0, 42]) {
    test(`publish uses the chosen dist-tag ${distTag} and propagates exit ${status}`, () => {
      const f = fixture();
      f.stubNpm(`printf '%s\\n' "$@" > publish-args\nexit ${status}\n`);
      const result = f.run(publishScript, { DIST_TAG: distTag });
      expect(result.status, result.stderr).toBe(status);
      expect(readFileSync(join(f.cwd, 'publish-args'), 'utf8').trim().split('\n')).toStrictEqual([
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
  const f = fixture();
  f.stubNpm('touch published\n');
  const result = f.run(publishScript, { DIST_TAG: '' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('No npm dist-tag was chosen');
  expect(existsSync(join(f.cwd, 'published'))).toBe(false);
});

for (const distTag of ['next', 'latest-x', 'latest-2.1', 'Latest']) {
  test(`publish refuses an unknown dist-tag ${distTag} without publishing`, () => {
    const f = fixture();
    f.stubNpm('touch published\n');
    const result = f.run(publishScript, { DIST_TAG: distTag });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown npm dist-tag');
    expect(existsSync(join(f.cwd, 'published'))).toBe(false);
  });
}

test('always() stays only on cleanup, state preservation and aggregate jobs', () => {
  const found: string[] = [];
  const directory = join(root, '.github/workflows');
  for (const file of readdirSync(directory)) {
    const jobs = parse(readFileSync(join(directory, file), 'utf8')).jobs ?? {};
    for (const [id, job] of Object.entries<{
      if?: string;
      steps?: { name: string; if?: string }[];
    }>(jobs)) {
      if (String(job.if ?? '').includes('always()')) found.push(`${file}:${id}`);
      for (const step of job.steps ?? []) {
        if (String(step.if ?? '').includes('always()')) found.push(`${file}:${id}/${step.name}`);
      }
    }
  }
  expect(found.sort()).toEqual(
    ['ci.yaml:CI', 'ci.yaml:cleanup', 'release-candidate.yaml:candidate-ready'].sort(),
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

type PrekRepo = { repo: string; hooks: { id: string; name: string }[] };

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
    const block = source.split(`  ${job}:\n`)[1];
    expect(block).toContain('    if: always()');
    expect(block).toContain('GATE_RESULTS: ${{ toJSON(needs) }}');
    expect(block).toContain('node scripts/check-release-gates.mjs');
  }
  expect(workflow).not.toContain('pnpm pack');
  expect(workflow).not.toContain('pnpm build');
  expect(workflow).not.toContain('pnpm install');
});

type WorkflowStep = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};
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
  expect(step?.uses).toBe(
    'actions/dependency-review-action@bbc44d14a204704ccc493733616cd1e93a0321ec',
  );
  expect(ci).toContain(
    'actions/dependency-review-action@bbc44d14a204704ccc493733616cd1e93a0321ec # v5.0.1',
  );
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
    .filter((name) => name.endsWith('.yaml'))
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

type ReleaseStep = {
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type ReleaseJob = { permissions?: Record<string, string>; steps: ReleaseStep[] };

const releaseOnly = "inputs.release-tag != ''";
const attestAction = 'actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6';
const archivePath = '.test-results/release-candidate/permitio.tgz';
const sbomPath = '.test-results/release-candidate/sbom.cdx.json';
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
  const recheck = job.steps.indexOf(
    releaseStep(job, 'Recheck archive hash, metadata and source identity'),
  );
  const publish = job.steps.indexOf(releaseStep(job, 'Publish package to NPM'));
  for (const attest of [provenance, sbom]) {
    expect(recheck).toBeLessThan(job.steps.indexOf(attest));
    expect(job.steps.indexOf(attest)).toBeLessThan(publish);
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
  expect(setup.uses).toBe('aquasecurity/setup-trivy@81e514348e19b6112ce2a7e3ecbafe19c1e1f567');
  expect(setup.with).toStrictEqual({ version: 'v0.74.0', cache: false });
  expect(sbom.if).toBe(releaseOnly);
  expect(sbom.run).toContain('--format cyclonedx');
  expect(sbom.run).toContain(`--output ${sbomPath}`);
  const steps = build.steps;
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
  const f = fixture();
  writeFileSync(join(f.cwd, 'published.tgz'), published);
  f.stubNpm('cp "$PUBLISHED_FIXTURE" "$4/permitio-${RELEASE_VERSION}.tgz"\n');
  writeFileSync(
    join(f.cwd, 'bin', 'gh'),
    `#!/bin/bash\nset -euo pipefail\nprintf '%s\\n' "$@" > gh-args\nexit ${ghStatus}\n`,
    { mode: 0o755 },
  );
  const result = f.run(script, {
    RELEASE_VERSION: manifest.version,
    EXPECTED_SHA256: sha256(candidateBytes),
    PUBLISHED_FIXTURE: join(f.cwd, 'published.tgz'),
    GH_TOKEN: 'token',
  });
  return { f, result };
}

test('the published archive must hash to the candidate before attestation is verified', () => {
  const { f, result } = runPublishedVerify('tampered archive bytes', 0);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('differs from the candidate');
  expect(existsSync(join(f.cwd, 'gh-args'))).toBe(false);
});

test('a matching published archive is verified against this repository attestation', () => {
  const { f, result } = runPublishedVerify(candidateBytes, 0);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(f.cwd, 'gh-args'), 'utf8')).toBe(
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

/**
 * Runs a notify step with its declared environment, plus the given values, and a stub `node` in
 * place of the notifier. The stub records the arguments and the R&D notice fields it receives.
 * The notifier's own behavior is tested with the notifier.
 */
function runNotifyStep(
  step: { run: string; env?: Record<string, string> },
  env: Record<string, string>,
): Record<string, string> {
  const cwd = mkdtempSync(join(tmpdir(), 'permit-notify-'));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'bin');
  mkdirSync(bin);
  const record = join(cwd, 'notifier-record');
  writeFileSync(
    join(bin, 'node'),
    [
      '#!/bin/bash',
      'set -euo pipefail',
      'printf "args=%s\\nnotice=%s\\nsubject=%s\\nresult=%s\\ndetails=%s\\n" "$*" \\',
      '  "$SLACK_NOTICE" "$SUBJECT" "$RESULT" "$DETAILS" > "$NOTIFIER_RECORD"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const result = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', step.run], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: bin + delimiter + process.env['PATH'],
      NOTIFIER_RECORD: record,
      ...step.env,
      ...env,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  const lines = readFileSync(record, 'utf8').trimEnd().split('\n');
  return Object.fromEntries(
    lines.map((line) => {
      const separator = line.indexOf('=');
      return [line.slice(0, separator), line.slice(separator + 1)];
    }),
  );
}

const notifyRelease = () =>
  workflowStep('node_sdk_publish.yaml', 'notify-slack', 'Post the release result');
const publishedRelease = {
  RELEASE_TAG: 'v3.0.0',
  RELEASE_VERSION: '3.0.0',
  CANDIDATE_RESULT: 'success',
  PUBLISH_RESULT: 'success',
  DIST_TAG: 'latest',
};

test('a published release posts success with its npm dist-tag and package page', () => {
  expect(runNotifyStep(notifyRelease(), publishedRelease)).toMatchObject({
    args: 'scripts/slack-notify.ts',
    notice: 'rnd',
    subject: 'release 3.0.0',
    result: 'success',
    details: 'npm dist-tag latest, https://www.npmjs.com/package/permitio/v/3.0.0',
  });
});

test('a prerelease posts its own dist-tag and version page', () => {
  const fields = runNotifyStep(notifyRelease(), {
    ...publishedRelease,
    RELEASE_TAG: 'v3.0.0-rc.1',
    RELEASE_VERSION: '3.0.0-rc.1',
    DIST_TAG: 'rc',
  });
  expect(fields).toMatchObject({
    subject: 'release 3.0.0-rc.1',
    result: 'success',
    details: 'npm dist-tag rc, https://www.npmjs.com/package/permitio/v/3.0.0-rc.1',
  });
});

test('a candidate that failed before producing a version names the release tag', () => {
  const fields = runNotifyStep(notifyRelease(), {
    RELEASE_TAG: 'v3.0.0',
    RELEASE_VERSION: '',
    CANDIDATE_RESULT: 'failure',
    PUBLISH_RESULT: 'skipped',
    DIST_TAG: '',
  });
  expect(fields).toMatchObject({
    subject: 'release v3.0.0',
    result: 'failure',
    details: 'the candidate job did not succeed: candidate failure, publish skipped',
  });
});

test.each([
  ['success', 'failure', 'publish'],
  ['success', 'skipped', 'publish'],
  ['success', 'cancelled', 'publish'],
  ['failure', 'skipped', 'candidate'],
  ['cancelled', 'skipped', 'candidate'],
])(
  'candidate %s and publish %s fail the release and name the %s job',
  (candidate, publish, job) => {
    expect(
      runNotifyStep(notifyRelease(), {
        ...publishedRelease,
        CANDIDATE_RESULT: candidate,
        PUBLISH_RESULT: publish,
      }),
    ).toMatchObject({
      subject: 'release 3.0.0',
      result: 'failure',
      details: `the ${job} job did not succeed: candidate ${candidate}, publish ${publish}`,
    });
  },
);

test('only the release notification job reads the Slack webhook secret', () => {
  const workflow = readFileSync(join(root, '.github/workflows/node_sdk_publish.yaml'), 'utf8');
  const { jobs } = parse(workflow);
  const readers = Object.entries(jobs)
    .filter(([, job]) => JSON.stringify(job).includes('secrets.SLACK_WEBHOOK_URL'))
    .map(([id]) => id);
  expect(readers).toStrictEqual(['notify-slack']);
  expect(jobs['notify-slack'].needs).toStrictEqual(['candidate', 'publish_node_sdk']);
  expect(jobs['notify-slack'].if).toBe(
    "${{ !cancelled() && github.repository == 'permitio/permit-node' }}",
  );
});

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

const notifyReference = () =>
  workflowStep('reference-pages.yaml', 'notify-slack', 'Post the reference publication result');
const publishedReference = {
  COMMIT: '0123456789abcdef0123456789abcdef01234567',
  GUARD_RESULT: 'success',
  BUILD_RESULT: 'success',
  DEPLOY_RESULT: 'success',
};

test('a published reference posts success with the short commit', () => {
  expect(runNotifyStep(notifyReference(), publishedReference)).toMatchObject({
    notice: 'rnd',
    subject: 'reference pages 0123456',
    result: 'success',
    details: 'guard success, build success, deploy success',
  });
});

test('a failed reference deploy posts failure with each job result', () => {
  expect(
    runNotifyStep(notifyReference(), { ...publishedReference, DEPLOY_RESULT: 'failure' }),
  ).toMatchObject({
    subject: 'reference pages 0123456',
    result: 'failure',
    details: 'guard success, build success, deploy failure',
  });
});

type StepRecord = {
  name?: string;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
};

type JobRecord = {
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: StepRecord[];
};

const notifyJobs: [file: string, jobId: string, stepName: string][] = [
  ['node_sdk_publish.yaml', 'notify-slack', 'Post the release result'],
  ['reference-pages.yaml', 'notify-slack', 'Post the reference publication result'],
  ['api-contract-drift.yaml', 'notify-failure', 'Post the contract drift failure'],
];

function notifyJob(file: string, jobId: string): JobRecord {
  const { jobs } = parse(readFileSync(join(root, '.github/workflows', file), 'utf8'));
  return jobs[jobId];
}

test.each(notifyJobs)(
  '%s %s notifies from a read-only checkout without credentials on Node 24.24.0',
  (file, jobId, stepName) => {
    const { permissions, steps } = notifyJob(file, jobId);
    const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'));
    const setup = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node@'));
    const notify = steps.findIndex((step) => step.name === stepName);

    expect(permissions).toStrictEqual({ contents: 'read' });
    expect(steps[checkout]?.with?.['persist-credentials']).toBe(false);
    expect(steps[setup]?.with?.['node-version']).toBe('24.24.0');
    expect(checkout).toBeLessThan(setup);
    expect(setup).toBeLessThan(notify);
    expect(steps[notify]?.run).toContain('node scripts/slack-notify.ts');
  },
);

test.each(notifyJobs)(
  '%s %s gives the Slack webhook only to its post step',
  (file, jobId, stepName) => {
    const job = notifyJob(file, jobId);
    const readers = job.steps
      .filter((step) => JSON.stringify(step).includes('secrets.SLACK_WEBHOOK_URL'))
      .map((step) => step.name);

    expect(JSON.stringify(job.env ?? {})).not.toContain('SLACK_WEBHOOK_URL');
    expect(readers).toStrictEqual([stepName]);
    expect(job.steps.find((step) => step.name === stepName)?.env?.['SLACK_WEBHOOK_URL']).toBe(
      '${{ secrets.SLACK_WEBHOOK_URL }}',
    );
  },
);
