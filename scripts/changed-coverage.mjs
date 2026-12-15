#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Whether a path is authored SDK source that `pnpm coverage` must measure: TypeScript under
 * `src/`, except generated OpenAPI code and tests, as in the coverage settings of
 * `vitest.config.mts`.
 *
 * @param {string} path - Repository-relative path with `/` separators.
 * @returns {boolean} True for authored source.
 */
export function isAuthoredSource(path) {
  return (
    path.startsWith('src/') &&
    path.endsWith('.ts') &&
    !path.startsWith('src/openapi/') &&
    !path.startsWith('src/tests/') &&
    !path.endsWith('.test.ts')
  );
}

function count(text, what) {
  if (!/^\d+$/u.test(text)) throw new Error(`lcov ${what} is not a whole number: "${text}".`);
  return Number(text);
}

/**
 * Reads line and branch hit counts from an lcov report. Records repeated for one file are summed.
 *
 * @param {string} text - lcov report, such as `coverage/lcov.info` from `pnpm coverage`.
 * @param {string} root - Repository root; absolute `SF:` paths are made relative to it.
 * @returns {Map<string, {lines: Map<number, number>, branches: Map<number, Map<string, number>>}>}
 *   Per repository-relative path: hits per line, and hits per branch keyed by `block,branch`.
 * @throws {Error} When a line or branch record is outside a file record or has a bad count.
 */
export function parseLcov(text, root) {
  const files = new Map();
  let current;
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    const [tag = '', value = ''] = line.split(/:(.*)/su);
    if (tag === 'SF') {
      const path = (isAbsolute(value) ? relative(root, value) : value).replaceAll('\\', '/');
      current = files.get(path) ?? { lines: new Map(), branches: new Map() };
      files.set(path, current);
    } else if (line === 'end_of_record') {
      current = undefined;
    } else if (tag === 'DA' || tag === 'BRDA') {
      if (!current) throw new Error(`lcov line ${index + 1} is outside a file record: "${line}".`);
      if (tag === 'DA') {
        const [number = '', hits = ''] = value.split(',');
        const key = count(number, 'line number');
        current.lines.set(key, (current.lines.get(key) ?? 0) + count(hits, 'hit count'));
      } else {
        const [number = '', block = '', branch = '', taken = ''] = value.split(',');
        const key = count(number, 'branch line');
        const branches = current.branches.get(key) ?? new Map();
        const id = `${count(block, 'block')},${count(branch, 'branch')}`;
        const hits = taken === '-' ? 0 : count(taken, 'branch count');
        branches.set(id, (branches.get(id) ?? 0) + hits);
        current.branches.set(key, branches);
      }
    }
  }
  return files;
}

/**
 * Lists the line numbers each file gains in a unified diff, as `git diff` prints it.
 *
 * @param {string} diff - Unified diff with `a/` and `b/` path prefixes.
 * @returns {Map<string, Set<number>>} Added line numbers in the new version of each file. Deleted
 *   files are left out.
 * @throws {Error} For a target path without the `b/` prefix, such as a quoted one, or a hunk that
 *   does not match its header.
 */
export function addedLines(diff) {
  const files = new Map();
  let added;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line[0];
      if (marker === '\\') continue;
      if (marker === '+' || marker === ' ') {
        if (marker === '+') added?.add(next);
        next++;
        newLeft--;
      }
      if (marker === '-' || marker === ' ') oldLeft--;
      if (!['+', '-', ' '].includes(marker ?? '') || oldLeft < 0 || newLeft < 0) {
        throw new Error(`Diff hunk does not match its header at: "${line}".`);
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      // git ends a path that contains a space with a tab.
      const target = line.slice(4).replace(/\t$/u, '');
      if (target === '/dev/null') {
        added = undefined;
      } else if (target.startsWith('b/')) {
        added = new Set();
        files.set(target.slice(2), added);
      } else {
        throw new Error(
          `Cannot read the diff target in "${line}": expected b/<path> or /dev/null. ` +
            'git quotes a path that contains a quote, backslash or control character.',
        );
      }
    } else if (line.startsWith('@@ ')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
      if (!hunk) throw new Error(`Unreadable diff hunk header: "${line}".`);
      oldLeft = Number(hunk[1] ?? 1);
      next = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    }
  }
  if (oldLeft > 0 || newLeft > 0) throw new Error('Diff ends inside a hunk.');
  return files;
}

/**
 * Finds added executable lines and branches that no test ran. A changed file is checked when the
 * report has a record for it; authored source without a record fails, so a report that skipped
 * the file cannot pass. Lines without an lcov entry, such as types and comments, are skipped.
 *
 * @param {{lcov: ReturnType<typeof parseLcov>, added: ReturnType<typeof addedLines>}} input
 * @returns {{findings: string[], checked: number}} One message per uncovered line, branch line or
 *   unmeasured file, and the number of changed executable lines checked.
 */
export function uncoveredChanges({ lcov, added }) {
  const findings = [];
  let checked = 0;
  for (const [file, lines] of added) {
    const record = lcov.get(file);
    if (!record) {
      if (isAuthoredSource(file) && lines.size > 0) {
        findings.push(`${file}: no coverage record; the coverage run did not measure this file.`);
      }
      continue;
    }
    for (const line of [...lines].toSorted((a, b) => a - b)) {
      const hits = record.lines.get(line);
      const branches = [...(record.branches.get(line)?.values() ?? [])];
      if (hits === undefined && branches.length === 0) continue;
      checked++;
      const missed = branches.filter((taken) => taken === 0).length;
      if (hits === 0) findings.push(`${file}:${line}: line never runs in a test.`);
      else if (missed) {
        findings.push(`${file}:${line}: ${missed} of ${branches.length} branches never taken.`);
      }
    }
  }
  return { findings, checked };
}

function parseArgs(args) {
  const options = { lcov: 'coverage/lcov.info' };
  for (let index = 0; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    if (!['--base', '--lcov'].includes(name ?? '') || !value || value.startsWith('--')) {
      throw new Error(`Unknown or incomplete option ${name}. Use --base REV [--lcov FILE].`);
    }
    options[name.slice(2)] = value;
  }
  if (!options.base) throw new Error('--base REV is required, such as the pull request base.');
  return options;
}

/**
 * Fails when a line or branch added since `--base` in authored source has no test coverage.
 * Reads `coverage/lcov.info` (or `--lcov FILE`) written by `pnpm coverage`.
 *
 * @param {string[]} args - Command-line options.
 * @param {string} root - Repository root.
 * @returns {number} 0 when every changed line is covered, 1 when one is not, 2 for invalid input.
 */
export function main(args = process.argv.slice(2), root = process.cwd()) {
  let result;
  try {
    const options = parseArgs(args);
    const lcov = parseLcov(readFileSync(resolve(root, options.lcov), 'utf8'), root);
    const range = `${options.base}...HEAD`;
    const diff = execFileSync(
      'git',
      [
        '-c',
        'core.quotePath=false',
        'diff',
        // Fixed prefixes, whatever diff.noprefix or a similar setting says.
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--unified=0',
        '--no-color',
        '--no-ext-diff',
        range,
        '--',
        'src',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    result = uncoveredChanges({ lcov, added: addedLines(diff) });
  } catch (error) {
    console.error(`Changed-line coverage: INVALID; ${error.message}`);
    return 2;
  }
  if (result.findings.length > 0) {
    console.error(result.findings.join('\n'));
    console.error('Changed-line coverage: FAIL; add tests that run the lines and branches above.');
    return 1;
  }
  console.log(`Changed-line coverage: PASS; ${result.checked} changed executable lines covered.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
