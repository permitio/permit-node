import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const limit = 100;
// Oxfmt wraps code at 100 columns but leaves comments, strings and test titles as written.
const authored = /\.[cm]?[jt]s$/u;
// Their generators own these: openapi-generator writes src/openapi and TypeDoc writes docs.
const generated = ['src/openapi/', 'docs/'];
// A developer's global or system Git configuration must not change which files are listed.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/**
 * Lists the lines wider than 100 columns in a repository's tracked authored JavaScript and
 * TypeScript files, skipping tracked files deleted from the work tree.
 *
 * Width is counted in code points, so a non-ASCII character takes one column.
 *
 * @param {string} directory Repository root.
 * @returns {string[]} One `path:line has N columns` entry per overlong line.
 * @throws {Error} When Git cannot list the repository's files.
 */
function overlongLines(directory) {
  const files = execFileSync('git', ['ls-files', '-z'], {
    cwd: directory,
    env: gitEnv,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => authored.test(file))
    .filter((file) => !generated.some((prefix) => file.startsWith(prefix)))
    .filter((file) => existsSync(join(directory, file)));
  return files.flatMap((file) =>
    readFileSync(join(directory, file), 'utf8')
      .split(/\r?\n/u)
      .flatMap((line, index) => {
        const width = [...line].length;
        return width > limit ? [`${file}:${index + 1} has ${width} columns`] : [];
      }),
  );
}

test('reports a planted 101-column line in authored files only', () => {
  const directory = mkdtempSync(join(tmpdir(), 'permit-line-length-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const wide = `// ${'x'.repeat(limit - 2)}`;
  const files = {
    'src/fits.ts': `${'y'.repeat(limit)}\n// ${'é'.repeat(limit - 3)}\n`,
    'src/wide.ts': `const a = 1;\n${wide}\r\n`,
    'src/deep/wide.mts': wide,
    'scripts/wide.mjs': wide,
    'scripts/wide.cjs': wide,
    'tools/wide.cts': wide,
    'tools/wide.js': wide,
    'src/openapi/api.ts': wide,
    'docs/assets/main.js': wide,
    'README.md': wide,
    'package.json': wide,
    '.github/workflows/ci.yaml': wide,
    'src/untracked.ts': wide,
  };
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), contents);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: directory, env: gitEnv });
  const tracked = Object.keys(files).filter((path) => path !== 'src/untracked.ts');
  execFileSync('git', ['add', '--', ...tracked], { cwd: directory, env: gitEnv });
  writeFileSync(join(directory, 'tools/deleted.ts'), wide);
  execFileSync('git', ['add', '--', 'tools/deleted.ts'], { cwd: directory, env: gitEnv });
  rmSync(join(directory, 'tools/deleted.ts'));

  expect(overlongLines(directory).toSorted()).toEqual([
    'scripts/wide.cjs:1 has 101 columns',
    'scripts/wide.mjs:1 has 101 columns',
    'src/deep/wide.mts:1 has 101 columns',
    'src/wide.ts:2 has 101 columns',
    'tools/wide.cts:1 has 101 columns',
    'tools/wide.js:1 has 101 columns',
  ]);
});

test('every tracked authored line fits in 100 columns', () => {
  expect(overlongLines(root)).toEqual([]);
});
