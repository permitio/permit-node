import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from '@permitio/compiler-tools';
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

test('rejects relative imports in TypeScript scripts and accepts #scripts/ ones', () => {
  const specifiers = ['./post.ts', '../slack-notify.ts', '#scripts/slack/post.ts'];

  const { status, output, diagnostics } = lint({ 'scripts/slack/a.ts': importEach(specifiers) });

  const flagged = diagnostics
    .map(({ code, labels }) => ({ code, specifier: specifiers[labels[0].span.line - 1] }))
    .toSorted((left, right) => left.specifier.localeCompare(right.specifier));
  expect(flagged, output).toEqual([
    { code: 'eslint(no-restricted-imports)', specifier: '../slack-notify.ts' },
    { code: 'eslint(no-restricted-imports)', specifier: './post.ts' },
  ]);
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

const burnDownTicket = 'PER-20915';
const burnDownCategories = new Set(['suspicious', 'pedantic', 'style']);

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
 * Collects the comments written before or inside each entry of a JSONC `overrides` array.
 *
 * An entry's comments run from the comma (or `[`) that precedes it to its closing brace, so a
 * comment on the line above an override belongs to that override.
 *
 * @param {string} text Source of an `.oxlintrc.json`.
 * @returns {string[]} The joined comments of each override, in order.
 * @throws {Error} When the source is not a JSON object or its `overrides` is not an array.
 */
function overrideComments(text) {
  const file = ts.parseJsonText('.oxlintrc.json', text);
  const config = file.statements[0]?.expression;
  if (!config || !ts.isObjectLiteralExpression(config)) {
    throw new Error('.oxlintrc.json does not hold a JSON object');
  }
  const overrides = config.properties.find(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isStringLiteral(property.name) &&
      property.name.text === 'overrides',
  );
  if (!overrides) return [];
  if (!ts.isArrayLiteralExpression(overrides.initializer)) {
    throw new Error('.oxlintrc.json overrides is not an array');
  }
  return overrides.initializer.elements.map(({ pos, end }) => {
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.Standard,
      text,
      undefined,
      pos,
      end - pos,
    );
    const { EndOfFileToken, MultiLineCommentTrivia, SingleLineCommentTrivia } = ts.SyntaxKind;
    const comments = [];
    for (let token = scanner.scan(); token !== EndOfFileToken; token = scanner.scan()) {
      if (token === SingleLineCommentTrivia || token === MultiLineCommentTrivia) {
        comments.push(scanner.getTokenText());
      }
    }
    return comments.join('\n');
  });
}

/**
 * Lists the overrides that switch off a suspicious, pedantic or style rule without a comment
 * citing the burn-down ticket.
 *
 * Oxlint resolves rule names and severities through `--print-config`, so aliases such as
 * `@typescript-eslint/`, `eslint/`, `0` and `["off", options]` count like the canonical form.
 *
 * @param {string} text Source of an `.oxlintrc.json`; comments are allowed.
 * @returns {Array<{ files: string[], rules: string[] }>} The globs of each uncited override and
 *   the category rules it switches off.
 * @throws {Error} When oxlint rejects the config, prints a rule it does not list, or prints a
 *   different number of overrides than the source holds.
 */
function uncitedExemptions(text) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-lint-exemptions-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '.oxlintrc.json'), text);
  const overrides =
    JSON.parse(runOxlint(['-c', '.oxlintrc.json', '--print-config'], directory)).overrides ?? [];
  const comments = overrideComments(text);
  if (comments.length !== overrides.length) {
    throw new Error(
      `oxlint printed ${overrides.length} overrides; the source has ${comments.length}`,
    );
  }
  const categories = ruleCategories();
  return overrides.flatMap(({ files, rules }, index) => {
    const exempted = Object.entries(rules ?? {})
      .filter(([, setting]) => [setting].flat()[0] === 'allow')
      .map(([rule]) => rule)
      .filter((rule) => {
        const category = categories.get(rule);
        if (category === undefined) throw new Error(`oxlint --rules does not list ${rule}`);
        return burnDownCategories.has(category);
      })
      .toSorted();
    if (exempted.length === 0 || comments[index].includes(burnDownTicket)) {
      return [];
    }
    return [{ files, rules: exempted }];
  });
}

test(`cites ${burnDownTicket} on every override that switches off a category rule`, () => {
  const text = readFileSync(join(root, '.oxlintrc.json'), 'utf8');

  expect(uncitedExemptions(text)).toEqual([]);
});

test(`reports category exemptions whose comments do not cite ${burnDownTicket}`, () => {
  const text = `{
  "plugins": ["typescript", "import", "unicorn"],
  "overrides": [
    // ${burnDownTicket}: cited on the line above.
    { "files": ["src/above.ts"], "rules": { "no-else-return": "off" } },
    {
      "files": ["src/inside.ts"],
      /* ${burnDownTicket}: cited inside. */
      "rules": { "unicorn/prefer-ternary": "off" }
    },
    { "files": ["src/restriction.ts"], "rules": { "no-restricted-imports": "off" } },
    { "files": ["src/enabled.ts"], "rules": { "no-else-return": "error" } },
    // PER-1: another ticket.
    {
      "files": ["src/other-ticket.ts"],
      "rules": {
        "@typescript-eslint/array-type": 0,
        "eslint/func-style": ["off", "expression"],
        "no-debugger": "off"
      }
    },
    { "files": ["src/${burnDownTicket}/*.ts"], "rules": { "max-lines": "off" } }
  ]
}
`;

  expect(uncitedExemptions(text)).toEqual([
    { files: ['src/other-ticket.ts'], rules: ['func-style', 'typescript/array-type'] },
    { files: [`src/${burnDownTicket}/*.ts`], rules: ['max-lines'] },
  ]);
});
