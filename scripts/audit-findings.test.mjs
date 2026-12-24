import { expect, test } from 'vitest';

import { compareVersions, lowestFix, toFindings } from '#scripts/audit-findings.mjs';

const finding = (fields = {}) => ({
  id: 'GHSA-child',
  package: 'child',
  versions: ['1.0.0'],
  severity: 'high',
  fixedVersions: '>=1.0.1',
  fixable: true,
  paths: ['.>fixture>child'],
  url: 'https://example.test/child',
  ...fields,
});
const lane = (name, findings = [], fields = {}) => ({
  name,
  status: 'PASS',
  scans: [{ scanner: 'pnpm', packageCount: 1, findings }],
  errors: [],
  ...fields,
});

test('versions compare in the order of semver', () => {
  const ordered = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0',
    '1.2.0',
    '1.10.0',
    '2.0.0',
  ];
  expect(ordered.toReversed().toSorted(compareVersions)).toEqual(ordered);
  expect(compareVersions('1.2.0+build.1', '1.2.0')).toBe(0);
});

test.each([
  ['1.15.0', '>=1.15.6', '1.15.6'],
  ['1.0.0', '>=1.2.4 <2.0.0 || >=2.0.1', '1.2.4'],
  ['2.0.0', '>=1.2.4 <2.0.0 || >=2.0.1', '2.0.1'],
  ['4.0.0', '2.6.9, 3.1.0, 3.2.7, 4.3.1', '4.3.1'],
  ['3.0.0', '4.1.0, 3.1.0, 2.2.0', '3.1.0'],
  ['2.0.0-rc.1', 'v2.0.0', '2.0.0'],
  ['5.0.0', '4.3.1', null],
  ['1.0.0', '', null],
])('the fix of %s in "%s" is %s', (installed, fixedVersions, expected) => {
  const fields = { versions: [installed], fixedVersions };
  expect(lowestFix(finding(fields))).toBe(expected);
  expect(lowestFix(finding({ ...fields, fixable: false }))).toBeNull();
});

test('the fix is above the lowest of several installed versions', () => {
  const fields = { versions: ['2.0.0', '1.0.0'], fixedVersions: '1.0.1, 2.0.1' };
  expect(lowestFix(finding(fields))).toBe('1.0.1');
});

test('each finding keeps its severity, advisory, versions, fix and dependency tree', () => {
  const report = {
    status: 'FAIL',
    lanes: [lane('locked-runtime'), lane('minimum-runtime', [finding()])],
  };
  expect(toFindings(report)).toEqual({
    scanned: '2 of 2 dependency trees',
    incomplete: [],
    findings: [
      {
        severity: 'HIGH',
        ids: ['GHSA-child'],
        url: 'https://example.test/child',
        package: 'child',
        installed: ['1.0.0'],
        fix: '1.0.1',
        advice: '',
        where: ['minimum-runtime'],
      },
    ],
  });
});

test.each([
  ['critical', 'CRITICAL'],
  ['high', 'HIGH'],
  ['moderate', 'MEDIUM'],
  ['low', 'LOW'],
  ['info', 'LOW'],
  ['unknown', 'UNKNOWN'],
])('the severity %s of the audit is %s in the findings', (severity, expected) => {
  const { findings } = toFindings({
    status: 'PASS',
    lanes: [lane('locked-runtime', [finding({ severity })])],
  });
  expect(findings[0].severity).toBe(expected);
});

test.each([
  [{ raiseFloor: 'fixture@1.1.0' }, 'raise the floor with fixture@1.1.0'],
  [
    { consumerRisk: ['a@1.0.0 allows child@^1.0.0', 'b@1.0.0 allows child@^1.0.0'] },
    "a customer's lockfile can keep it through " +
      'a@1.0.0 allows child@^1.0.0, b@1.0.0 allows child@^1.0.0',
  ],
])('a finding of the lowest tree says what to do about %j', (fields, advice) => {
  const { findings } = toFindings({
    status: 'PASS',
    lanes: [lane('minimum-runtime', [finding(fields)])],
  });
  expect(findings[0].advice).toBe(advice);
});

test('an INVALID lane is incomplete with its errors, and keeps its findings', () => {
  const report = {
    status: 'INVALID',
    lanes: [
      lane('locked-runtime'),
      lane('migration-skill', [finding()], { status: 'INVALID', errors: ['trivy: one', 'two'] }),
      lane('setup', [], { status: 'INVALID' }),
    ],
  };
  const { scanned, incomplete, findings } = toFindings(report);
  expect(scanned).toBe('1 of 3 dependency trees');
  expect(incomplete).toEqual(['migration-skill: trivy: one; two', 'setup: it gave no reason']);
  expect(findings).toHaveLength(1);
});

test.each(['INVALID', 'WARN'])(
  'a report with the status %s is incomplete when each lane passed',
  (status) => {
    const { incomplete } = toFindings({ status, lanes: [lane('locked-runtime')] });
    expect(incomplete).toEqual(['the scan did not complete and gave no reason']);
  },
);

test('a lane with an unknown status is incomplete', () => {
  const lanes = [lane('locked-runtime', [], { status: 'WARN' })];
  expect(toFindings({ status: 'PASS', lanes }).incomplete).toEqual([
    'locked-runtime: it gave no reason',
  ]);
});
