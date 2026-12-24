import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = parse(readFileSync(join(root, '.github/dependabot.yml'), 'utf8'));
const skill = '/skills/permit-node-3-migration';

/**
 * Finds the one Dependabot update entry for an ecosystem and directory.
 *
 * @param {string} ecosystem The `package-ecosystem` value.
 * @param {string} directory The entry's `directory`, rooted at the repository.
 * @returns {Record<string, any>} The parsed update entry.
 * @throws {Error} When no entry, or more than one, matches.
 */
function entry(ecosystem, directory) {
  const matches = config.updates.filter(
    (update) => update['package-ecosystem'] === ecosystem && update.directory === directory,
  );
  if (matches.length !== 1) {
    throw new Error(`expected one ${ecosystem} entry for ${directory}, found ${matches.length}`);
  }
  return matches[0];
}

/**
 * Tests a dependency name against a Dependabot group pattern, where `*` matches any characters.
 *
 * @param {string} pattern A `patterns` or `exclude-patterns` item.
 * @param {string} name The dependency name.
 * @returns {boolean} Whether the whole name matches.
 */
function matchesPattern(pattern, name) {
  const escaped = pattern.replaceAll(/[.+?^${}()|[\]\\/]/gu, String.raw`\$&`);
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`, 'u').test(name);
}

/**
 * Names the group Dependabot puts an update in, following its documented rule: the first group,
 * in file order, whose `applies-to`, `dependency-type`, `update-types` and patterns all match.
 * `applies-to` defaults to version updates.
 *
 * @param {Record<string, any>} update A parsed update entry.
 * @param {{ name: string, update: 'major' | 'minor' | 'patch',
 *   type?: 'production' | 'development', security?: boolean }} dependency The proposed update.
 * @returns {string | undefined} The group name, or undefined when the update opens its own pull
 *   request.
 */
function groupFor(update, { name, update: level, type = 'production', security = false }) {
  const kind = security ? 'security-updates' : 'version-updates';
  const match = Object.entries(update.groups ?? {}).find(
    ([, rule]) =>
      (rule['applies-to'] ?? 'version-updates') === kind &&
      (!rule['dependency-type'] || rule['dependency-type'] === type) &&
      (!rule['update-types'] || rule['update-types'].includes(level)) &&
      rule.patterns.some((pattern) => matchesPattern(pattern, name)) &&
      !(rule['exclude-patterns'] ?? []).some((pattern) => matchesPattern(pattern, name)),
  );
  return match?.[0];
}

/**
 * Tells whether an entry's `ignore` conditions leave out a version update.
 *
 * @param {Record<string, any>} update A parsed update entry.
 * @param {string} name The dependency name.
 * @param {'major' | 'minor' | 'patch'} level The proposed update.
 * @returns {boolean} Whether Dependabot never proposes it.
 */
function ignored(update, name, level) {
  return (update.ignore ?? []).some(
    (condition) =>
      matchesPattern(condition['dependency-name'], name) &&
      (condition['update-types'] ?? [`version-update:semver-${level}`]).includes(
        `version-update:semver-${level}`,
      ),
  );
}

/**
 * Reads the versions that a package.json pins.
 *
 * @param {string} path The manifest's path from the repository root.
 * @returns {Record<string, string>} Every direct dependency and its version.
 */
function pins(path) {
  const manifest = JSON.parse(readFileSync(join(root, path), 'utf8'));
  return { ...manifest.dependencies, ...manifest.devDependencies };
}

/**
 * Reads the major version that a package.json pins a dependency to.
 *
 * @param {string} path The manifest's path from the repository root.
 * @param {string} name The dependency name.
 * @returns {string} The major version.
 */
function pinnedMajor(path, name) {
  return pins(path)[name].split('.')[0];
}

test('every pnpm install root has a weekly npm entry with the cooldown', () => {
  const workspaces = execFileSync('git', ['ls-files', '-z', '--', '*pnpm-workspace.yaml'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  const installRoots = workspaces.map((path) => {
    const directory = dirname(path);
    return directory === '.' ? '/' : `/${directory}`;
  });
  expect(installRoots).toContain(skill);

  const npm = config.updates.filter((update) => update['package-ecosystem'] === 'npm');
  expect(npm.map((update) => update.directory).toSorted()).toEqual(installRoots.toSorted());
  for (const update of npm) {
    expect(existsSync(join(root, update.directory, 'package.json')), update.directory).toBe(true);
    expect(update, update.directory).toMatchObject({
      'versioning-strategy': 'increase',
      schedule: { interval: 'weekly' },
      cooldown: { 'default-days': 7, 'semver-major-days': 14 },
    });
  }
});

test('the actions update weekly, and only those of permitio/actions without a cooldown', () => {
  const actions = entry('github-actions', '/');
  expect(actions.schedule).toEqual({ interval: 'weekly' });
  const { exclude, ...cooldown } = actions.cooldown;
  expect(cooldown).toEqual({ 'default-days': 7 });
  const uses = readdirSync(join(root, '.github/workflows')).flatMap((file) =>
    Array.from(
      readFileSync(join(root, '.github/workflows', file), 'utf8').matchAll(
        /^\s*(?:- )?uses: (?<action>[\w-]+\/[\w./-]+)@/gmu,
      ),
      (match) => match.groups.action,
    ),
  );
  const immediate = uses.filter((name) => exclude.some((pattern) => matchesPattern(pattern, name)));
  expect([...new Set(immediate)]).toEqual(['permitio/actions/slack-notify']);
});

test('tooling updates group ahead of the runtime and development groups', () => {
  const npm = entry('npm', '/');
  const tooling = ['typescript', 'oxlint', 'oxfmt', 'vitest', '@vitest/coverage-v8', '@j178/prek'];
  for (const name of tooling) {
    for (const level of ['minor', 'patch']) {
      expect(groupFor(npm, { name, update: level, type: 'development' }), name).toBe('tooling');
    }
  }
  expect(groupFor(npm, { name: 'axios', update: 'patch' })).toBe('runtime-dependencies');
  expect(groupFor(npm, { name: 'esbuild', update: 'minor', type: 'development' })).toBe(
    'development-dependencies',
  );

  const declared = Object.keys(pins('package.json'));
  for (const pattern of npm.groups.tooling.patterns.filter((name) => !name.includes('*'))) {
    expect(declared, `tooling pattern ${pattern} names no declared dependency`).toContain(pattern);
  }
});

test('the root entry leaves out the workspace package that pins another TypeScript major', () => {
  expect(
    pinnedMajor('tools/compiler/package.json', 'typescript'),
    'with one TypeScript major in the workspace, remove exclude-paths from .github/dependabot.yml',
  ).not.toBe(pinnedMajor('package.json', 'typescript'));
  const npm = entry('npm', '/');
  expect(npm['exclude-paths']).toEqual(['tools/compiler']);
  for (const level of ['major', 'minor', 'patch']) {
    expect(ignored(npm, 'typescript', level), level).toBe(false);
  }
});

test('only the majors that cannot be taken are ignored', () => {
  const ignores = config.updates.flatMap((update) =>
    (update.ignore ?? []).map((condition) => [update.directory, condition['dependency-name']]),
  );
  expect(ignores).toEqual([
    ['/', '@types/node'],
    [skill, 'typescript'],
  ]);
  for (const [directory, name] of ignores) {
    const update = entry('npm', directory);
    expect(ignored(update, name, 'major'), `${directory} ${name}`).toBe(true);
    expect(ignored(update, name, 'minor'), `${directory} ${name}`).toBe(false);
    expect(ignored(update, name, 'patch'), `${directory} ${name}`).toBe(false);
  }
  const { engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  expect(engines.node).toMatch(/^>=\d+\.\d+\.\d+$/u);
  const [floor] = engines.node.replace('>=', '').split('.');
  expect(pinnedMajor('package.json', '@types/node')).toBe(floor);
});

test('version updates group minor and patch releases and leave each major alone', () => {
  const cases = [
    [entry('github-actions', '/'), 'actions/checkout', 'production', 'github-actions'],
    [entry('npm', '/'), 'typescript', 'development', 'tooling'],
    [entry('npm', '/'), 'axios', 'production', 'runtime-dependencies'],
    [entry('npm', '/'), 'esbuild', 'development', 'development-dependencies'],
    [entry('npm', skill), 'semver', 'production', 'skill-dependencies'],
    [entry('npm', skill), 'typescript', 'production', 'skill-dependencies'],
  ];
  for (const [update, name, type, group] of cases) {
    const label = `${update.directory} ${name}`;
    expect(groupFor(update, { name, type, update: 'minor' }), label).toBe(group);
    expect(groupFor(update, { name, type, update: 'patch' }), label).toBe(group);
    expect(groupFor(update, { name, type, update: 'major' }), label).toBeUndefined();
  }
});

test('security updates of every level and type share one group per entry', () => {
  const cases = [
    [entry('github-actions', '/'), ['actions/checkout'], 'github-actions-security'],
    [entry('npm', '/'), ['typescript', 'axios', 'esbuild'], 'security'],
    [entry('npm', skill), ['semver', 'typescript'], 'skill-security'],
  ];
  for (const [update, names, group] of cases) {
    for (const name of names) {
      for (const type of ['production', 'development']) {
        for (const level of ['major', 'minor', 'patch']) {
          const dependency = { name, type, update: level, security: true };
          expect(groupFor(update, dependency), `${update.directory} ${name} ${level}`).toBe(group);
        }
      }
    }
  }
});

test('group names are identifiers Dependabot accepts', () => {
  for (const update of config.updates) {
    for (const group of Object.keys(update.groups)) {
      expect(group).toMatch(/^[A-Za-z](?:[A-Za-z|_-]*[A-Za-z])?$/u);
    }
  }
});

test('commits use the deps prefix, and deps-dev for npm development dependencies', () => {
  expect(entry('github-actions', '/')['commit-message']).toEqual({ prefix: 'deps' });
  for (const directory of ['/', skill]) {
    expect(entry('npm', directory)['commit-message'], directory).toEqual({
      prefix: 'deps',
      'prefix-development': 'deps-dev',
    });
  }
});
