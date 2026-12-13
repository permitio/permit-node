import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

import {
  formatSecurityReport,
  readReports,
  summaryStatus,
} from '#scripts/format-security-report.mjs';

/** Builds a report like `audit-dependencies.mjs` writes, with the given lanes and status. */
function report(status, lanes) {
  return { status, node: '22.13.0', lanes };
}

/** Builds one lane with the given number of findings across its two scanners. */
function lane(name, status, findingCount) {
  const findings = Array.from({ length: findingCount }, () => ({ severity: 'high' }));
  return { name, status, scans: [{ findings }, { findings: [] }] };
}

test('a clean scan is ok with one headline and one line per lane', () => {
  const result = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: report('PASS', [
        lane('locked-runtime', 'PASS', 0),
        lane('development-tooling', 'PASS', 0),
      ]),
      reason: '',
    },
  ]);
  expect(result.status).toBe('ok');
  expect(result.summary.split('\n')).toEqual([
    'Dependency security: PASS',
    'evidence/a/security-report locked-runtime (Node 22.13.0): PASS, 0 findings',
    'evidence/a/security-report development-tooling (Node 22.13.0): PASS, 0 findings',
  ]);
});

test('a passing scan with findings needs attention instead of being clean', () => {
  const result = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: report('PASS', [
        lane('locked-runtime', 'PASS', 0),
        lane('development-tooling', 'PASS', 1),
      ]),
      reason: '',
    },
  ]);
  expect(result.status).toBe('warn');
  expect(result.summary.split('\n')[0]).toBe('Dependency security: PASS');
});

test('unresolved consumer risk in the lowest tree gets its own line', () => {
  const result = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: { ...report('PASS', [lane('minimum-runtime', 'PASS', 2)]), consumerRisk: 2 },
      reason: '',
    },
  ]);
  expect(result.summary.split('\n')).toEqual([
    'Dependency security: PASS',
    'evidence/a/security-report minimum-runtime (Node 22.13.0): PASS, 2 findings',
    'evidence/a/security-report unresolved consumer risk (Node 22.13.0): 2 findings in the ' +
      'lowest tree',
  ]);
});

test('a finding fails the status and counts findings per lane', () => {
  const result = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: report('FAIL', [
        lane('locked-runtime', 'FAIL', 2),
        lane('development-tooling', 'PASS', 0),
      ]),
      reason: '',
    },
  ]);
  expect(result.status).toBe('fail');
  expect(result.summary).toContain(
    'evidence/a/security-report locked-runtime (Node 22.13.0): FAIL, 2 findings',
  );
  expect(result.summary.split('\n')[0]).toBe('Dependency security: FAIL');
});

test('a directory without a report is an incomplete scan that fails the summary', () => {
  const result = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: report('PASS', [lane('locked-runtime', 'PASS', 0)]),
      reason: '',
    },
    { dir: 'evidence/b/security-report', report: null, reason: 'report.json is missing' },
  ]);
  expect(result.status).toBe('fail');
  expect(result.summary.split('\n')).toEqual([
    'Dependency security: INVALID',
    'evidence/a/security-report locked-runtime (Node 22.13.0): PASS, 0 findings',
    'evidence/b/security-report: did not complete (report.json is missing)',
  ]);
});

test('an empty set of scan directories is not reported as clean', () => {
  expect(formatSecurityReport([])).toEqual({
    status: 'fail',
    summary: 'Dependency security: INVALID\nNo scan reports were given.',
  });
});

test('a report with an unknown status is rejected rather than rendered', () => {
  expect(() =>
    formatSecurityReport([
      { dir: 'x', report: { status: 'toString', node: '1', lanes: [] }, reason: '' },
    ]),
  ).toThrow(/Unknown dependency security status/);
});

test('summaryStatus reads the scan status back from a rendered summary', () => {
  const { summary } = formatSecurityReport([
    {
      dir: 'evidence/a/security-report',
      report: report('FAIL', [lane('locked-runtime', 'FAIL', 1)]),
      reason: '',
    },
  ]);
  expect(summaryStatus(summary)).toBe('FAIL');
  expect(summaryStatus(formatSecurityReport([]).summary)).toBe('INVALID');
});

test('summaryStatus rejects text that does not start with the summary headline', () => {
  expect(() => summaryStatus('Dependency security: toString\n')).toThrow(
    'Not a dependency security summary headline: Dependency security: toString',
  );
  expect(() => summaryStatus('')).toThrow(/Not a dependency security summary headline/);
});

test('readReports marks a missing report and keeps the order of the directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'format-report-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const good = join(root, 'good');
  const absent = join(root, 'absent');
  mkdirSync(good);
  writeFileSync(join(good, 'report.json'), JSON.stringify(report('PASS', [])));
  const entries = readReports([good, absent]);
  expect(entries.map(({ dir }) => dir)).toEqual([good, absent]);
  expect(entries[0]).toEqual({ dir: good, report: report('PASS', []), reason: '' });
  expect(entries[1]).toEqual({ dir: absent, report: null, reason: 'report.json is missing' });
});

test('readReports marks unparsable JSON with the parse error', () => {
  const root = mkdtempSync(join(tmpdir(), 'format-report-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'report.json'), '{truncated');
  const [entry] = readReports([root]);
  expect(entry?.report).toBeNull();
  expect(entry?.reason).toMatch(/^report\.json is unreadable: /);
});
