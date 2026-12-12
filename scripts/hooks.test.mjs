import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';

import { installHooks } from '#scripts/hooks.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const sharedConfig = (cwd) => git(cwd, 'config', '--local', '--list').split('\n').toSorted();
const gitDir = (cwd) => git(cwd, 'rev-parse', '--absolute-git-dir');
const hooksPath = (cwd) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks');

function temporaryRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'permit hooks ')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function repository(path) {
  mkdirSync(path);
  git(path, 'init', '--quiet');
  git(path, 'config', 'user.email', 'test@example.invalid');
  git(path, 'config', 'user.name', 'Hook test');
  writeFileSync(join(path, 'README.md'), 'Hook fixture\n');
  git(path, 'add', 'README.md');
  git(path, 'commit', '--quiet', '-m', 'Create fixture');
  return path;
}

function fixture(sharedPath) {
  const root = temporaryRoot();
  const primary = repository(join(root, 'primary'));
  const sibling = join(root, 'sibling');
  git(primary, 'worktree', 'add', '--quiet', '--detach', sibling);
  if (sharedPath !== 'unset') {
    const path = sharedPath === 'relative' ? '.husky' : join(root, 'shared hooks');
    git(primary, 'config', '--local', 'core.hooksPath', path);
  }
  const hooks = new Map();
  const directories = new Set([join(gitDir(primary), 'hooks')]);
  for (const cwd of [primary, sibling]) {
    directories.add(hooksPath(cwd));
  }
  for (const directory of directories) {
    mkdirSync(directory, { recursive: true });
    const file = join(directory, 'pre-commit');
    const text = '#!/bin/sh\nprintf shared > shared-hook-ran\n';
    writeFileSync(file, text, { mode: 0o755 });
    hooks.set(file, { text, names: readdirSync(directory).sort() });
  }
  return { primary, sibling, hooks };
}

/** Bare clone whose shared config sets core.bare=true, with two linked worktrees. */
function bareFixture() {
  const root = temporaryRoot();
  const common = join(root, 'repository.git');
  git(root, 'clone', '--quiet', '--bare', repository(join(root, 'seed')), common);
  const first = join(root, 'first');
  const second = join(root, 'second');
  git(common, 'worktree', 'add', '--quiet', '--detach', first);
  git(common, 'worktree', 'add', '--quiet', '--detach', second);
  git(first, 'config', 'user.email', 'test@example.invalid');
  git(first, 'config', 'user.name', 'Hook test');
  return { common, first, second };
}

function configureHook(cwd) {
  writeFileSync(
    join(cwd, 'hook-fixture.cjs'),
    "require('node:fs').writeFileSync('hook-ran', 'yes');",
  );
  const command = `${JSON.stringify(process.execPath)} hook-fixture.cjs`;
  writeFileSync(
    join(cwd, '.pre-commit-config.yaml'),
    `repos:
  - repo: local
    hooks:
      - id: fixture
        name: Hook fixture
        language: system
        entry: ${JSON.stringify(command)}
        pass_filenames: false
        always_run: true
`,
  );
  git(cwd, 'add', '.pre-commit-config.yaml', 'hook-fixture.cjs');
}

function expectInstalledHookRuns(cwd, message) {
  writeFileSync(join(cwd, 'hook-ran'), 'not yet');
  git(cwd, 'commit', '--quiet', '--allow-empty', '-m', message);
  expect(readFileSync(join(cwd, 'hook-ran'), 'utf8')).toBe('yes');
}

function runInstaller(cwd) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./hooks.mjs', import.meta.url))],
    { cwd, encoding: 'utf8' },
  );
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return result;
}

for (const target of ['primary', 'sibling']) {
  test.each(['unset', 'relative', 'absolute'])(
    `isolates ${target} installation from shared %s hooks, including repeated commits`,
    (sharedPath) => {
      const state = fixture(sharedPath);
      const cwd = state[target];
      const other = state[target === 'primary' ? 'sibling' : 'primary'];
      const expectedShared = [
        ...sharedConfig(state.primary),
        'extensions.worktreeconfig=true',
      ].toSorted();
      const otherHooks = hooksPath(other);
      configureHook(cwd);
      for (let iteration = 0; iteration < 2; iteration += 1) {
        installHooks(cwd);
        expect(sharedConfig(state.primary)).toEqual(expectedShared);
        expect(hooksPath(other)).toBe(otherHooks);
        for (const [file, original] of state.hooks) {
          expect(readFileSync(file, 'utf8')).toBe(original.text);
          expect(readdirSync(dirname(file)).sort()).toEqual(original.names);
        }
        expectInstalledHookRuns(cwd, `Run hook ${iteration}`);
        expect(existsSync(join(cwd, 'shared-hook-ran'))).toBe(false);
      }
      git(other, 'commit', '--quiet', '--allow-empty', '-m', 'Keep existing hook');
      expect(readFileSync(join(other, 'shared-hook-ran'), 'utf8')).toBe('shared');
    },
  );
}

test('leaves configuration and existing hooks intact when shim installation fails', () => {
  const state = fixture('relative');
  const primaryGitDir = gitDir(state.primary);
  const before = git(state.primary, 'config', '--local', '--list');
  writeFileSync(join(primaryGitDir, 'permit-hooks'), 'Owned obstruction, not a directory');
  const result = runInstaller(state.primary);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('permit-hooks');
  expect(git(state.primary, 'config', '--local', '--list')).toBe(before);
  expect(existsSync(join(primaryGitDir, 'config.worktree'))).toBe(false);
  for (const [file, original] of state.hooks) {
    expect(readFileSync(file, 'utf8')).toBe(original.text);
    expect(readdirSync(dirname(file)).sort()).toEqual(original.names);
  }
});

const sharedWorktreeLayouts = {
  'core.bare=true in a bare clone': () => {
    const state = bareFixture();
    return { ...state, cwd: state.first, sibling: state.second, setting: 'core.bare=true' };
  },
  'core.worktree in a relocated checkout': () => {
    const state = fixture('unset');
    git(state.primary, 'config', '--local', 'core.worktree', state.primary);
    return {
      common: gitDir(state.primary),
      cwd: state.primary,
      sibling: state.sibling,
      setting: `core.worktree=${state.primary}`,
    };
  },
};

test.each(Object.keys(sharedWorktreeLayouts))(
  'refuses without changes when the shared config sets %s',
  (layout) => {
    const { common, cwd, sibling, setting } = sharedWorktreeLayouts[layout]();
    const configFile = join(common, 'config');
    const before = readFileSync(configFile, 'utf8');
    const siblingHooks = hooksPath(sibling);
    const result = runInstaller(cwd);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${configFile} sets ${setting}`);
    expect(result.stderr).toContain(`to ${join(common, 'config.worktree')}`);
    expect(result.stderr).toContain('git-worktree(1)');
    expect(readFileSync(configFile, 'utf8')).toBe(before);
    expect(existsSync(join(gitDir(cwd), 'permit-hooks'))).toBe(false);
    expect(existsSync(join(common, 'config.worktree'))).toBe(false);
    for (const checkout of [cwd, sibling]) {
      git(checkout, 'status', '--porcelain');
      expect(git(checkout, 'rev-parse', '--show-toplevel')).toBe(checkout);
    }
    expect(hooksPath(sibling)).toBe(siblingHooks);
  },
);

test('installs once core.bare=true moves to the main worktree config as Git documents', () => {
  const state = bareFixture();
  git(state.first, 'config', '--file', join(state.common, 'config.worktree'), 'core.bare', 'true');
  git(state.first, 'config', '--file', join(state.common, 'config'), '--unset', 'core.bare');
  const expectedShared = [...sharedConfig(state.first), 'extensions.worktreeconfig=true'];
  const secondHooks = hooksPath(state.second);
  configureHook(state.first);
  installHooks(state.first);
  expect(sharedConfig(state.first)).toEqual(expectedShared.toSorted());
  expect(git(state.common, 'rev-parse', '--is-bare-repository')).toBe('true');
  for (const checkout of [state.first, state.second]) {
    git(checkout, 'status', '--porcelain');
    expect(git(checkout, 'rev-parse', '--show-toplevel')).toBe(checkout);
  }
  expect(hooksPath(state.second)).toBe(secondHooks);
  expectInstalledHookRuns(state.first, 'Run hook after migration');
});

test('installs without changing a shared config that already enables per-worktree config', () => {
  const checkout = repository(join(temporaryRoot(), 'checkout'));
  git(checkout, 'config', '--local', 'core.worktree', checkout);
  git(checkout, 'config', '--local', 'extensions.worktreeConfig', 'true');
  const before = git(checkout, 'config', '--local', '--list');
  configureHook(checkout);
  installHooks(checkout);
  expect(git(checkout, 'config', '--local', '--list')).toBe(before);
  expectInstalledHookRuns(checkout, 'Run hook with existing extension');
});
