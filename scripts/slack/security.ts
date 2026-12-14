/*
 * The security channel's notices, ported from permitio/docs
 * `.github/scripts/security-slack.ts`: the weekly scan of permit-node (the dependency scan's
 * report.json files, TruffleHog, gitleaks and the Dependabot queue) with its severity policy,
 * and where each verified secret is.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type Block,
  codeSpan,
  contextBlock,
  describeError,
  type Env,
  escapeMrkdwn,
  fitLines,
  type JobResult,
  jobResult,
  NoticeError,
  optionalCount,
  parseHttps,
  plural,
  required,
  type RunContext,
  section,
  slackLink,
  type SlackPayload,
} from '#scripts/slack/post.ts';

/** A Dependabot pull request open this many days or more is stale. */
export const STALE_PULL_REQUEST_DAYS = 14;
const DAY_MS = 86_400_000;
const MAX_PACKAGE_LINES = 10;
const MAX_STALE_LINES = 10;
const MAX_LANE_LINES = 30;
const MAX_LOCATION_LINES = 20;
const MAX_IDS = 3;

/** The scan directories each Node version's artifact holds, in the order the notice lists them. */
export const REPORT_KINDS = ['security-report', 'security-preinstall'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** Worst first. */
const SEVERITIES = ['CRITICAL', 'HIGH', 'MODERATE', 'LOW', 'INFO', 'UNKNOWN'] as const;
export type Severity = (typeof SEVERITIES)[number];

const SCAN_STATUSES = ['PASS', 'FAIL', 'INVALID'] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

/** One advisory one scanner reported, as `scripts/audit-dependencies.mjs` writes it. */
export interface Finding {
  readonly id: string;
  readonly package: string;
  readonly versions: readonly string[];
  readonly severity: Severity;
  readonly fixable: boolean;
  /** The patched range pnpm audit gives, such as `>=1.2.3`, or Trivy's fixed versions. */
  readonly fixedVersions: string;
  /** The ranges in the lowest tree that allow the version; empty when it is not consumer risk. */
  readonly consumerRisk: readonly string[];
  /** The SDK release that raises the floor past it, when one does. */
  readonly raiseFloor: string | null;
}

export interface Scan {
  readonly scanner: string;
  readonly findings: readonly Finding[];
}

export interface Lane {
  readonly name: string;
  readonly status: ScanStatus;
  readonly scans: readonly Scan[];
  readonly errors: readonly string[];
}

export type ScanReport =
  | {
      readonly state: 'read';
      readonly status: ScanStatus;
      readonly lanes: readonly Lane[];
      /** How many findings of the lowest tree are unresolved consumer risk. */
      readonly consumerRisk: number;
    }
  /** The scan left no report.json it could be read from; `reason` says why. */
  | { readonly state: 'not-completed'; readonly reason: string };

export interface ReportEntry {
  readonly node: string;
  readonly kind: ReportKind;
  readonly report: ScanReport;
}

export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly url: URL;
  /** Whole days since it was opened. */
  readonly days: number;
}

export type DependabotQueue =
  | { readonly state: 'read'; readonly pulls: readonly PullRequest[] }
  | { readonly state: 'not-counted'; readonly reason: string };

export interface WeeklyRun {
  readonly context: RunContext;
  readonly audit: { readonly result: JobResult; readonly reports: readonly ReportEntry[] };
  /** `findings`: what the scan counted; null when it stopped before counting. */
  readonly gitleaks: { readonly result: JobResult; readonly findings: number | null };
  /** `verified`: how many secrets the scan verified; null when it stopped before counting. */
  readonly trufflehog: { readonly result: JobResult; readonly verified: number | null };
  readonly dependabot: DependabotQueue;
}

/**
 * ALERT: a HIGH or CRITICAL advisory, or a verified secret. NOTICE: anything else worth a look.
 * NOTHING: every scan completed with nothing to report, so nothing is posted.
 */
export type Level = 'ALERT' | 'NOTICE' | 'NOTHING';

export interface Assessment {
  readonly level: Level;
  /** What needs attention, worst first, for the headline. */
  readonly summary: readonly string[];
}

export interface SecretLocation {
  readonly detector: string;
  readonly file: string;
  readonly line: number;
  readonly commit: string;
}

/** A report.json that is not in the shape `scripts/audit-dependencies.mjs` writes. */
class ShapeError extends Error {
  override name = 'ShapeError';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error ? Reflect.get(error, 'code') : undefined;
}

// ---------------------------------------------------------------------------
// Versions

interface Version {
  readonly core: readonly number[];
  readonly prerelease: readonly string[];
}

function parseVersion(version: string): Version {
  const [withoutBuild = ''] = version.split('+');
  const dash = withoutBuild.indexOf('-');
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return {
    core: core.split('.').map((part) => Math.trunc(Number(part)) || 0),
    prerelease: dash === -1 ? [] : withoutBuild.slice(dash + 1).split('.'),
  };
}

/** Semver's order of prerelease tags; a version with none is above any with one. */
function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) {
    return right.length - left.length;
  }
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const mine = left[index];
    const theirs = right[index];
    if (mine === undefined || theirs === undefined) {
      return mine === undefined ? -1 : 1;
    }
    const mineNumeric = /^\d+$/u.test(mine);
    const theirsNumeric = /^\d+$/u.test(theirs);
    if (mineNumeric && theirsNumeric && mine !== theirs) {
      return Number(mine) - Number(theirs);
    }
    if (mineNumeric !== theirsNumeric) {
      return mineNumeric ? -1 : 1;
    }
    if (mine !== theirs) {
      return mine < theirs ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compares versions as semver orders them: by their numeric parts, so 1.10.0 is above 1.9.0,
 * then by prerelease, so 2.0.0-rc.1 < 2.0.0-rc.2 < 2.0.0. Build metadata is ignored.
 *
 * @param left - A version.
 * @param right - Another version.
 * @returns Below 0 when `left` is lower, 0 when equal, above 0 when higher.
 */
export function compareVersions(left: string, right: string): number {
  const mine = parseVersion(left);
  const theirs = parseVersion(right);
  for (let index = 0; index < Math.max(mine.core.length, theirs.core.length); index += 1) {
    const difference = (mine.core[index] ?? 0) - (theirs.core[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return comparePrerelease(mine.prerelease, theirs.prerelease);
}

function lowest(versions: readonly string[]): string | null {
  let low: string | null = null;
  for (const version of versions) {
    if (low === null || compareVersions(version, low) < 0) {
      low = version;
    }
  }
  return low;
}

function highest(versions: readonly string[]): string | null {
  let high: string | null = null;
  for (const version of versions) {
    if (high === null || compareVersions(version, high) > 0) {
      high = version;
    }
  }
  return high;
}

const BARE_VERSION = /^v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)$/u;
const VERSION_FLOOR = />=\s*v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)/gu;

/**
 * The lowest version above the installed one that fixes a finding: Trivy's fixed versions
 * (`1.2.4, 2.0.1`) or each `>=` bound of pnpm audit's patched range (`>=1.2.4 <2.0.0 || >=2.0.1`).
 *
 * @param finding - A finding.
 * @returns The version, or null when the finding has no known fix above the installed version.
 */
export function lowestFix(finding: Finding): string | null {
  if (!finding.fixable) {
    return null;
  }
  const installed = lowest(finding.versions);
  const fixes = finding.fixedVersions.split(/\|\||,/u).flatMap((piece) => {
    const bare = BARE_VERSION.exec(piece.trim())?.groups?.['version'];
    if (bare !== undefined) {
      return [bare];
    }
    return [...piece.matchAll(VERSION_FLOOR)].flatMap((match) => match.groups?.['version'] ?? []);
  });
  return lowest(fixes.filter((fix) => installed === null || compareVersions(fix, installed) > 0));
}

// ---------------------------------------------------------------------------
// The dependency scan's report.json

function text(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value === '') {
    throw new ShapeError(`${where} has no ${key}`);
  }
  return value;
}

function list(record: Record<string, unknown>, key: string, where: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new ShapeError(`${where} has no ${key} list`);
  }
  return value;
}

function texts(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new ShapeError(`${where} is not a list of strings`);
  }
  return value;
}

function severityOf(value: unknown): Severity {
  const upper = typeof value === 'string' ? value.toUpperCase() : '';
  const normalized = upper === 'MEDIUM' ? 'MODERATE' : upper;
  return SEVERITIES.find((severity) => severity === normalized) ?? 'UNKNOWN';
}

function scanStatus(value: unknown, where: string): ScanStatus {
  const status = SCAN_STATUSES.find((known) => known === value);
  if (status === undefined) {
    throw new ShapeError(`${where} has a status that is not PASS, FAIL or INVALID`);
  }
  return status;
}

function parseFinding(value: unknown, where: string): Finding {
  if (!isRecord(value)) {
    throw new ShapeError(`${where} is not an object`);
  }
  const { fixable, fixedVersions, raiseFloor } = value;
  if (typeof fixable !== 'boolean') {
    throw new ShapeError(`${where} does not say whether it is fixable`);
  }
  return {
    id: text(value, 'id', where),
    package: text(value, 'package', where),
    versions: texts(value['versions'], `${where} versions`),
    severity: severityOf(value['severity']),
    fixable,
    fixedVersions: typeof fixedVersions === 'string' ? fixedVersions : '',
    consumerRisk:
      value['consumerRisk'] === undefined
        ? []
        : texts(value['consumerRisk'], `${where} consumerRisk`),
    raiseFloor: typeof raiseFloor === 'string' && raiseFloor !== '' ? raiseFloor : null,
  };
}

function parseScan(value: unknown, where: string): Scan {
  if (!isRecord(value)) {
    throw new ShapeError(`${where} is not an object`);
  }
  const findings = list(value, 'findings', where);
  return {
    scanner: text(value, 'scanner', where),
    findings: findings.map((finding, index) =>
      parseFinding(finding, `${where} finding ${index + 1}`),
    ),
  };
}

function parseLane(value: unknown, index: number): Lane {
  if (!isRecord(value)) {
    throw new ShapeError(`lane ${index + 1} is not an object`);
  }
  const name = text(value, 'name', `lane ${index + 1}`);
  const where = `lane ${name}`;
  return {
    name,
    status: scanStatus(value['status'], where),
    scans: list(value, 'scans', where).map((scan, scanIndex) =>
      parseScan(scan, `${where} scan ${scanIndex + 1}`),
    ),
    errors: value['errors'] === undefined ? [] : texts(value['errors'], `${where} errors`),
  };
}

/**
 * Reads a parsed report.json that `scripts/audit-dependencies.mjs` wrote.
 *
 * @param value - The parsed JSON.
 * @returns The report, or `not-completed` with the reason when it is not in that shape.
 */
export function parseScanReport(value: unknown): ScanReport {
  try {
    if (!isRecord(value)) {
      throw new ShapeError('it is not a JSON object');
    }
    const lanes = list(value, 'lanes', 'it').map((lane, index) => parseLane(lane, index));
    if (lanes.length === 0) {
      throw new ShapeError('it lists no lane');
    }
    const risk = value['consumerRisk'] ?? 0;
    if (typeof risk !== 'number' || !Number.isSafeInteger(risk) || risk < 0) {
      throw new ShapeError('its consumerRisk is not a count');
    }
    return { state: 'read', status: scanStatus(value['status'], 'it'), lanes, consumerRisk: risk };
  } catch (error) {
    if (error instanceof ShapeError) {
      return {
        state: 'not-completed',
        reason: `report.json is not a dependency scan report: ${error.message}`,
      };
    }
    throw error;
  }
}

/**
 * Reads one scan directory's report.json.
 *
 * @param path - The report.json path.
 * @returns The report, or `not-completed` when it is missing, not JSON or not a scan report.
 */
export async function readScanReport(path: string): Promise<ScanReport> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    return {
      state: 'not-completed',
      reason:
        errorCode(error) === 'ENOENT'
          ? 'report.json is missing'
          : `report.json cannot be read: ${describeError(error)}`,
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { state: 'not-completed', reason: 'report.json is not JSON' };
  }
  return parseScanReport(value);
}

/**
 * Reads every scan directory the dependency scan's artifacts hold:
 * `<dir>/dependency-security-<node>/<kind>/report.json`, for each Node version and kind.
 *
 * @param dir - Where `actions/download-artifact` wrote the `dependency-security-*` artifacts.
 * @param versions - The scanned Node versions.
 * @returns One entry per version and kind, in that order.
 */
export function readAuditReports(dir: string, versions: readonly string[]): Promise<ReportEntry[]> {
  const entries = versions.flatMap((node) => REPORT_KINDS.map((kind) => ({ node, kind })));
  return Promise.all(
    entries.map(async ({ node, kind }) => ({
      node,
      kind,
      report: await readScanReport(join(dir, `dependency-security-${node}`, kind, 'report.json')),
    })),
  );
}

// ---------------------------------------------------------------------------
// The Dependabot queue

function notCounted(reason: string): DependabotQueue {
  return { state: 'not-counted', reason };
}

/**
 * Reads `gh pr list --json number,title,url,createdAt` output.
 *
 * @param value - The parsed JSON.
 * @param now - The time ages are counted to.
 * @returns The open pull requests and their ages, or `not-counted` with the reason.
 */
export function parseDependabot(value: unknown, now: Date): DependabotQueue {
  if (!Array.isArray(value)) {
    return notCounted('the pull request list is not a JSON array');
  }
  const pulls: PullRequest[] = [];
  for (const [index, entry] of value.entries()) {
    const where = `pull request ${index + 1}`;
    if (!isRecord(entry)) {
      return notCounted(`${where} is not an object`);
    }
    const { number, title, url, createdAt } = entry;
    const link = typeof url === 'string' ? parseHttps(url) : null;
    const opened = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
      return notCounted(`${where} has no number`);
    }
    if (typeof title !== 'string') {
      return notCounted(`${where} has no title`);
    }
    if (link === null) {
      return notCounted(`${where} has no https URL`);
    }
    if (Number.isNaN(opened)) {
      return notCounted(`${where} has no createdAt date`);
    }
    const days = Math.max(0, Math.floor((now.getTime() - opened) / DAY_MS));
    pulls.push({ number, title, url: link, days });
  }
  return { state: 'read', pulls };
}

/**
 * Reads the Dependabot queue file.
 *
 * @param path - The `gh pr list` output.
 * @param now - The time ages are counted to.
 * @returns The queue, or `not-counted` when the file is missing, not JSON or not that list.
 */
export async function readDependabot(path: string, now: Date): Promise<DependabotQueue> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    return notCounted(
      errorCode(error) === 'ENOENT'
        ? 'the pull request list is missing'
        : `the pull request list cannot be read: ${describeError(error)}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return notCounted('the pull request list is not JSON');
  }
  return parseDependabot(value, now);
}

function stalePulls(queue: DependabotQueue): PullRequest[] {
  return queue.state === 'read'
    ? queue.pulls
        .filter((pull) => pull.days >= STALE_PULL_REQUEST_DAYS)
        .toSorted((left, right) => right.days - left.days)
    : [];
}

// ---------------------------------------------------------------------------
// The severity policy

const isSevere = (finding: Finding): boolean =>
  finding.severity === 'CRITICAL' || finding.severity === 'HIGH';

interface LaneFinding {
  readonly lane: string;
  readonly finding: Finding;
}

function readReports(audit: WeeklyRun['audit']): Extract<ScanReport, { state: 'read' }>[] {
  return audit.reports.flatMap((entry) => (entry.report.state === 'read' ? [entry.report] : []));
}

function laneFindings(audit: WeeklyRun['audit']): LaneFinding[] {
  return readReports(audit).flatMap((report) =>
    report.lanes.flatMap((lane) =>
      lane.scans.flatMap((scan) => scan.findings.map((finding) => ({ lane: lane.name, finding }))),
    ),
  );
}

function packageCount(findings: readonly LaneFinding[]): number {
  return new Set(findings.map(({ finding }) => finding.package)).size;
}

interface AuditFacts {
  readonly status: ScanStatus;
  readonly severe: readonly LaneFinding[];
  readonly other: readonly LaneFinding[];
  /** Lanes that are not INVALID: only they can show that nothing was found. */
  readonly completedLanes: number;
  readonly notCompleted: number;
  readonly invalidLanes: number;
  readonly complete: boolean;
}

function auditFacts(audit: WeeklyRun['audit']): AuditFacts {
  const reports = readReports(audit);
  const findings = laneFindings(audit);
  const lanes = reports.flatMap((report) => report.lanes);
  const notCompleted = audit.reports.length - reports.length;
  const invalidLanes = lanes.filter((lane) => lane.status === 'INVALID').length;
  const statuses = new Set(reports.map((report) => report.status));
  let status: ScanStatus = statuses.has('FAIL') ? 'FAIL' : 'PASS';
  if (notCompleted > 0 || invalidLanes > 0 || statuses.has('INVALID')) {
    status = 'INVALID';
  }
  return {
    status,
    severe: findings.filter(({ finding }) => isSevere(finding)),
    other: findings.filter(({ finding }) => !isSevere(finding)),
    completedLanes: lanes.length - invalidLanes,
    notCompleted,
    invalidLanes,
    complete: status !== 'INVALID' && audit.result === 'success' && audit.reports.length > 0,
  };
}

function trufflehogComplete(trufflehog: WeeklyRun['trufflehog']): boolean {
  const { result, verified } = trufflehog;
  // The scan fails its job when it verifies a secret, so a failure with a count still scanned.
  return verified !== null && (result === 'success' || verified > 0);
}

function joinAnd(items: readonly string[]): string {
  return items.length <= 1
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

/**
 * Applies the severity policy to a weekly run.
 *
 * @param run - The weekly run.
 * @returns ALERT for a HIGH or CRITICAL advisory in any lane or a verified secret; NOTICE for any
 *   other advisory, a gitleaks finding, an open Dependabot pull request, or a scan that did not
 *   complete; NOTHING otherwise. The summary says what needs attention, worst first.
 */
export function assess(run: WeeklyRun): Assessment {
  const audit = auditFacts(run.audit);
  const verified = run.trufflehog.verified ?? 0;
  const { findings } = run.gitleaks;
  const alerts: string[] = [];
  const notices: string[] = [];
  if (audit.severe.length > 0) {
    const packages = plural(packageCount(audit.severe), 'package', 'packages');
    alerts.push(`HIGH/CRITICAL advisories in ${packages}`);
  } else if (audit.other.length > 0) {
    const packages = plural(packageCount(audit.other), 'package', 'packages');
    notices.push(`advisories below HIGH in ${packages}`);
  }
  if (verified > 0) {
    alerts.push(plural(verified, 'verified secret', 'verified secrets'));
  }
  if (findings !== null && findings > 0) {
    notices.push(`${plural(findings, 'gitleaks finding', 'gitleaks findings')} to review`);
  }
  const { dependabot } = run;
  if (dependabot.state === 'not-counted') {
    notices.push('a Dependabot queue that was not counted');
  } else if (dependabot.pulls.length > 0) {
    const open = plural(
      dependabot.pulls.length,
      'open Dependabot pull request',
      'open Dependabot pull requests',
    );
    const stale = stalePulls(dependabot).length;
    notices.push(stale > 0 ? `${open} (${stale} stale)` : open);
  }
  const incomplete = [
    ...(audit.complete ? [] : ['the dependency scan']),
    ...(trufflehogComplete(run.trufflehog) ? [] : ['TruffleHog']),
    ...(findings === null ? ['gitleaks'] : []),
  ];
  if (incomplete.length > 0) {
    notices.push(`${joinAnd(incomplete)} did not complete`);
  }
  if (findings !== null && run.gitleaks.result !== 'success') {
    notices.push('a gitleaks upload to code scanning that did not finish');
  }
  let level: Level = 'NOTHING';
  if (alerts.length > 0) {
    level = 'ALERT';
  } else if (notices.length > 0) {
    level = 'NOTICE';
  }
  return { level, summary: [...alerts, ...notices] };
}

// ---------------------------------------------------------------------------
// The weekly message

function auditIcon(audit: AuditFacts): string {
  if (audit.severe.length > 0) {
    return ':rotating_light:';
  }
  if (!audit.complete) {
    return ':warning:';
  }
  return audit.other.length > 0 ? ':large_orange_diamond:' : ':white_check_mark:';
}

function auditField(run: WeeklyRun, audit: AuditFacts): string {
  const sentences = [`*${audit.status}*.`];
  if (audit.severe.length > 0) {
    const packages = plural(packageCount(audit.severe), 'package', 'packages');
    sentences.push(`HIGH/CRITICAL advisories in ${packages}.`);
  }
  if (audit.other.length > 0) {
    const packages = plural(packageCount(audit.other), 'package', 'packages');
    sentences.push(`Advisories below HIGH in ${packages}.`);
  }
  if (audit.severe.length === 0 && audit.other.length === 0 && audit.completedLanes > 0) {
    sentences.push(`No findings in ${plural(audit.completedLanes, 'lane', 'lanes')}.`);
  }
  if (audit.notCompleted > 0) {
    const total = run.audit.reports.length;
    sentences.push(`${audit.notCompleted} of ${total} reports did not complete.`);
  }
  if (audit.invalidLanes > 0) {
    sentences.push(`${plural(audit.invalidLanes, 'lane is', 'lanes are')} INVALID.`);
  }
  if (run.audit.result !== 'success') {
    sentences.push(`The scan job's result is ${run.audit.result}.`);
  }
  return `${auditIcon(audit)} ${sentences.join(' ')}`;
}

function trufflehogField(trufflehog: WeeklyRun['trufflehog']): string {
  const { result, verified } = trufflehog;
  if (verified !== null && verified > 0) {
    return (
      `:rotating_light: ${plural(verified, 'secret', 'secrets')} in the history still ` +
      `${verified === 1 ? 'works' : 'work'}. Where each one is was posted to this channel in ` +
      "its own message, never to the public log; the run's log says if that post failed. " +
      'Revoke each one where it was issued.'
    );
  }
  if (verified === null) {
    return `:warning: Not counted (job ${result}): the history was not scanned.`;
  }
  switch (result) {
    case 'success': {
      return ':white_check_mark: No verified secret in the history.';
    }
    case 'failure': {
      return ":warning: Did not complete: the history was not scanned. The run's log says why.";
    }
    case 'cancelled': {
      return ':warning: Cancelled: the history was not scanned.';
    }
    case 'skipped': {
      return ':warning: Skipped: the history was not scanned.';
    }
  }
}

/**
 * The scan step sets the finding count; only the upload to code scanning runs after it, so a
 * job that failed with a count is an upload that did not finish.
 */
function gitleaksField(gitleaks: WeeklyRun['gitleaks']): string {
  const { result, findings } = gitleaks;
  if (findings === null) {
    return `:warning: Not counted (job ${result}): the history was not scanned.`;
  }
  if (result !== 'success') {
    const found = findings === 0 ? 'No finding' : plural(findings, 'finding', 'findings');
    return (
      `:warning: ${found} in the history, but the upload to code scanning did not finish ` +
      `(job ${result}), so its alerts are not up to date.`
    );
  }
  return findings === 0
    ? ':white_check_mark: No finding in the history.'
    : `:mag: ${plural(findings, 'finding', 'findings')} in code scanning to review.`;
}

function dependabotField(queue: DependabotQueue): string {
  if (queue.state === 'not-counted') {
    return `:grey_question: Not counted: ${escapeMrkdwn(queue.reason, 200)}.`;
  }
  const open = queue.pulls.length;
  if (open === 0) {
    return ':white_check_mark: No open pull request.';
  }
  const stale = stalePulls(queue).length;
  const oldest = Math.max(...queue.pulls.map((pull) => pull.days));
  return (
    `${stale > 0 ? ':warning:' : ':inbox_tray:'} ` +
    `${plural(open, 'open pull request', 'open pull requests')}, ` +
    `${stale} stale (${STALE_PULL_REQUEST_DAYS}+ days), ` +
    `the oldest ${plural(oldest, 'day', 'days')} old.`
  );
}

function severityCounts(findings: readonly Finding[]): string {
  return SEVERITIES.map((severity) => ({
    severity,
    count: findings.filter((finding) => finding.severity === severity).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ severity, count }) => `${count} ${severity}`)
    .join(', ');
}

function laneFindingsText(lane: Lane): string {
  const findings = lane.scans.flatMap((scan) => scan.findings);
  const perScanner = lane.scans
    .map((scan) => `${escapeMrkdwn(scan.scanner, 20)} ${scan.findings.length}`)
    .join(', ');
  const count = plural(findings.length, 'finding', 'findings');
  const parts = [`${count} (${perScanner}): ${severityCounts(findings)}`];
  const unfixable = findings.filter((finding) => !finding.fixable).length;
  if (unfixable > 0) {
    parts.push(`${unfixable} with no fix`);
  }
  const risk = findings.filter((finding) => finding.consumerRisk.length > 0).length;
  if (risk > 0) {
    parts.push(`${risk} unresolved consumer risk`);
  }
  return parts.join('; ');
}

function laneLine(lane: Lane): string {
  const name = escapeMrkdwn(lane.name, 40);
  const findings = lane.scans.flatMap((scan) => scan.findings);
  if (lane.status === 'INVALID') {
    const errors = lane.errors
      .slice(0, 2)
      .map((error) => escapeMrkdwn(error.trim().replace(/\.$/u, ''), 160));
    const more = lane.errors.length > 2 ? ` (and ${lane.errors.length - 2} more)` : '';
    const why = errors.length > 0 ? `${errors.join('; ')}${more}` : 'it gave no reason';
    const found = findings.length > 0 ? ` Before it stopped: ${laneFindingsText(lane)}.` : '';
    return `• :warning: ${name} INVALID, did not complete: ${why}.${found}`;
  }
  if (findings.length === 0) {
    return `• :white_check_mark: ${name} ${lane.status}: no findings.`;
  }
  const icon = findings.some((finding) => isSevere(finding))
    ? ':rotating_light:'
    : ':large_orange_diamond:';
  return `• ${icon} ${name} ${lane.status}: ${laneFindingsText(lane)}.`;
}

function reportLines(entry: ReportEntry): string[] {
  const kind = codeSpan(entry.kind);
  const { report } = entry;
  if (report.state === 'not-completed') {
    return [`${kind} :warning: did not complete: ${escapeMrkdwn(report.reason, 200)}.`];
  }
  const lines = [`${kind} ${report.status}`, ...report.lanes.map((lane) => laneLine(lane))];
  if (report.consumerRisk > 0) {
    const risk = plural(report.consumerRisk, 'finding', 'findings');
    lines.push(`• Unresolved consumer risk: ${risk} in the lowest tree.`);
  }
  return lines;
}

function laneSections(reports: readonly ReportEntry[]): Block[] {
  const versions = [...new Set(reports.map((entry) => entry.node))];
  return versions.map((node) => {
    const lines = reports
      .filter((entry) => entry.node === node)
      .flatMap((entry) => reportLines(entry));
    const title = `*Dependency scan, Node ${escapeMrkdwn(node, 20)}*`;
    return section(`${title}\n${fitLines(lines, MAX_LANE_LINES)}`);
  });
}

function worstSeverity(findings: readonly Finding[]): Severity {
  return (
    SEVERITIES.find((severity) => findings.some((finding) => finding.severity === severity)) ??
    'UNKNOWN'
  );
}

function fixText(findings: readonly Finding[]): string {
  const ids = new Set(findings.map((finding) => finding.id));
  const fixes = new Map<string, string>();
  for (const finding of findings) {
    const fix = lowestFix(finding);
    if (fix !== null) {
      fixes.set(finding.id, highest([fixes.get(finding.id) ?? fix, fix]) ?? fix);
    }
  }
  const upgrade = highest([...fixes.values()]);
  if (upgrade === null) {
    return 'no known fix';
  }
  const unfixed = ids.size - fixes.size;
  const without =
    unfixed > 0 ? ` (${plural(unfixed, 'advisory', 'advisories')} with no known fix)` : '';
  return `upgrade to ${codeSpan(upgrade)}${without}`;
}

/**
 * One line per package: its installed versions, worst severity, advisory ids, the version that
 * fixes every advisory with a known fix, the lanes that found it, and its consumer risk.
 */
function packageLines(findings: readonly LaneFinding[]): string[] {
  const byPackage = new Map<string, LaneFinding[]>();
  for (const entry of findings) {
    byPackage.set(entry.finding.package, [...(byPackage.get(entry.finding.package) ?? []), entry]);
  }
  return [...byPackage.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([name, entries]) => {
      const group = entries.map((entry) => entry.finding);
      const versions = [...new Set(group.flatMap((finding) => finding.versions))]
        .map((version) => escapeMrkdwn(version, 40))
        .join(', ');
      const ids = [...new Set(group.map((finding) => finding.id))].toSorted();
      const shownIds = ids.slice(0, MAX_IDS).map((id) => escapeMrkdwn(id, 40));
      const moreIds = ids.length > MAX_IDS ? ` +${ids.length - MAX_IDS} more` : '';
      const lanes = [...new Set(entries.map((entry) => escapeMrkdwn(entry.lane, 40)))];
      const risks = [...new Set(group.flatMap((finding) => finding.consumerRisk))];
      const floors = [...new Set(group.flatMap((finding) => finding.raiseFloor ?? []))];
      const extras = [
        ...(risks.length > 0
          ? [
              `unresolved consumer risk: ${risks
                .slice(0, 2)
                .map((risk) => escapeMrkdwn(risk))
                .join(', ')}`,
            ]
          : []),
        ...(floors.length > 0 ? [`raise the floor with ${codeSpan(floors.join(', '))}`] : []),
      ];
      const line =
        `• ${codeSpan(name)} ${versions} — ${worstSeverity(group)} — ` +
        `${shownIds.join(', ')}${moreIds} — ${fixText(group)} — in ${lanes.join(', ')}`;
      return [line, ...extras].join('; ');
    });
}

function packageSection(audit: AuditFacts): Block | null {
  /*
   * Only the packages with a HIGH/CRITICAL advisory when there are any: they are what to fix
   * first, and a long list would hide them.
   */
  const shown = audit.severe.length > 0 ? audit.severe : audit.other;
  if (shown.length === 0) {
    return null;
  }
  const title =
    audit.severe.length > 0
      ? '*Packages with a HIGH/CRITICAL advisory*'
      : '*Packages with an advisory*';
  return section(`${title}\n${fitLines(packageLines(shown), MAX_PACKAGE_LINES)}`);
}

function staleSection(queue: DependabotQueue): Block | null {
  const stale = stalePulls(queue);
  if (stale.length === 0) {
    return null;
  }
  const lines = stale.map(
    (pull) =>
      `• ${slackLink(pull.url, `#${pull.number}`)} ${escapeMrkdwn(pull.title)} ` +
      `(${plural(pull.days, 'day', 'days')})`,
  );
  const title = `*Dependabot pull requests open ${STALE_PULL_REQUEST_DAYS} days or more*`;
  return section(`${title}\n${fitLines(lines, MAX_STALE_LINES)}`);
}

const HEADLINE: Readonly<Record<Level, { readonly icon: string; readonly title: string }>> = {
  ALERT: { icon: ':rotating_light:', title: 'Security alert: weekly security scan of' },
  NOTICE: { icon: ':large_orange_diamond:', title: 'Weekly security scan of' },
  NOTHING: { icon: ':white_check_mark:', title: 'Weekly security scan of' },
};

/**
 * The weekly message: a headline that says what needs attention, a field for each scan, the
 * dependency scan's lanes for each Node version, the packages to fix, the stale Dependabot pull
 * requests, and the run.
 *
 * @param run - The weekly run.
 * @returns The Slack payload.
 */
export function buildWeeklyPayload(run: WeeklyRun): SlackPayload {
  const { level, summary } = assess(run);
  const audit = auditFacts(run.audit);
  const { icon, title } = HEADLINE[level];
  const headline = `${title} ${escapeMrkdwn(run.context.repo)}`;
  const reasons = summary.length > 0 ? summary.join(', ') : 'all clear';
  const blocks: Block[] = [
    section(`${icon} *${headline}*: ${reasons}.`),
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Dependency audit*\n${auditField(run, audit)}` },
        {
          type: 'mrkdwn',
          text: `*TruffleHog (verified secrets)*\n${trufflehogField(run.trufflehog)}`,
        },
        { type: 'mrkdwn', text: `*gitleaks (whole history)*\n${gitleaksField(run.gitleaks)}` },
        { type: 'mrkdwn', text: `*Dependabot queue*\n${dependabotField(run.dependabot)}` },
      ],
    },
    ...laneSections(run.audit.reports),
    ...[packageSection(audit), staleSection(run.dependabot)].filter((block) => block !== null),
    contextBlock(run.context),
  ];
  return {
    text: `${icon} ${headline}: ${reasons}.`,
    blocks,
    unfurl_links: false,
    unfurl_media: false,
  };
}

/**
 * Reads the weekly notice's inputs.
 *
 * @param env - The environment, as the CLI contract names it.
 * @param context - The run.
 * @param now - The time Dependabot ages are counted to.
 * @returns The weekly run.
 * @throws {NoticeError} When a variable is missing or invalid. A scan report or queue file that
 *   is missing or unreadable is not an input error: the notice says that scan did not complete.
 */
export async function readWeeklyRun(env: Env, context: RunContext, now: Date): Promise<WeeklyRun> {
  const versions = (env['SCANNED_NODE_VERSIONS'] ?? '').split(/\s+/u).filter(Boolean);
  if (versions.length === 0) {
    throw new NoticeError('input', 'SCANNED_NODE_VERSIONS is not set.');
  }
  if (!versions.every((version) => /^\d+\.\d+\.\d+$/u.test(version))) {
    throw new NoticeError(
      'input',
      'SCANNED_NODE_VERSIONS is not a space-separated list of versions.',
    );
  }
  const auditResult = jobResult(env, 'AUDIT_RESULT');
  const auditDir = required(env, 'AUDIT_DIR');
  const gitleaks = {
    result: jobResult(env, 'GITLEAKS_RESULT'),
    findings: optionalCount(env, 'GITLEAKS_FINDINGS'),
  };
  const trufflehog = {
    result: jobResult(env, 'TRUFFLEHOG_RESULT'),
    verified: optionalCount(env, 'TRUFFLEHOG_VERIFIED'),
  };
  const dependabotFile = required(env, 'DEPENDABOT_FILE');
  const [reports, dependabot] = await Promise.all([
    readAuditReports(auditDir, versions),
    readDependabot(dependabotFile, now),
  ]);
  return {
    context,
    audit: { result: auditResult, reports },
    gitleaks,
    trufflehog,
    dependabot,
  };
}

// ---------------------------------------------------------------------------
// The verified secrets

/*
 * TruffleHog's fields that hold the secret or what it unlocks. The parser drops them as it
 * reads each line, so nothing after it can print or post them.
 */
const SECRET_FIELDS = new Set(['Raw', 'RawV2', 'Redacted', 'ExtraData', 'StructuredData']);

function withoutSecrets(key: string, value: unknown): unknown {
  return SECRET_FIELDS.has(key) ? undefined : value;
}

function gitLocation(result: Record<string, unknown>): Record<string, unknown> | null {
  const { SourceMetadata: metadata } = result;
  const data = isRecord(metadata) ? metadata['Data'] : undefined;
  const git = isRecord(data) ? data['Git'] : undefined;
  return isRecord(git) ? git : null;
}

function secretLocation(result: Record<string, unknown>, where: string): SecretLocation {
  const { DetectorName: detector } = result;
  const git = gitLocation(result);
  if (typeof detector !== 'string' || detector === '') {
    throw new NoticeError('input', `${where} has no DetectorName.`);
  }
  if (git === null) {
    throw new NoticeError('input', `${where} has no git location (SourceMetadata.Data.Git).`);
  }
  const { file, line, commit } = git;
  if (typeof file !== 'string' || file === '') {
    throw new NoticeError('input', `${where} has no file.`);
  }
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 0) {
    throw new NoticeError('input', `${where} has no line number.`);
  }
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/u.test(commit)) {
    throw new NoticeError('input', `${where} has no commit id.`);
  }
  return { detector, file, line, commit };
}

/**
 * Reads TruffleHog's `--results=verified --json` output: one JSON object per line. Only the
 * detector, file, line and commit are kept; the secret's fields are dropped while parsing.
 *
 * @param content - The output.
 * @returns Where each verified secret is.
 * @throws {NoticeError} When a line is not a JSON object or has no git location.
 */
export function parseTrufflehog(content: string): SecretLocation[] {
  const lines = content
    .split('\n')
    .map((line, index) => ({ line, where: `LOCATIONS_FILE line ${index + 1}` }))
    .filter(({ line }) => line.trim() !== '');
  const locations: SecretLocation[] = [];
  for (const { line, where } of lines) {
    let result: unknown;
    try {
      result = JSON.parse(line, withoutSecrets);
    } catch {
      throw new NoticeError('input', `${where} is not JSON.`);
    }
    if (!isRecord(result)) {
      throw new NoticeError('input', `${where} is not a JSON object.`);
    }
    if (result['Verified'] === true) {
      locations.push(secretLocation(result, where));
    }
  }
  return locations;
}

/**
 * Reads the verified-secrets notice's input.
 *
 * @param env - The environment, with LOCATIONS_FILE.
 * @returns Where each verified secret is.
 * @throws {NoticeError} When LOCATIONS_FILE is unset, cannot be read, or is not TruffleHog's
 *   output.
 */
export async function readSecretLocations(env: Env): Promise<SecretLocation[]> {
  const path = required(env, 'LOCATIONS_FILE');
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    throw new NoticeError(
      'input',
      errorCode(error) === 'ENOENT'
        ? 'LOCATIONS_FILE names a file that does not exist.'
        : `LOCATIONS_FILE cannot be read: ${describeError(error)}.`,
    );
  }
  return parseTrufflehog(content);
}

/**
 * The verified-secrets notice: where each secret TruffleHog verified is, never the secret.
 *
 * @param context - The run.
 * @param locations - At least one location.
 * @returns The Slack payload, an alert.
 */
export function buildVerifiedSecretsPayload(
  context: RunContext,
  locations: readonly SecretLocation[],
): SlackPayload {
  const repo = escapeMrkdwn(context.repo);
  const secrets = plural(locations.length, 'secret that still works', 'secrets that still work');
  const title = `Security alert: TruffleHog verified ${secrets} in ${repo}.`;
  const lines = locations.map((location) => {
    const commitUrl = new URL(`${context.repoUrl}/commit/${location.commit}`);
    const commit = slackLink(commitUrl, location.commit.slice(0, 12));
    return (
      `• ${escapeMrkdwn(location.detector, 60)} in ${codeSpan(location.file, 200)}, ` +
      `line ${location.line}, commit ${commit}`
    );
  });
  return {
    text: `:rotating_light: ${title} Revoke each one where it was issued.`,
    blocks: [
      section(
        `:rotating_light: *${title}* Revoke each one where it was issued: removing it from the ` +
          'code does not, as it stays in the history.',
      ),
      section(fitLines(lines, MAX_LOCATION_LINES)),
      contextBlock(context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}
