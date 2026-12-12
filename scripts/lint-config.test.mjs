import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished, test } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const oxlint = join(root, 'node_modules/oxlint/bin/oxlint');

/**
 * Lints fixture files with a copy of the repository's `.oxlintrc.json`.
 *
 * Oxlint resolves override `files` globs and `ignorePatterns` against the config file's
 * directory, so the copy sits beside the fixtures. Linting them with `-c` pointing at the
 * repository config would silently skip the overrides.
 *
 * @param {Record<string, string>} files Fixture sources keyed by path relative to the copy.
 * @returns {{ status: number | null, output: string, diagnostics: Array<{
 *   code: string, severity: string, labels: Array<{ span: { line: number } }> }> }}
 *   The oxlint exit status, its combined output, and its JSON diagnostics.
 * @throws {Error} When oxlint cannot start or does not print a JSON report.
 */
function lint(files) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-lint-config-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  copyFileSync(join(root, '.oxlintrc.json'), join(directory, '.oxlintrc.json'));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), source);
  }
  const result = spawnSync(process.execPath, [oxlint, '-c', '.oxlintrc.json', '-f', 'json', '.'], {
    cwd: directory,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  try {
    return { status: result.status, output, diagnostics: JSON.parse(result.stdout).diagnostics };
  } catch (error) {
    throw new Error(`oxlint exited ${result.status} without a JSON report:\n${output}`, {
      cause: error,
    });
  }
}

/**
 * Builds a module with one default import per line, so a diagnostic's line names its specifier.
 *
 * @param {string[]} specifiers Import specifiers, in line order.
 * @returns {string} TypeScript source that imports and re-exports every specifier.
 */
function importEach(specifiers) {
  const names = specifiers.map((_, index) => `value${index}`);
  const imports = specifiers.map(
    (specifier, index) => `import ${names[index]} from '${specifier}';`,
  );
  return `${imports.join('\n')}\nexport const all = [${names.join(', ')}];\n`;
}

test('rejects bare, single-segment and nested relative imports in authored source', () => {
  const relative = ['.', '..', './x', './y/z', '../x', '../src/x', '../../x', '../../src/deep/x'];
  const specifiers = [...relative, '#src/x'];

  const { status, output, diagnostics } = lint({ 'src/deep/a.ts': importEach(specifiers) });

  const flagged = diagnostics
    .map(({ code, severity, labels }) => ({ code, severity, line: labels[0]?.span.line }))
    .toSorted((left, right) => left.line - right.line)
    .map(({ code, severity, line }) => ({ code, severity, specifier: specifiers[line - 1] }));
  expect(flagged, output).toEqual(
    relative.map((specifier) => ({
      code: 'eslint(no-restricted-imports)',
      severity: 'error',
      specifier,
    })),
  );
  expect(status, output).not.toBe(0);
});

test('accepts #src/ alias imports in authored source', () => {
  const { status, output, diagnostics } = lint({ 'src/deep/a.ts': importEach(['#src/x']) });

  expect(diagnostics, output).toEqual([]);
  expect(status, output).toBe(0);
});
