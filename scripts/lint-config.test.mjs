import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
 * @param {string[]} [args] Extra oxlint arguments, such as `--deny-warnings`.
 * @returns {{ status: number | null, output: string, diagnostics: Array<{
 *   code: string, severity: string, labels: Array<{ span: { line: number } }> }> }}
 *   The oxlint exit status, its combined output, and its JSON diagnostics.
 * @throws {Error} When oxlint cannot start or does not print a JSON report.
 */
function lint(files, args = []) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-lint-config-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  copyFileSync(join(root, '.oxlintrc.json'), join(directory, '.oxlintrc.json'));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), source);
  }
  const command = [oxlint, '-c', '.oxlintrc.json', '-f', 'json', ...args, '.'];
  const result = spawnSync(process.execPath, command, { cwd: directory, encoding: 'utf8' });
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
  return `${imports.join('\n')}\n\nexport const all = [${names.join(', ')}];\n`;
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

const categoryViolations = `export const joined = 'a' + 'b';
export function loose(value: unknown): boolean {
  return value == 1;
}
export const big = 1000000;
`;

test('warns on one rule from each enabled category in a file without exemptions', () => {
  const { diagnostics, output } = lint({ 'src/planted.ts': categoryViolations });

  const found = diagnostics
    .map(({ code, severity }) => ({ code, severity }))
    .toSorted((left, right) => left.code.localeCompare(right.code));
  expect(found, output).toEqual([
    { code: 'eslint(eqeqeq)', severity: 'warning' },
    { code: 'eslint(no-useless-concat)', severity: 'warning' },
    { code: 'unicorn(numeric-separators-style)', severity: 'warning' },
  ]);
});

test('fails the deny-warnings lint script on a planted pedantic warning', () => {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const pedantic = 'export function loose(value: unknown): boolean {\n  return value == 1;\n}\n';

  const allowed = lint({ 'src/planted.ts': pedantic });
  const denied = lint({ 'src/planted.ts': pedantic }, ['--deny-warnings']);

  expect(scripts['lint:oxlint']).toBe('oxlint --deny-warnings .');
  expect(allowed.status, allowed.output).toBe(0);
  const codes = denied.diagnostics.map(({ code }) => code);
  expect(codes, denied.output).toEqual(['eslint(eqeqeq)']);
  expect(denied.status, denied.output).not.toBe(0);
});

test('still reports correctness errors in generated source', () => {
  const { status, output, diagnostics } = lint({ 'src/openapi/api.ts': 'debugger;\n' });

  const found = diagnostics.map(({ code, severity }) => ({ code, severity }));
  expect(found, output).toEqual([{ code: 'eslint(no-debugger)', severity: 'error' }]);
  expect(status, output).not.toBe(0);
});

const warnedCategories = new Set(['suspicious', 'pedantic', 'style']);

/**
 * Runs oxlint with the given arguments and returns its standard output.
 *
 * @param {string[]} args Arguments after the oxlint binary.
 * @param {string} [cwd] Directory to run in; defaults to the repository root.
 * @returns {string} Standard output.
 * @throws {Error} When oxlint cannot start or exits non-zero.
 */
function runOxlint(args, cwd = root) {
  const result = spawnSync(process.execPath, [oxlint, ...args], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`oxlint ${args.join(' ')} exited ${result.status}:\n${result.stderr}`);
  }
  return result.stdout;
}

/**
 * Maps every oxlint rule to its category, keyed as `oxlint --print-config` names rules: bare for
 * ESLint rules and `plugin/rule` for the rest.
 *
 * @returns {Map<string, string>} Category by rule name.
 */
function ruleCategories() {
  const categories = new Map();
  for (const { scope, value, category } of JSON.parse(runOxlint(['--rules', '-f', 'json']))) {
    if (scope === 'eslint') {
      categories.set(value, category);
    } else {
      categories.set(`${scope}/${value}`, category);
    }
  }
  return categories;
}

/**
 * Lists the overrides that switch off a suspicious, pedantic or style rule.
 *
 * Oxlint resolves rule names and severities through `--print-config`, so aliases such as
 * `@typescript-eslint/`, `eslint/`, `0` and `["off", options]` count like the canonical form.
 *
 * @param {string} text Source of an `.oxlintrc.json`; comments are allowed.
 * @returns {Array<{ files: string[], rules: string[] }>} The globs of each override and the
 *   category rules it switches off.
 * @throws {Error} When oxlint rejects the config or prints a rule it does not list.
 */
function exemptions(text) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-lint-exemptions-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '.oxlintrc.json'), text);
  const { overrides = [] } = JSON.parse(
    runOxlint(['-c', '.oxlintrc.json', '--print-config'], directory),
  );
  const categories = ruleCategories();
  return overrides.flatMap(({ files, rules }) => {
    const exempted = Object.entries(rules ?? {})
      .filter(([, setting]) => [setting].flat()[0] === 'allow')
      .map(([rule]) => rule)
      .filter((rule) => {
        const category = categories.get(rule);
        if (category === undefined) throw new Error(`oxlint --rules does not list ${rule}`);
        return warnedCategories.has(category);
      })
      .toSorted();
    return exempted.length === 0 ? [] : [{ files, rules: exempted }];
  });
}

test('switches category rules off by file only for sample programs and generated code', () => {
  const text = readFileSync(join(root, '.oxlintrc.json'), 'utf8');

  expect(exemptions(text).map(({ files }) => files)).toEqual([
    ['scripts/fixtures/**'],
    ['src/openapi/**/*.ts'],
  ]);
});

test('reports a correctness error in a sample program', () => {
  const { diagnostics, output } = lint({ 'scripts/fixtures/customer.mjs': 'debugger;\n' });

  expect(
    diagnostics.map(({ code, severity }) => ({ code, severity })),
    output,
  ).toEqual([{ code: 'eslint(no-debugger)', severity: 'error' }]);
});

test('finds category exemptions under every spelling of a rule and severity', () => {
  const text = `{
  "plugins": ["typescript", "import", "unicorn"],
  "overrides": [
    { "files": ["src/restriction.ts"], "rules": { "no-restricted-imports": "off" } },
    { "files": ["src/enabled.ts"], "rules": { "no-else-return": "error" } },
    {
      "files": ["src/exempt.ts"],
      "rules": {
        "@typescript-eslint/array-type": 0,
        "eslint/func-style": ["off", "expression"],
        "no-debugger": "off"
      }
    }
  ]
}
`;

  expect(exemptions(text)).toEqual([
    { files: ['src/exempt.ts'], rules: ['func-style', 'typescript/array-type'] },
  ]);
});
