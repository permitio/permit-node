import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

function runCli(args, { withOutput = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'permit-release-sbom-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const sbom = join(directory, 'sbom.cdx.json');
  const output = join(directory, 'output');
  writeFileSync(sbom, '{"bomFormat":"CycloneDX"}\n');
  const result = spawnSync(
    process.execPath,
    ['scripts/release-sbom-output.mjs', ...args({ sbom, directory })],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...(withOutput ? { GITHUB_OUTPUT: output } : {}) },
    },
  );
  return { result, sbom, output };
}

test('records the sha256 of the SBOM file as a step output', () => {
  const { result, sbom, output } = runCli(({ sbom: file }) => [file]);
  expect(result.status, result.stderr).toBe(0);
  const expected = createHash('sha256').update(readFileSync(sbom)).digest('hex');
  const [name, value] = readFileSync(output, 'utf8').split('\n');
  expect(name).toMatch(/^sha256<<ghadelimiter_[0-9a-f]{32}$/u);
  expect(value).toBe(expected);
});

test.each([
  ['no file name', () => [], 'Usage: node scripts/release-sbom-output.mjs'],
  ['a file that does not exist', ({ directory }) => [join(directory, 'missing.json')], 'ENOENT'],
])('%s is refused and writes no output', (_name, args, message) => {
  const { result, output } = runCli(args);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(existsSync(output)).toBe(false);
});

test('an unset GITHUB_OUTPUT is refused', () => {
  const { result } = runCli(({ sbom }) => [sbom], { withOutput: false });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('GITHUB_OUTPUT is not set');
});
