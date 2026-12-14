import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, onTestFinished, test } from 'vitest';

import { type Block, type Env, runContext, type SlackPayload } from '#scripts/slack/post.ts';
import {
  assess,
  buildVerifiedSecretsPayload,
  buildWeeklyPayload,
  compareVersions,
  type DependabotQueue,
  type Finding,
  lowestFix,
  parseDependabot,
  parseScanReport,
  parseTrufflehog,
  readAuditReports,
  readDependabot,
  readScanReport,
  readSecretLocations,
  type ReportEntry,
  type ScanReport,
  STALE_PULL_REQUEST_DAYS,
  type WeeklyRun,
} from '#scripts/slack/security.ts';

const ZERO_WIDTH_SPACE = '\u200B';
const BACKTICK = '\u2019';
const ASTERISK = '\u2217';

const FIXTURES = fileURLToPath(new URL('../fixtures/slack/', import.meta.url));
const NOW = new Date('2026-12-14T09:00:00Z');
const DAY_MS = 86_400_000;
const RUNNER: Env = {
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'permitio/permit-node',
  GITHUB_RUN_ID: '42',
  GITHUB_SHA: '3c987ef536da875237895040797b793b375a86ea',
  GITHUB_REF_NAME: 'main',
};
const CONTEXT = runContext(RUNNER);
const REPO = 'https://github.com/permitio/permit-node';

type RawFinding = Record<string, unknown>;

interface RawLane {
  name: string;
  status: string;
  scans: { scanner: string; findings: RawFinding[] }[];
  errors: string[];
}

interface RawReport {
  status: string;
  lanes: RawLane[];
  consumerRisk: number;
}

function fixtureText(name: string): string {
  return readFileSync(join(FIXTURES, name), 'utf8');
}

/** A real report.json the dependency scan wrote, which a test may change. */
function rawReport(name: 'report.json' | 'preinstall-report.json' = 'report.json'): RawReport {
  return JSON.parse(fixtureText(name)) as RawReport;
}

function laneOf(report: RawReport, name: string): RawLane {
  const lane = report.lanes.find((entry) => entry.name === name);
  if (lane === undefined) {
    throw new Error(`The fixture has no ${name} lane`);
  }
  return lane;
}

function withoutFindings(report: RawReport): RawReport {
  for (const lane of report.lanes) {
    for (const scan of lane.scans) {
      scan.findings = [];
    }
  }
  return report;
}

/** An advisory as audit-dependencies.mjs records pnpm audit's: HIGH and fixable by default. */
function advisory(overrides: RawFinding = {}): RawFinding {
  return {
    id: 'GHSA-1111-2222-3333',
    package: 'axios',
    versions: ['1.22.0'],
    severity: 'high',
    fixedVersions: '>=1.22.1',
    fixable: true,
    paths: ['permitio>axios'],
    url: 'https://github.com/advisories/GHSA-1111-2222-3333',
    ...overrides,
  };
}

/** The real full scan with no findings but `findings` in the pnpm scan of `lane`. */
function reportWith(lane: string, findings: RawFinding[], status = 'PASS'): RawReport {
  const report = withoutFindings(rawReport());
  const target = laneOf(report, lane);
  const [pnpm] = target.scans;
  if (pnpm === undefined) {
    throw new Error(`The ${lane} lane has no scan`);
  }
  pnpm.findings = findings;
  target.status = status;
  report.status = status;
  return report;
}

function read(report: unknown): Extract<ScanReport, { state: 'read' }> {
  const parsed = parseScanReport(report);
  if (parsed.state !== 'read') {
    throw new Error(parsed.reason);
  }
  return parsed;
}

const CLEAN = read(withoutFindings(rawReport()));
const CLEAN_PREINSTALL = read(withoutFindings(rawReport('preinstall-report.json')));
const REAL = read(rawReport());
const REAL_PREINSTALL = read(rawReport('preinstall-report.json'));

function entries(report: ScanReport, preinstall: ScanReport = CLEAN_PREINSTALL): ReportEntry[] {
  return [
    { node: '22.13.0', kind: 'security-report', report },
    { node: '22.13.0', kind: 'security-preinstall', report: preinstall },
  ];
}

const EMPTY_QUEUE: DependabotQueue = { state: 'read', pulls: [] };

/** A run where every scan completed with nothing to report, but what `overrides` changes. */
function weeklyRun(overrides: Partial<WeeklyRun> = {}): WeeklyRun {
  return {
    context: CONTEXT,
    audit: { result: 'success', reports: entries(CLEAN) },
    gitleaks: { result: 'success', findings: 0 },
    trufflehog: { result: 'success', verified: 0 },
    dependabot: EMPTY_QUEUE,
    ...overrides,
  };
}

function withReports(report: ScanReport, preinstall?: ScanReport): Partial<WeeklyRun> {
  return { audit: { result: 'success', reports: entries(report, preinstall) } };
}

/** The audit of a run whose full scan wrote `report`, with a clean scan before install. */
function reportsOf(report: unknown): Partial<WeeklyRun> {
  const parsed = read(report);
  return withReports(parsed);
}

/** A run where the full scan wrote `report` and every other scan had nothing to report. */
function runOf(report: unknown): WeeklyRun {
  return weeklyRun(reportsOf(report));
}

const REAL_RUN = weeklyRun(withReports(REAL, REAL_PREINSTALL));
const FIXTURE_QUEUE = parseDependabot(JSON.parse(fixtureText('dependabot.json')), NOW);

function invalidLane(): RawLane {
  return { ...laneOf(rawReport(), 'locked-runtime'), status: 'INVALID', scans: [] };
}

function cleanReport(): RawReport {
  return withoutFindings(rawReport());
}

/** A finding with the HIGH severity, `fixedVersions` and the installed `versions`. */
function finding(fixedVersions: string, versions: string[], fixable = true): Finding {
  return {
    id: 'GHSA-1',
    package: 'pkg',
    versions,
    severity: 'HIGH',
    fixable,
    fixedVersions,
    consumerRisk: [],
    raiseFloor: null,
  };
}

/** One verified TruffleHog line, with a Raw value the notice must never show. */
function verified(fields: Record<string, unknown>): string {
  return JSON.stringify({ Verified: true, DetectorName: 'AWS', Raw: 'RAW-MARKER', ...fields });
}

const GIT_LOCATION = { file: 'a.ts', line: 1, commit: 'abcdef0' };

function section(text: string): Block {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

function blockText(block: Block): string {
  if ('text' in block) {
    return block.text.text;
  }
  if ('fields' in block) {
    return block.fields.map((entry) => entry.text).join('\n');
  }
  return block.elements.map((element) => element.text).join(' ');
}

/** The text of the section whose text starts with `title`. */
function sectionStarting(payload: SlackPayload, title: string): string | undefined {
  return payload.blocks.map((block) => blockText(block)).find((text) => text.startsWith(title));
}

function field(run: WeeklyRun, title: string): string {
  const fields = buildWeeklyPayload(run).blocks.find((block) => 'fields' in block);
  const text = fields && 'fields' in fields ? fields.fields.map((entry) => entry.text) : [];
  const found = text.find((entry) => entry.startsWith(`*${title}*\n`));
  if (found === undefined) {
    throw new Error(`No ${title} field`);
  }
  return found.slice(title.length + 3);
}

function laneSection(run: WeeklyRun, node = '22.13.0'): string {
  return sectionStarting(buildWeeklyPayload(run), `*Dependency scan, Node ${node}*\n`) ?? '';
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'slack-security-'));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function write(path: string, content: unknown): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString();
}

function pull(number: number, days: number, title = `Bump package ${number}`): RawFinding {
  return {
    number,
    title,
    url: `${REPO}/pull/${number}`,
    createdAt: daysAgo(days),
  };
}

describe('reading report.json', () => {
  test('the real full scan: five lanes, each finding as the scan wrote it', () => {
    expect(REAL.status).toBe('PASS');
    expect(REAL.consumerRisk).toBe(0);
    expect(REAL.lanes.map((lane) => [lane.name, lane.status])).toStrictEqual([
      ['locked-runtime', 'PASS'],
      ['development-tooling', 'PASS'],
      ['migration-skill', 'PASS'],
      ['minimum-runtime', 'PASS'],
      ['newest-runtime', 'PASS'],
    ]);
    const [, tooling] = REAL.lanes;
    expect(tooling?.scans.map((scan) => scan.scanner)).toStrictEqual(['pnpm', 'trivy']);
    expect(tooling?.scans[0]?.findings[0]).toStrictEqual({
      id: 'GHSA-g3hv-75wg-m249',
      package: 'minimatch',
      versions: ['10.2.6'],
      severity: 'MODERATE',
      fixable: true,
      fixedVersions: '>=11.0.1',
      consumerRisk: [],
      raiseFloor: null,
    } satisfies Finding);
  });

  test('the real scan before install: three lanes', () => {
    expect(REAL_PREINSTALL.lanes.map((lane) => lane.name)).toStrictEqual([
      'locked-runtime',
      'development-tooling',
      'migration-skill',
    ]);
  });

  test("a finding's consumer risk, raised floor and severity spelling are kept", () => {
    const report = reportWith('minimum-runtime', [
      advisory({
        severity: 'medium',
        consumerRisk: ['permitio@3.0.0 allows axios@^1.22.0'],
        raiseFloor: 'permitio@3.0.1',
      }),
      advisory({ id: 'GHSA-2', severity: 'something else' }),
      advisory({ id: 'GHSA-3', severity: 'CRITICAL' }),
    ]);
    const findings = read(report).lanes[3]?.scans[0]?.findings ?? [];
    expect(findings.map((entry) => entry.severity)).toStrictEqual([
      'MODERATE',
      'UNKNOWN',
      'CRITICAL',
    ]);
    expect(findings[0]).toMatchObject({
      consumerRisk: ['permitio@3.0.0 allows axios@^1.22.0'],
      raiseFloor: 'permitio@3.0.1',
    });
  });

  test.each([
    ['a JSON array', [], 'it is not a JSON object'],
    ['an unknown status', { ...rawReport(), status: 'toString' }, 'it has a status that is not'],
    ['no lanes', { ...rawReport(), lanes: [] }, 'it lists no lane'],
    ['lanes that are not a list', { ...rawReport(), lanes: {} }, 'it has no lanes list'],
    ['a lane with no name', { ...rawReport(), lanes: [{ status: 'PASS' }] }, 'lane 1 has no name'],
    [
      'a lane with no scans',
      { ...rawReport(), lanes: [{ name: 'locked-runtime', status: 'PASS' }] },
      'lane locked-runtime has no scans list',
    ],
    [
      'a finding that does not say whether it is fixable',
      reportWith('locked-runtime', [advisory({ fixable: 'yes' })]),
      'lane locked-runtime scan 1 finding 1 does not say whether it is fixable',
    ],
    [
      'a finding with no package',
      reportWith('locked-runtime', [advisory({ package: '' })]),
      'lane locked-runtime scan 1 finding 1 has no package',
    ],
    [
      'versions that are not strings',
      reportWith('locked-runtime', [advisory({ versions: [1] })]),
      'lane locked-runtime scan 1 finding 1 versions is not a list of strings',
    ],
    ['a negative consumer risk', { ...rawReport(), consumerRisk: -1 }, 'its consumerRisk'],
  ])('a report with %s did not complete', (_name, report, reason) => {
    const parsed = parseScanReport(report);
    expect(parsed.state).toBe('not-completed');
    expect(parsed.state === 'not-completed' ? parsed.reason : '').toContain(
      `report.json is not a dependency scan report: ${reason}`,
    );
  });

  test.each([
    ['missing', undefined, 'report.json is missing'],
    ['empty', '', 'report.json is not JSON'],
    ['cut short', '{"status": "PASS", "lan', 'report.json is not JSON'],
  ])('a report.json that is %s did not complete', async (_name, content, reason) => {
    const path = join(await tempDir(), 'report.json');
    if (content !== undefined) {
      await write(path, content);
    }
    expect(await readScanReport(path)).toStrictEqual({ state: 'not-completed', reason });
  });

  test('a report.json that cannot be read names the error code only', async () => {
    const dir = await tempDir();
    await mkdir(join(dir, 'report.json'));
    expect(await readScanReport(join(dir, 'report.json'))).toStrictEqual({
      state: 'not-completed',
      reason: 'report.json cannot be read: Error (EISDIR)',
    });
  });

  test("the artifacts' layout: each Node version's report, then its preinstall scan", async () => {
    const dir = await tempDir();
    const scanned = join(dir, 'dependency-security-22.13.0');
    await write(join(scanned, 'security-report', 'report.json'), rawReport());
    await write(
      join(scanned, 'security-preinstall', 'report.json'),
      rawReport('preinstall-report.json'),
    );
    await write(join(dir, 'dependency-security-24.0.0', 'security-report', 'report.json'), '{');
    const reports = await readAuditReports(dir, ['22.13.0', '24.0.0']);
    expect(reports.map(({ node, kind, report }) => [node, kind, report.state])).toStrictEqual([
      ['22.13.0', 'security-report', 'read'],
      ['22.13.0', 'security-preinstall', 'read'],
      ['24.0.0', 'security-report', 'not-completed'],
      ['24.0.0', 'security-preinstall', 'not-completed'],
    ]);
    expect(reports[3]?.report).toStrictEqual({
      state: 'not-completed',
      reason: 'report.json is missing',
    });
  });
});

describe('versions and fixes', () => {
  test('compareVersions compares numeric parts numerically', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.2', '1.2.1')).toBeLessThan(0);
    expect(compareVersions('1.2.0', '1.2')).toBe(0);
    expect(compareVersions('1.0.0+build.1', '1.0.0+build.2')).toBe(0);
  });

  test('compareVersions orders prereleases as semver does', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (const [index, version] of ordered.entries()) {
      for (const [other, otherVersion] of ordered.entries()) {
        expect(
          Math.sign(compareVersions(version, otherVersion)),
          `${version} vs ${otherVersion}`,
        ).toBe(Math.sign(index - other));
      }
    }
  });

  test.each([
    ['>=1.2.3', ['1.0.0'], '1.2.3'],
    ['>=1.2.3 <2.0.0 || >=2.1.0', ['2.0.5'], '2.1.0'],
    ['1.2.4, 2.0.1', ['2.0.0'], '2.0.1'],
    ['1.2.4, 2.0.1', ['1.0.0'], '1.2.4'],
    ['>=2.0.0-rc.2', ['2.0.0-rc.1'], '2.0.0-rc.2'],
    ['>=2.0.0', ['3.0.0'], null],
    ['', ['1.0.0'], null],
    ['>=1.5.0', ['1.0.0', '1.4.0'], '1.5.0'],
  ])('the lowest fix of %s above %j is %s', (fixedVersions, versions, expected) => {
    expect(lowestFix(finding(fixedVersions, versions))).toBe(expected);
  });

  test('an unfixable finding has no fix', () => {
    expect(lowestFix(finding('<0.0.0', ['1.0.0'], false))).toBeNull();
  });
});

describe('the severity policy', () => {
  test('NOTHING: every scan completed with nothing to report', () => {
    expect(assess(weeklyRun())).toStrictEqual({ level: 'NOTHING', summary: [] });
  });

  test.each([
    ['a HIGH advisory', [advisory()], 'PASS'],
    ['a fixable HIGH advisory that fails its lane', [advisory()], 'FAIL'],
    ['a CRITICAL advisory', [advisory({ severity: 'critical' })], 'PASS'],
    [
      'a HIGH advisory with no fix',
      [advisory({ fixable: false, fixedVersions: '<0.0.0' })],
      'PASS',
    ],
    [
      'a CRITICAL consumer-risk advisory',
      [advisory({ severity: 'critical', consumerRisk: ['permitio@3.0.0 allows axios@^1.0.0'] })],
      'PASS',
    ],
  ])('ALERT: %s in a lane', (_name, findings, status) => {
    const run = runOf(reportWith('minimum-runtime', findings, status));
    expect(assess(run)).toStrictEqual({
      level: 'ALERT',
      summary: ['HIGH/CRITICAL advisories in 1 package'],
    });
  });

  test('ALERT: a HIGH advisory in the scan before install', () => {
    const preinstall = withoutFindings(rawReport('preinstall-report.json'));
    laneOf(preinstall, 'development-tooling').scans[1]?.findings.push(advisory({ id: 'CVE-1' }));
    const run = weeklyRun(withReports(CLEAN, read(preinstall)));
    expect(assess(run).level).toBe('ALERT');
  });

  test('ALERT: a verified secret, even with a scan job that failed for it', () => {
    const run = weeklyRun({ trufflehog: { result: 'failure', verified: 2 } });
    expect(assess(run)).toStrictEqual({ level: 'ALERT', summary: ['2 verified secrets'] });
  });

  test.each(['moderate', 'low', 'unknown', 'info'])('NOTICE: a %s advisory', (severity) => {
    const run = runOf(reportWith('locked-runtime', [advisory({ severity })]));
    expect(assess(run)).toStrictEqual({
      level: 'NOTICE',
      summary: ['advisories below HIGH in 1 package'],
    });
  });

  test('NOTICE: the real reports, with advisories below HIGH in three packages', () => {
    expect(assess(REAL_RUN)).toStrictEqual({
      level: 'NOTICE',
      summary: ['advisories below HIGH in 3 packages'],
    });
  });

  test.each<[string, Partial<WeeklyRun>, string]>([
    [
      'gitleaks findings',
      { gitleaks: { result: 'success', findings: 2 } },
      '2 gitleaks findings to review',
    ],
    [
      'open Dependabot pull requests',
      { dependabot: parseDependabot([pull(1, 3), pull(2, 20)], NOW) },
      '2 open Dependabot pull requests (1 stale)',
    ],
    [
      'one fresh Dependabot pull request',
      { dependabot: parseDependabot([pull(1, 3)], NOW) },
      '1 open Dependabot pull request',
    ],
    [
      'a Dependabot queue that was not counted',
      { dependabot: { state: 'not-counted', reason: 'the pull request list is missing' } },
      'a Dependabot queue that was not counted',
    ],
    [
      'a dependency scan job that failed',
      { audit: { result: 'failure', reports: entries(CLEAN) } },
      'the dependency scan did not complete',
    ],
    [
      'a dependency scan job that was cancelled',
      { audit: { result: 'cancelled', reports: entries(CLEAN) } },
      'the dependency scan did not complete',
    ],
    [
      'a scan directory with no report',
      withReports(CLEAN, { state: 'not-completed', reason: 'report.json is missing' }),
      'the dependency scan did not complete',
    ],
    [
      'an INVALID lane',
      reportsOf({ ...rawReport(), lanes: [invalidLane()] }),
      'the dependency scan did not complete',
    ],
    [
      'an INVALID report',
      reportsOf({ ...cleanReport(), status: 'INVALID' }),
      'the dependency scan did not complete',
    ],
    [
      'TruffleHog that stopped before counting',
      { trufflehog: { result: 'success', verified: null } },
      'TruffleHog did not complete',
    ],
    [
      'TruffleHog cancelled',
      { trufflehog: { result: 'cancelled', verified: 0 } },
      'TruffleHog did not complete',
    ],
    [
      'gitleaks that stopped before counting',
      { gitleaks: { result: 'failure', findings: null } },
      'gitleaks did not complete',
    ],
    [
      'a gitleaks upload that did not finish',
      { gitleaks: { result: 'failure', findings: 0 } },
      'a gitleaks upload to code scanning that did not finish',
    ],
  ])('NOTICE: %s', (_name, overrides, summary) => {
    expect(assess(weeklyRun(overrides))).toStrictEqual({ level: 'NOTICE', summary: [summary] });
  });

  test('the summary lists what needs attention, worst first', () => {
    const report = reportWith('locked-runtime', [advisory()]);
    const run = weeklyRun({
      ...reportsOf(report),
      gitleaks: { result: 'success', findings: 1 },
      trufflehog: { result: 'failure', verified: 1 },
      dependabot: { state: 'not-counted', reason: 'x' },
    });
    expect(assess(run)).toStrictEqual({
      level: 'ALERT',
      summary: [
        'HIGH/CRITICAL advisories in 1 package',
        '1 verified secret',
        '1 gitleaks finding to review',
        'a Dependabot queue that was not counted',
      ],
    });
  });

  test('every scan that did not complete is named', () => {
    const run = weeklyRun({
      audit: { result: 'skipped', reports: entries(CLEAN) },
      gitleaks: { result: 'skipped', findings: null },
      trufflehog: { result: 'skipped', verified: null },
    });
    expect(assess(run).summary).toStrictEqual([
      'the dependency scan, TruffleHog and gitleaks did not complete',
    ]);
  });
});

describe('the weekly message', () => {
  test('ALERT: the alert icon and a headline that starts with "Security alert:"', () => {
    const report = reportWith('locked-runtime', [advisory()], 'FAIL');
    const payload = buildWeeklyPayload(runOf(report));
    expect(payload.text).toBe(
      ':rotating_light: Security alert: weekly security scan of permitio/permit-node: ' +
        'HIGH/CRITICAL advisories in 1 package.',
    );
    expect(blockText(payload.blocks[0] ?? section(''))).toBe(
      ':rotating_light: *Security alert: weekly security scan of permitio/permit-node*: ' +
        'HIGH/CRITICAL advisories in 1 package.',
    );
    expect(payload.text).not.toMatch(/<!|@(?:here|channel|everyone)/iu);
  });

  test('NOTICE: the notice icon and what needs attention', () => {
    const payload = buildWeeklyPayload({ ...REAL_RUN, dependabot: FIXTURE_QUEUE });
    expect(payload.text).toBe(
      ':large_orange_diamond: Weekly security scan of permitio/permit-node: advisories below ' +
        'HIGH in 3 packages, 3 open Dependabot pull requests (2 stale).',
    );
    expect(payload).toMatchObject({ unfurl_links: false, unfurl_media: false });
  });

  test('the blocks: headline, fields, lanes per Node version, packages, stale PRs, the run', () => {
    const run = weeklyRun({
      audit: {
        result: 'success',
        reports: [
          ...entries(REAL, REAL_PREINSTALL),
          ...entries(CLEAN).map((entry) => ({ ...entry, node: '24.0.0' })),
        ],
      },
      dependabot: FIXTURE_QUEUE,
    });
    const payload = buildWeeklyPayload(run);
    const titles = payload.blocks.map((block) => blockText(block).split('\n')[0]);
    expect(titles).toStrictEqual([
      expect.stringMatching(/^:large_orange_diamond: \*Weekly security scan/u),
      '*Dependency audit*',
      '*Dependency scan, Node 22.13.0*',
      '*Dependency scan, Node 24.0.0*',
      '*Packages with an advisory*',
      '*Dependabot pull requests open 14 days or more*',
      expect.stringMatching(/^Branch `main` · Commit /u),
    ]);
    const [, fields] = payload.blocks;
    expect(
      fields && 'fields' in fields ? fields.fields.map((entry) => entry.text.split('\n')[0]) : [],
    ).toStrictEqual([
      '*Dependency audit*',
      '*TruffleHog (verified secrets)*',
      '*gitleaks (whole history)*',
      '*Dependabot queue*',
    ]);
  });

  test("the real reports' lanes: status, findings per scanner and by severity", () => {
    expect(laneSection(REAL_RUN)).toBe(
      [
        '*Dependency scan, Node 22.13.0*',
        '`security-report` PASS',
        '• :white_check_mark: locked-runtime PASS: no findings.',
        '• :large_orange_diamond: development-tooling PASS: 4 findings (pnpm 2, trivy 2): ' +
          '4 MODERATE.',
        '• :white_check_mark: migration-skill PASS: no findings.',
        '• :large_orange_diamond: minimum-runtime PASS: 4 findings (pnpm 2, trivy 2): ' +
          '2 MODERATE, 2 LOW.',
        '• :white_check_mark: newest-runtime PASS: no findings.',
        '`security-preinstall` PASS',
        '• :white_check_mark: locked-runtime PASS: no findings.',
        '• :large_orange_diamond: development-tooling PASS: 4 findings (pnpm 2, trivy 2): ' +
          '4 MODERATE.',
        '• :white_check_mark: migration-skill PASS: no findings.',
      ].join('\n'),
    );
  });

  test('a FAIL lane, with findings that have no fix and unresolved consumer risk', () => {
    const report = reportWith(
      'minimum-runtime',
      [
        advisory({ severity: 'critical', consumerRisk: ['permitio@3.0.0 allows axios@^1.22.0'] }),
        advisory({ id: 'GHSA-2', fixable: false, fixedVersions: '<0.0.0' }),
        advisory({ id: 'GHSA-3', severity: 'low', package: 'debug' }),
      ],
      'FAIL',
    );
    report.consumerRisk = 1;
    const lines = laneSection(runOf(report)).split('\n');
    expect(lines).toContain('`security-report` FAIL');
    expect(lines).toContain(
      '• :rotating_light: minimum-runtime FAIL: 3 findings (pnpm 3, trivy 0): 1 CRITICAL, ' +
        '1 HIGH, 1 LOW; 1 with no fix; 1 unresolved consumer risk.',
    );
    expect(lines).toContain('• Unresolved consumer risk: 1 finding in the lowest tree.');
  });

  test('an INVALID lane says why it did not complete, and what it found before', () => {
    const report = rawReport();
    const newest = laneOf(report, 'newest-runtime');
    newest.status = 'INVALID';
    newest.errors = [
      'trivy: Trivy did not complete.',
      'The minimum consumer lock differs from the computed lowest tree.',
      'A third error.',
    ];
    newest.scans = [{ scanner: 'pnpm', findings: [advisory({ severity: 'moderate' })] }];
    report.status = 'INVALID';
    expect(laneSection(runOf(report))).toContain(
      '\n• :warning: newest-runtime INVALID, did not complete: trivy: Trivy did not complete; ' +
        'The minimum consumer lock differs from the computed lowest tree (and 1 more). ' +
        'Before it stopped: 1 finding (pnpm 1): 1 MODERATE.\n',
    );
  });

  test("a scan that failed in setup: the audit's own INVALID report", () => {
    const setup = read({
      status: 'INVALID',
      node: 'v22.13.0',
      pnpm: '',
      lanes: [
        {
          name: 'setup',
          status: 'INVALID',
          scans: [],
          errors: ['Install Trivy 0.74.0 before scanning.'],
        },
      ],
      artifact: null,
      consumerRisk: 0,
    });
    const run = weeklyRun(withReports(setup));
    expect(laneSection(run)).toContain(
      '`security-report` INVALID\n• :warning: setup INVALID, did not complete: ' +
        'Install Trivy 0.74.0 before scanning.\n',
    );
    expect(field(run, 'Dependency audit')).toBe(
      ':warning: *INVALID*. No findings in 4 lanes. 1 lane is INVALID.',
    );
  });

  test('an INVALID lane that gave no reason says so', () => {
    const report = rawReport();
    laneOf(report, 'locked-runtime').status = 'INVALID';
    laneOf(report, 'locked-runtime').errors = [];
    expect(laneSection(runOf(report))).toContain(
      '• :warning: locked-runtime INVALID, did not complete: it gave no reason.',
    );
  });

  test('a scan directory with no readable report is shown as not completed', () => {
    const run = weeklyRun({
      audit: {
        result: 'failure',
        reports: entries(CLEAN, { state: 'not-completed', reason: 'report.json is not JSON' }),
      },
    });
    expect(laneSection(run)).toContain(
      '\n`security-preinstall` :warning: did not complete: report.json is not JSON.',
    );
    expect(field(run, 'Dependency audit')).toBe(
      ':warning: *INVALID*. No findings in 5 lanes. 1 of 2 reports did not complete. ' +
        "The scan job's result is failure.",
    );
  });

  test('no readable report at all: no claim about findings', () => {
    const missing: ScanReport = { state: 'not-completed', reason: 'report.json is missing' };
    const run = weeklyRun({ audit: { result: 'success', reports: entries(missing, missing) } });
    expect(field(run, 'Dependency audit')).toBe(
      ':warning: *INVALID*. 2 of 2 reports did not complete.',
    );
  });

  const failing = reportWith(
    'locked-runtime',
    [advisory(), advisory({ id: 'x', package: 'y', severity: 'low' })],
    'FAIL',
  );

  test.each<[string, Partial<WeeklyRun>, string]>([
    ['clean', {}, ':white_check_mark: *PASS*. No findings in 8 lanes.'],
    [
      'real',
      withReports(REAL, REAL_PREINSTALL),
      ':large_orange_diamond: *PASS*. Advisories below HIGH in 3 packages.',
    ],
    [
      'failing',
      reportsOf(failing),
      ':rotating_light: *FAIL*. HIGH/CRITICAL advisories in 1 package. ' +
        'Advisories below HIGH in 1 package.',
    ],
  ])('the Dependency audit field of a %s scan', (_name, overrides, expected) => {
    expect(field(weeklyRun(overrides), 'Dependency audit')).toBe(expected);
  });

  test("the real reports' packages: versions, worst severity, ids, the fix and the lanes", () => {
    const payload = buildWeeklyPayload(REAL_RUN);
    expect(sectionStarting(payload, '*Packages')).toBe(
      [
        '*Packages with an advisory*',
        '• `debug` 4.0.0 — LOW — CVE-2017-16137, GHSA-gxpj-cx7g-858c — upgrade to `4.3.1` — ' +
          'in minimum-runtime',
        '• `fast-copy` 3.0.0 — MODERATE — GHSA-jggr-w7fw-pc2j — upgrade to `3.1.0` — ' +
          'in minimum-runtime',
        '• `minimatch` 10.2.6 — MODERATE — CVE-2026-118764, CVE-2026-140006, ' +
          'GHSA-c859-jr93-m5j4 +1 more — upgrade to `11.0.8` — in development-tooling',
      ].join('\n'),
    );
  });

  test('only the packages with a HIGH/CRITICAL advisory when there are any', () => {
    const report = rawReport();
    laneOf(report, 'locked-runtime').scans[0]?.findings.push(
      advisory({
        consumerRisk: ['permitio@3.0.0 allows axios@^1.22.0'],
        raiseFloor: 'permitio@3.0.1',
      }),
      advisory({ id: 'GHSA-9', fixable: false, fixedVersions: '<0.0.0' }),
    );
    const payload = buildWeeklyPayload(runOf(report));
    expect(sectionStarting(payload, '*Packages')).toBe(
      '*Packages with a HIGH/CRITICAL advisory*\n' +
        '• `axios` 1.22.0 — HIGH — GHSA-1111-2222-3333, GHSA-9 — upgrade to `1.22.1` ' +
        '(1 advisory with no known fix) — in locked-runtime; unresolved consumer risk: ' +
        'permitio@3.0.0 allows axios@^1.22.0; raise the floor with `permitio@3.0.1`',
    );
  });

  test('a package with no known fix says so', () => {
    const report = reportWith('locked-runtime', [
      advisory({ fixable: false, fixedVersions: '<0.0.0' }),
    ]);
    const payload = buildWeeklyPayload(runOf(report));
    expect(sectionStarting(payload, '*Packages')).toContain(
      '— HIGH — GHSA-1111-2222-3333 — no known fix —',
    );
  });

  test('more than ten packages: ten lines, then how many more', () => {
    const findings = Array.from({ length: 12 }, (_, index) =>
      advisory({ package: `pkg-${String(index).padStart(2, '0')}`, severity: 'low' }),
    );
    const payload = buildWeeklyPayload(runOf(reportWith('locked-runtime', findings)));
    const lines = sectionStarting(payload, '*Packages')?.split('\n') ?? [];
    expect(lines).toHaveLength(12);
    expect(lines.at(-1)).toBe('…and 2 more.');
  });

  test('untrusted text from the reports can neither ping, link nor format', () => {
    const report = reportWith('locked-runtime', [
      advisory({
        package: '<!channel>`pkg`',
        versions: ['1.0.0 @here'],
        id: '*GHSA*_<https://evil.example|x>',
        consumerRisk: ['@everyone <!here>'],
      }),
    ]);
    laneOf(report, 'newest-runtime').name = '<!subteam^S1> *lane*';
    const json = JSON.stringify(buildWeeklyPayload(runOf(report)));
    expect(json).not.toMatch(/<!|@(?:here|channel|everyone)|<https:\/\/evil/iu);
    expect(json).toContain(`\`&lt;!channel&gt;${BACKTICK}pkg${BACKTICK}\``);
    expect(json).toContain(`&lt;!subteam^S1&gt; ${ASTERISK}lane${ASTERISK}`);
    expect(json).toContain(`@${ZERO_WIDTH_SPACE}everyone &lt;!here&gt;`);
  });

  test("every section fits Slack's limits, however much the reports hold", () => {
    const report = rawReport();
    report.lanes = Array.from({ length: 40 }, (_, index) => ({
      name: `lane-${index}`,
      status: 'INVALID',
      scans: [],
      errors: ['x'.repeat(500), 'y'.repeat(500)],
    }));
    report.status = 'INVALID';
    const findings = Array.from({ length: 30 }, (_, index) =>
      advisory({ package: `${'p'.repeat(90)}${index}`, id: 'i'.repeat(300) }),
    );
    laneOf(report, 'lane-0').scans = [{ scanner: 'pnpm', findings }];
    const payload = buildWeeklyPayload(runOf(report));
    for (const block of payload.blocks) {
      if ('fields' in block) {
        for (const entry of block.fields) {
          expect(entry.text.length).toBeLessThanOrEqual(2000);
        }
      } else {
        expect(blockText(block).length).toBeLessThanOrEqual(3000);
      }
    }
    expect(payload.blocks.length).toBeLessThanOrEqual(50);
  });

  test('a branch name cannot format, link or ping', () => {
    const context = runContext({ ...RUNNER, GITHUB_REF_NAME: '<!here> *x*' });
    const payload = buildWeeklyPayload(
      weeklyRun({ context, gitleaks: { result: 'success', findings: 1 } }),
    );
    expect(blockText(payload.blocks.at(-1) ?? section(''))).toMatch(
      /^Branch `&lt;!here&gt; \*x\*` · Commit </u,
    );
  });
});

describe('the TruffleHog and gitleaks fields', () => {
  test.each<[WeeklyRun['trufflehog'], string]>([
    [
      { result: 'failure', verified: 2 },
      ':rotating_light: 2 secrets in the history still work. Where each one is goes to this ' +
        'channel in its own message, never to the public log. Revoke each one where it was issued.',
    ],
    [{ result: 'success', verified: 1 }, ':rotating_light: 1 secret in the history still works.'],
    [{ result: 'success', verified: 0 }, ':white_check_mark: No verified secret in the history.'],
    [
      { result: 'failure', verified: null },
      ':warning: Not counted (job failure): the history was not scanned.',
    ],
    [
      { result: 'failure', verified: 0 },
      ":warning: Did not complete: the history was not scanned. The run's log says why.",
    ],
    [{ result: 'cancelled', verified: 0 }, ':warning: Cancelled: the history was not scanned.'],
    [{ result: 'skipped', verified: 0 }, ':warning: Skipped: the history was not scanned.'],
  ])('TruffleHog %j', (trufflehog, expected) => {
    expect(field(weeklyRun({ trufflehog }), 'TruffleHog (verified secrets)')).toContain(expected);
  });

  test.each<[WeeklyRun['gitleaks'], string]>([
    [{ result: 'success', findings: 0 }, ':white_check_mark: No finding in the history.'],
    [{ result: 'success', findings: 3 }, ':mag: 3 findings in code scanning to review.'],
    [{ result: 'success', findings: 1 }, ':mag: 1 finding in code scanning to review.'],
    [
      { result: 'failure', findings: null },
      ':x: Not counted (job failure): the history was not scanned.',
    ],
    [
      { result: 'skipped', findings: null },
      ':warning: Not counted (job skipped): the history was not scanned.',
    ],
    [
      { result: 'failure', findings: 2 },
      ':warning: 2 findings in the history, but the upload to code scanning did not finish ' +
        '(job failure), so its alerts are not up to date.',
    ],
    [
      { result: 'cancelled', findings: 0 },
      ':warning: No finding in the history, but the upload to code scanning did not finish ' +
        '(job cancelled), so its alerts are not up to date.',
    ],
  ])('gitleaks %j', (gitleaks, expected) => {
    expect(field(weeklyRun({ gitleaks }), 'gitleaks (whole history)')).toBe(expected);
  });
});

describe('the Dependabot queue', () => {
  test('the open count, the stale count and the oldest age', () => {
    const queue = FIXTURE_QUEUE;
    expect(
      queue.state === 'read' ? queue.pulls.map((entry) => [entry.number, entry.days]) : [],
    ).toStrictEqual([
      [141, 12],
      [137, 14],
      [120, 30],
    ]);
    expect(field(weeklyRun({ dependabot: queue }), 'Dependabot queue')).toBe(
      ':warning: 3 open pull requests, 2 stale (14+ days), the oldest 30 days old.',
    );
  });

  test('each stale pull request, oldest first: number, link, escaped title and age', () => {
    const queue = FIXTURE_QUEUE;
    const payload = buildWeeklyPayload(weeklyRun({ dependabot: queue }));
    expect(sectionStarting(payload, '*Dependabot pull requests')).toBe(
      [
        `*Dependabot pull requests open ${STALE_PULL_REQUEST_DAYS} days or more*`,
        `• <${REPO}/pull/120|#120> chore(deps): bump &lt;!channel&gt; ${ASTERISK}pino${ASTERISK} ` +
          `from 8.21.0 to 9.0.0 @${ZERO_WIDTH_SPACE}here (30 days)`,
        `• <${REPO}/pull/137|#137> chore(deps): bump axios from 1.22.0 to 1.22.1 (14 days)`,
      ].join('\n'),
    );
  });

  test('stale starts at 14 days: 13 days is not, and a future date is 0 days old', () => {
    const queue = parseDependabot([pull(1, 13.99), pull(2, 14), pull(3, -2)], NOW);
    expect(queue.state === 'read' ? queue.pulls.map((entry) => entry.days) : []).toStrictEqual([
      13, 14, 0,
    ]);
    expect(field(weeklyRun({ dependabot: queue }), 'Dependabot queue')).toBe(
      ':warning: 3 open pull requests, 1 stale (14+ days), the oldest 14 days old.',
    );
  });

  test('fresh pull requests only: no stale list', () => {
    const queue = parseDependabot([pull(1, 2)], NOW);
    const run = weeklyRun({ dependabot: queue });
    expect(field(run, 'Dependabot queue')).toBe(
      ':inbox_tray: 1 open pull request, 0 stale (14+ days), the oldest 2 days old.',
    );
    expect(sectionStarting(buildWeeklyPayload(run), '*Dependabot pull requests')).toBeUndefined();
  });

  test('an empty queue', () => {
    expect(field(weeklyRun(), 'Dependabot queue')).toBe(':white_check_mark: No open pull request.');
  });

  test.each([
    ['not a list', { pulls: [] }, 'the pull request list is not a JSON array'],
    ['an entry that is not an object', [null], 'pull request 1 is not an object'],
    ['no number', [{ ...pull(1, 1), number: 0 }], 'pull request 1 has no number'],
    ['no title', [pull(1, 1), { ...pull(2, 1), title: 2 }], 'pull request 2 has no title'],
    [
      'an http URL',
      [{ ...pull(1, 1), url: 'http://github.com/x' }],
      'pull request 1 has no https URL',
    ],
    ['no date', [{ ...pull(1, 1), createdAt: 'soon' }], 'pull request 1 has no createdAt date'],
  ])('a list with %s was not counted', (_name, value, reason) => {
    const queue = parseDependabot(value, NOW);
    expect(queue).toStrictEqual({ state: 'not-counted', reason });
    expect(field(weeklyRun({ dependabot: queue }), 'Dependabot queue')).toBe(
      `:grey_question: Not counted: ${reason}.`,
    );
  });

  test.each([
    ['missing', undefined, 'the pull request list is missing'],
    ['not JSON', '[{', 'the pull request list is not JSON'],
    ['empty', '', 'the pull request list is not JSON'],
  ])('a list file that is %s was not counted', async (_name, content, reason) => {
    const path = join(await tempDir(), 'dependabot.json');
    if (content !== undefined) {
      await write(path, content);
    }
    expect(await readDependabot(path, NOW)).toStrictEqual({ state: 'not-counted', reason });
  });

  test('the fixture file reads as three open pull requests', async () => {
    const queue = await readDependabot(join(FIXTURES, 'dependabot.json'), NOW);
    expect(queue.state === 'read' ? queue.pulls.length : 0).toBe(3);
  });
});

describe('the verified secrets', () => {
  const content = fixtureText('trufflehog.jsonl');

  test("only each verified secret's detector, file, line and commit", () => {
    const locations = parseTrufflehog(content);
    expect(locations).toStrictEqual([
      {
        detector: 'AWS',
        file: 'src/tests/fixtures/config.ts',
        line: 12,
        commit: '0123456789abcdef0123456789abcdef01234567',
      },
      {
        detector: 'Slack @here',
        file: 'docs/<!channel> `notes`_*draft*.md',
        line: 3,
        commit: '89abcdef0123456789abcdef0123456789abcdef',
      },
    ]);
    expect(JSON.stringify(locations)).not.toContain('MARKER');
  });

  test('the notice: an alert, one escaped line per location, then the run', () => {
    const payload = buildVerifiedSecretsPayload(CONTEXT, parseTrufflehog(content));
    expect(payload.text).toBe(
      ':rotating_light: Security alert: TruffleHog verified 2 secrets that still work in ' +
        'permitio/permit-node. Revoke each one where it was issued.',
    );
    expect(payload.blocks.map((block) => blockText(block))).toStrictEqual([
      ':rotating_light: *Security alert: TruffleHog verified 2 secrets that still work in ' +
        'permitio/permit-node.* Revoke each one where it was issued: removing it from the code ' +
        'does not, as it stays in the history.',
      `• AWS in \`src/tests/fixtures/config.ts\`, line 12, commit <${REPO}/commit/` +
        '0123456789abcdef0123456789abcdef01234567|0123456789ab>\n' +
        `• Slack @${ZERO_WIDTH_SPACE}here in \`docs/&lt;!channel&gt; ${BACKTICK}notes${BACKTICK}` +
        `_*draft*.md\`, line 3, commit <${REPO}/commit/` +
        '89abcdef0123456789abcdef0123456789abcdef|89abcdef0123>',
      expect.stringMatching(/^Branch `main` · Commit </u),
    ]);
    expect(JSON.stringify(payload)).not.toContain('MARKER');
  });

  test('one secret reads in the singular', () => {
    const [first] = parseTrufflehog(content);
    const payload = buildVerifiedSecretsPayload(CONTEXT, first === undefined ? [] : [first]);
    expect(payload.text).toContain('TruffleHog verified 1 secret that still works in');
  });

  test('many locations: as many as fit, then how many more', () => {
    const [first] = parseTrufflehog(content);
    const locations = Array.from({ length: 25 }, () => first).filter(
      (entry) => entry !== undefined,
    );
    const text = blockText(
      buildVerifiedSecretsPayload(CONTEXT, locations).blocks[1] ?? section(''),
    );
    const lines = text.split('\n');
    expect(text.length).toBeLessThanOrEqual(3000);
    expect(lines.length).toBeLessThanOrEqual(21);
    expect(lines.at(-1)).toBe(`…and ${25 - (lines.length - 1)} more.`);

    const twenty = buildVerifiedSecretsPayload(CONTEXT, locations.slice(0, 20));
    expect(blockText(twenty.blocks[1] ?? section(''))).toMatch(/…and \d+ more\.$/u);
    expect(twenty.text).toContain('TruffleHog verified 20 secrets');
  });

  test('up to twenty short locations are all listed', () => {
    const locations = Array.from({ length: 21 }, (_, index) => ({
      detector: 'AWS',
      file: `f${index}`,
      line: index,
      commit: 'abcdef0',
    }));
    const text = (count: number): string[] =>
      blockText(
        buildVerifiedSecretsPayload(CONTEXT, locations.slice(0, count)).blocks[1] ?? section(''),
      ).split('\n');
    expect(text(20)).toHaveLength(20);
    expect(text(21)).toHaveLength(21);
    expect(text(21).at(-1)).toBe('…and 1 more.');
  });

  test('no verified line: nothing to report', () => {
    const unverified = content.split('\n').filter((line) => line.includes('"Verified":false'));
    expect(parseTrufflehog(unverified.join('\n'))).toStrictEqual([]);
    expect(parseTrufflehog('')).toStrictEqual([]);
    expect(parseTrufflehog('\n\n')).toStrictEqual([]);
  });

  test.each([
    [
      'not JSON',
      `${verified({ SourceMetadata: { Data: { Git: GIT_LOCATION } } })}\n{"Raw":"RAW-MARKER",`,
      'LOCATIONS_FILE line 2 is not JSON.',
    ],
    ['not an object', '["RAW-MARKER"]', 'LOCATIONS_FILE line 1 is not a JSON object.'],
    ['no git location', verified({}), 'LOCATIONS_FILE line 1 has no git location'],
    [
      'no detector',
      verified({ DetectorName: '', SourceMetadata: { Data: { Git: GIT_LOCATION } } }),
      'LOCATIONS_FILE line 1 has no DetectorName.',
    ],
    [
      'no file',
      verified({ SourceMetadata: { Data: { Git: { ...GIT_LOCATION, file: '' } } } }),
      'LOCATIONS_FILE line 1 has no file.',
    ],
    [
      'no line',
      verified({ SourceMetadata: { Data: { Git: { ...GIT_LOCATION, line: -1 } } } }),
      'LOCATIONS_FILE line 1 has no line number.',
    ],
    [
      'no commit id',
      verified({ SourceMetadata: { Data: { Git: { ...GIT_LOCATION, commit: 'HEAD' } } } }),
      'LOCATIONS_FILE line 1 has no commit id.',
    ],
  ])('a line that is %s is an input error that never echoes the line', (_name, text, message) => {
    const failure = (() => {
      try {
        return parseTrufflehog(text);
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toMatchObject({ name: 'NoticeError', reason: 'input' });
    expect(String(failure)).toContain(message);
    expect(String(failure)).not.toContain('MARKER');
  });

  test('LOCATIONS_FILE: read, unset, missing, or not a file', async () => {
    const path = join(FIXTURES, 'trufflehog.jsonl');
    expect(await readSecretLocations({ LOCATIONS_FILE: path })).toHaveLength(2);
    await expect(readSecretLocations({})).rejects.toThrow('LOCATIONS_FILE is not set.');
    const dir = await tempDir();
    await expect(readSecretLocations({ LOCATIONS_FILE: join(dir, 'absent') })).rejects.toThrow(
      'LOCATIONS_FILE names a file that does not exist.',
    );
    await expect(readSecretLocations({ LOCATIONS_FILE: dir })).rejects.toThrow(
      'LOCATIONS_FILE cannot be read: Error (EISDIR).',
    );
  });
});
