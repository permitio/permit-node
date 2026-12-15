import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { beforeAll, expect, test } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const permitImport = "import { Permit } from 'permitio';";
const permitDeclaration = 'declare const permit: Permit;';
// The strict customer options of scripts/check-packed-consumers.mjs, except
// noPropertyAccessFromIndexSignature: it only restricts how example code itself reads index
// signatures, and the examples use the customary `process.env.PERMIT_API_KEY`.
const compilerOptions = {
  target: 'ES2022',
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  strict: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noImplicitOverride: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  skipLibCheck: false,
  types: ['node'],
  typeRoots: [join(root, 'node_modules/@types')],
  noEmit: true,
};

/**
 * Finds the fenced TypeScript examples in Markdown, or in the TSDoc comments of a source file.
 *
 * @param {string} text - Markdown text, or TypeScript source when `tsdoc` is true.
 * @param {string} source - Repository path used in diagnostics.
 * @param {{ tsdoc?: boolean }} [options] - Set `tsdoc` to strip the leading ` * ` of comments.
 * @returns {{ source: string, line: number, code: string }[]} Each example with the 1-based
 *   source line of its first code line.
 * @throws {Error} When an example fence is not closed.
 */
function findExamples(text, source, { tsdoc = false } = {}) {
  const lines = text.split('\n').map((line) => (tsdoc ? line.replace(/^\s*\* ?/u, '') : line));
  const found = [];
  let open;
  for (const [index, line] of lines.entries()) {
    if (open === undefined) {
      if (/^```(?:ts|typescript)$/u.test(line)) open = { line: index + 2, code: [] };
    } else if (line === '```') {
      found.push({ source, line: open.line, code: open.code.join('\n') });
      open = undefined;
    } else {
      open.code.push(line);
    }
  }
  if (open !== undefined) throw new Error(`${source}:${open.line - 1}: unclosed example fence`);
  return found;
}

/**
 * Declares the `permit` client an example uses without constructing it, as a one-line prelude.
 *
 * @param {string} code - Example code.
 * @returns {string} The prelude, empty when the example needs none.
 */
function preludeFor(code) {
  if (!/\bpermit\./u.test(code) || /\b(?:const|let|var)\s+permit\b/u.test(code)) return '';
  const imported = /^import\s[^;]*\bPermit\b[^;]*from 'permitio';/mu.test(code);
  return imported ? permitDeclaration : `${permitImport} ${permitDeclaration}`;
}

/**
 * Typechecks examples as separate ES modules against the built package declarations.
 *
 * @param {{ source: string, line: number, code: string }[]} examples - Examples to compile.
 * @returns {string[]} Compiler diagnostics as `source:line:column TSxxxx message`.
 */
function compileExamples(examples) {
  const prefix = join(tmpdir(), 'permit-readme-examples-');
  // tsc prints paths relative to the real directory, which differs from tmpdir() on macOS.
  const directory = realpathSync(mkdtempSync(prefix));
  try {
    mkdirSync(join(directory, 'node_modules'));
    // The real package directory, so 'permitio' resolves through package.json exports.
    symlinkSync(root, join(directory, 'node_modules/permitio'), 'junction');
    symlinkSync(
      join(root, 'node_modules/axios'),
      join(directory, 'node_modules/axios'),
      'junction',
    );
    const files = examples.map((example, index) => {
      const file = `example-${index}.mts`;
      // Line 1 holds the prelude, so file line N is source line example.line + N - 2.
      writeFileSync(join(directory, file), `${preludeFor(example.code)}\n${example.code}\n`);
      return file;
    });
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions, files }));
    const result = spawnSync(
      process.execPath,
      [join(root, 'node_modules/typescript/bin/tsc'), '-p', directory, '--pretty', 'false'],
      { cwd: directory, encoding: 'utf8' },
    );
    if (result.error) throw result.error;
    const diagnostics = [];
    for (const line of result.stdout.split('\n')) {
      const match = /^example-(\d+)\.mts\((\d+),(\d+)\): error (TS\d+: .*)$/u.exec(line);
      if (match) {
        const example = examples[Number(match[1])];
        const sourceLine = example.line + Number(match[2]) - 2;
        diagnostics.push(`${example.source}:${sourceLine}:${match[3]} ${match[4]}`);
      } else if (/^\S/u.test(line)) {
        diagnostics.push(line);
      }
    }
    if (result.status !== 0 && diagnostics.length === 0) {
      diagnostics.push(`tsc exited with ${result.status}: ${result.stderr}`);
    }
    return diagnostics;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const readme = findExamples(readFileSync(join(root, 'README.md'), 'utf8'), 'README.md');
const tsdoc = findExamples(readFileSync(join(root, 'src/index.ts'), 'utf8'), 'src/index.ts', {
  tsdoc: true,
});
const control = findExamples(
  '# Control\n\n```typescript\nconsole.log(permit.config.pdp, role.id);\n```\n',
  'control.md',
);
let diagnostics;

beforeAll(() => {
  if (!existsSync(join(root, 'build/index.d.mts'))) {
    throw new Error('README examples compile against build/; run `pnpm run build` first.');
  }
  diagnostics = compileExamples([...readme, ...tsdoc, ...control]);
}, 120_000);

test('finds the README examples and the Permit class TSDoc example', () => {
  expect(readme.length).toBeGreaterThan(0);
  expect(tsdoc.some((example) => example.code.includes('new Permit({'))).toBe(true);
});

test('every README and src/index.ts TSDoc example compiles against the built package', () => {
  expect(diagnostics.filter((line) => !line.startsWith('control.md:'))).toEqual([]);
});

test('reports an undeclared name at its source line and declares permit for the example', () => {
  expect(diagnostics.filter((line) => line.startsWith('control.md:'))).toEqual([
    "control.md:4:32 TS2304: Cannot find name 'role'.",
  ]);
});
