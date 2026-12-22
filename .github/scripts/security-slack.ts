// Posts the Slack messages of the Security workflow (.github/workflows/security.yaml) to
// the security channel, through slack.ts. `node .github/scripts/security-slack.ts`.
//
// SLACK_NOTICE picks the message:
// - weekly: a scheduled or manual run's results, as an alert, a notice or nothing.
//   - An alert for a HIGH or CRITICAL advisory, a verified secret, or any part of the run
//     that failed, was cancelled or did not run: the dependency audit, one of its reports
//     or lanes, TruffleHog, a secret candidate it could not check, gitleaks, its upload to
//     code scanning, or the Dependabot count. Each such part is marked :x: with what
//     happened. When no scan produced a result, the alert says the run failed.
//   - A notice for anything else found: advisories below HIGH, and gitleaks findings to
//     review.
//   - Nothing only when every part ran and found nothing.
//   Either message carries the dependency audit's findings (packages, worst severity, the
//   advisories, the fix, the trees that have them), the scans that did not complete,
//   TruffleHog's and gitleaks' results, the open Dependabot pull requests, and the
//   repository, branch, commit and run.
// - verified-secrets: where each secret TruffleHog verified is (detector, file, line,
//   commit, never the secret). The public log leaves that out, so Slack is the only
//   place it goes.
//
// Input, through the environment:
// - SLACK_NOTICE: weekly or verified-secrets.
// - PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: the incoming webhook,
//   https://hooks.slack.com/services/...
//   When it is not set, slack.ts's runStep fails the step on a run of the upstream
//   repository, and skips the post with a notice on a fork's.
// - GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REF_NAME and
//   GITHUB_EVENT_NAME come from the runner.
// - weekly: AUDIT_DIR, where the notify job downloaded the dependency audit's artifacts,
//   and SCANNED_NODE_VERSIONS, the Node versions it ran on: each version's artifact holds
//   the reports scripts/audit-dependencies.mjs wrote, as
//   dependency-security-<version>/<REPORT_KINDS>/report.json; AUDIT_DOWNLOAD, how that
//   download ended; AUDIT_RESULT, GITLEAKS_RESULT and TRUFFLEHOG_RESULT, each job's
//   result; GITLEAKS_FINDINGS, the gitleaks job's finding count; TRUFFLEHOG_VERIFIED, how
//   many secrets the trufflehog job verified; TRUFFLEHOG_UNCHECKED, how many candidates it
//   could not check; TRUFFLEHOG_LOCATIONS_POST, how its post of where they are ended (empty
//   when the job did not get that far); and DEPENDABOT_OPEN and DEPENDABOT_OLDEST_DAYS, the
//   open Dependabot pull requests and the oldest one's age in days (dependabot-queue.sh). A
//   count is empty when its job or step stopped before it counted.
// - verified-secrets: LOCATIONS_FILE, the lines of TruffleHog's `--json` output that are
//   verified. Its fields that hold the secret are dropped as each line is parsed.
//
// Exit codes: 0 posted, nothing to post, or no webhook on a fork (a notice); 1 Slack did
// not take the message, PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL is not a Slack webhook,
// or it is not set on the upstream repository; 2 an input is missing or invalid. On 1 or 2, for the
// weekly message the notify job's last step posts that the run failed, without this
// script; for where the verified secrets are, the weekly message says that post failed.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  type Block,
  codeSpan,
  contextBlock,
  ended,
  type Env,
  escapeMrkdwn,
  fitLines,
  header,
  InputError,
  type Io,
  type JobResult,
  jobResult,
  type Message,
  optionalCount,
  plural,
  processIo,
  required,
  type RunContext,
  runContext,
  runStep,
  section,
  type SlackPayload,
} from "./slack.ts";

export const SECRET_NAME = "PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL";
const MAX_LIST_LINES = 10;
const MAX_LOCATION_LINES = 20;
// How many versions and advisories one package's line names before it counts the rest.
const MAX_LINE_ITEMS = 3;
// A Dependabot pull request older than this many days is overdue.
const DEPENDABOT_OVERDUE_DAYS = 7;

/** The reports in each Node version's artifact: before and after the install. */
export const REPORT_KINDS = ["security-preinstall", "security-report"] as const;

/** Worst first. */
const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"] as const;
export type Severity = (typeof SEVERITIES)[number];

// The severities audit-dependencies.mjs writes: npm's names, and Trivy's UNKNOWN.
const REPORT_SEVERITIES: Readonly<Record<string, Severity>> = {
  critical: "CRITICAL",
  high: "HIGH",
  moderate: "MEDIUM",
  low: "LOW",
  info: "LOW",
  unknown: "UNKNOWN",
};

const SCAN_STATUSES = ["PASS", "FAIL", "INVALID"] as const;
type ScanStatus = (typeof SCAN_STATUSES)[number];

/** One advisory one scanner reported, as audit-dependencies.mjs writes it. */
export interface Finding {
  /** A GHSA id from pnpm audit or GitHub's advisories, a CVE or GHSA id from Trivy. */
  readonly id: string;
  readonly package: string;
  readonly versions: readonly string[];
  readonly severity: Severity;
  readonly fixable: boolean;
  /** The patched range of pnpm audit or an advisory, such as `>=1.2.3`, or Trivy's versions. */
  readonly fixedVersions: string;
  /** The ranges that still allow the version in a customer's install; mostly empty. */
  readonly consumerRisk: readonly string[];
  /** The release whose pin raises the floor past the version, when there is one. */
  readonly raiseFloor: string | null;
}

/** One dependency tree: `locked-runtime`, `newest-runtime` and so on. */
export interface Lane {
  readonly name: string;
  /** INVALID: its scan did not complete, and `errors` says why. */
  readonly status: ScanStatus;
  readonly findings: readonly Finding[];
  readonly errors: readonly string[];
}

export type AuditReport =
  | { readonly state: "missing" }
  | { readonly state: "unreadable"; readonly reason: string }
  | { readonly state: "read"; readonly status: ScanStatus; readonly lanes: readonly Lane[] };

export interface NamedReport {
  /** Which report it is: `Node 22.13.0 security-report`. */
  readonly name: string;
  readonly report: AuditReport;
}

export interface WeeklyRun {
  readonly context: RunContext;
  readonly audit: {
    readonly result: JobResult;
    /** How the notify job's download of the audit's reports ended. */
    readonly download: JobResult;
    readonly reports: readonly NamedReport[];
  };
  readonly gitleaks: { readonly result: JobResult; readonly findings: number | null };
  readonly trufflehog: {
    readonly result: JobResult;
    /** How many secrets the scan verified; null when it did not count them. */
    readonly verified: number | null;
    /** How many candidates it could not check; null when it did not count them. */
    readonly unchecked: number | null;
    /** How the post of where they are ended; null when the job did not get that far. */
    readonly locationsPost: JobResult | null;
  };
  /** Open Dependabot pull requests, and the oldest one's age; null when not counted. */
  readonly dependabot: { readonly open: number | null; readonly oldestDays: number | null };
}

// ---------------------------------------------------------------------------
// The audit's reports

type Json = Readonly<Record<string, unknown>>;

function object(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InputError(`${what} is not a JSON object.`);
  }
  return value as Json;
}

function list(value: Json, key: string, what: string): readonly unknown[] {
  const item = value[key];
  if (!Array.isArray(item)) {
    throw new InputError(`${what} has no list ${key}.`);
  }
  return item;
}

function string(value: Json, key: string, what: string): string {
  const item = value[key];
  if (typeof item !== "string" || item === "") {
    throw new InputError(`${what} has no text ${key}.`);
  }
  return item;
}

function strings(value: Json, key: string, what: string): string[] {
  const items = list(value, key, what);
  if (!items.every((item) => typeof item === "string")) {
    throw new InputError(`${what} has a ${key} that is not all text.`);
  }
  return items as string[];
}

function scanStatus(value: Json, what: string): ScanStatus {
  const found = SCAN_STATUSES.find((known) => known === value["status"]);
  if (found === undefined) {
    throw new InputError(`${what} has no status PASS, FAIL or INVALID.`);
  }
  return found;
}

function parseFinding(value: unknown, what: string): Finding {
  const item = object(value, what);
  const severity = REPORT_SEVERITIES[string(item, "severity", what)];
  if (severity === undefined) {
    throw new InputError(`${what} has a severity this script does not know.`);
  }
  if (typeof item["fixable"] !== "boolean") {
    throw new InputError(`${what} has no true or false fixable.`);
  }
  const { fixedVersions, raiseFloor } = item;
  return {
    id: string(item, "id", what),
    package: string(item, "package", what),
    versions: strings(item, "versions", what),
    severity,
    fixable: item["fixable"],
    fixedVersions: typeof fixedVersions === "string" ? fixedVersions : "",
    consumerRisk: item["consumerRisk"] === undefined ? [] : strings(item, "consumerRisk", what),
    raiseFloor: typeof raiseFloor === "string" && raiseFloor !== "" ? raiseFloor : null,
  };
}

function parseLane(value: unknown, index: number): Lane {
  const what = `lanes[${index}]`;
  const lane = object(value, what);
  return {
    name: string(lane, "name", what),
    status: scanStatus(lane, what),
    findings: list(lane, "scans", what).flatMap((scan, scanIndex) => {
      const where = `${what}.scans[${scanIndex}]`;
      return list(object(scan, where), "findings", where).map((finding, findingIndex) =>
        parseFinding(finding, `${where}.findings[${findingIndex}]`),
      );
    }),
    errors: lane["errors"] === undefined ? [] : strings(lane, "errors", what),
  };
}

/** A report audit-dependencies.mjs wrote; an InputError says what does not fit. */
export function parseAuditReport(value: unknown): Extract<AuditReport, { state: "read" }> {
  const what = "The report";
  const report = object(value, what);
  const lanes = list(report, "lanes", what).map(parseLane);
  if (lanes.length === 0) {
    throw new InputError(`${what} lists no lane.`);
  }
  return { state: "read", status: scanStatus(report, what), lanes };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** The audit report at `path`: missing when the audit wrote none. */
export async function readAuditReport(path: string): Promise<AuditReport> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      return { state: "missing" };
    }
    throw error;
  }
  try {
    return parseAuditReport(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { state: "unreadable", reason: "it is not JSON" };
    }
    if (error instanceof InputError) {
      return { state: "unreadable", reason: error.message };
    }
    throw error;
  }
}

/** Each report the audit's artifacts in `dir` should hold, for each Node version. */
function readAuditReports(dir: string, versions: readonly string[]): Promise<NamedReport[]> {
  return Promise.all(
    versions.flatMap((version) =>
      REPORT_KINDS.map(async (kind) => ({
        name: `Node ${version} ${kind}`,
        report: await readAuditReport(
          join(dir, `dependency-security-${version}`, kind, "report.json"),
        ),
      })),
    ),
  );
}

// ---------------------------------------------------------------------------
// Versions

interface Version {
  readonly core: readonly number[];
  readonly prerelease: readonly string[];
}

function parseVersion(version: string): Version {
  const [withoutBuild = ""] = version.split("+");
  const dash = withoutBuild.indexOf("-");
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  return {
    core: core.split(".").map((part) => Math.trunc(Number(part)) || 0),
    prerelease: dash === -1 ? [] : withoutBuild.slice(dash + 1).split("."),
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
    const mineNumeric = /^\d+$/.test(mine);
    const theirsNumeric = /^\d+$/.test(theirs);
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

/** Below 0 when `left` is the lower version in semver's order, above 0 when the higher. */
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

const BARE_VERSION = /^v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)$/;
const VERSION_FLOOR = />=\s*v?(?<version>\d+(?:\.\d+)*(?:-[\w.]+)?)/g;

/**
 * The lowest version above the installed one that fixes a finding: one of Trivy's fixed
 * versions (`1.2.4, 2.0.1`), or a `>=` bound of pnpm audit's patched range
 * (`>=1.2.4 <2.0.0 || >=2.0.1`). Null when no version above the installed one fixes it.
 */
export function lowestFix(finding: Finding): string | null {
  if (!finding.fixable) {
    return null;
  }
  const [installed] = finding.versions.toSorted(compareVersions);
  const fixes = finding.fixedVersions.split(/\|\||,/).flatMap((piece) => {
    const bare = BARE_VERSION.exec(piece.trim())?.groups?.["version"];
    return bare === undefined
      ? [...piece.matchAll(VERSION_FLOOR)].flatMap((match) => match.groups?.["version"] ?? [])
      : [bare];
  });
  const [lowest] = fixes
    .filter((fix) => installed === undefined || compareVersions(fix, installed) > 0)
    .toSorted(compareVersions);
  return lowest ?? null;
}

// ---------------------------------------------------------------------------
// What the run found

const isSevere = (value: Severity) => value === "CRITICAL" || value === "HIGH";

/** A package with an advisory, over every lane of every report. */
interface PackageSummary {
  readonly package: string;
  readonly versions: readonly string[];
  readonly worst: Severity;
  readonly ids: readonly string[];
  /** The version that fixes every advisory that has a fix; null when none has one. */
  readonly fix: string | null;
  /** How many of its advisories have no fix. */
  readonly unfixed: number;
  /** Whether each of its HIGH and CRITICAL advisories has a fix. */
  readonly severeFixable: boolean;
  readonly lanes: readonly string[];
  readonly consumerRisk: readonly string[];
  readonly raiseFloor: readonly string[];
}

interface AuditSummary {
  readonly missing: number;
  readonly unreadable: readonly { readonly name: string; readonly reason: string }[];
  /** Each scan of a tree that did not complete, and why. */
  readonly incomplete: readonly { readonly name: string; readonly errors: readonly string[] }[];
  /** How many scans of a tree completed. */
  readonly completed: number;
  /** Worst first. */
  readonly packages: readonly PackageSummary[];
}

const unique = <Item>(items: readonly Item[]): Item[] => [...new Set(items)];

interface LaneFinding {
  readonly lane: string;
  readonly finding: Finding;
}

function summarisePackage(name: string, entries: readonly LaneFinding[]): PackageSummary {
  const findings = entries.map((entry) => entry.finding);
  // An advisory reported for two versions is fixed by the higher of its two fixes.
  const fixes = new Map<string, string | null>();
  for (const finding of findings) {
    const known = fixes.get(finding.id) ?? null;
    const fix = lowestFix(finding);
    const higher = known === null || (fix !== null && compareVersions(fix, known) > 0);
    fixes.set(finding.id, higher ? fix : known);
  }
  const versions = [...fixes.values()].filter((fix) => fix !== null);
  return {
    package: name,
    versions: unique(findings.flatMap((finding) => finding.versions)).toSorted(compareVersions),
    worst:
      SEVERITIES.find((known) => findings.some((finding) => finding.severity === known)) ??
      "UNKNOWN",
    ids: [...fixes.keys()].toSorted(),
    fix: versions.toSorted(compareVersions).at(-1) ?? null,
    unfixed: fixes.size - versions.length,
    severeFixable: findings
      .filter((finding) => isSevere(finding.severity))
      .every((finding) => fixes.get(finding.id) !== null),
    lanes: unique(entries.map((entry) => entry.lane)),
    consumerRisk: unique(findings.flatMap((finding) => finding.consumerRisk)),
    raiseFloor: unique(findings.flatMap((finding) => finding.raiseFloor ?? [])),
  };
}

/** The packages with an advisory, worst first, then by name. */
function summarisePackages(entries: readonly LaneFinding[]): PackageSummary[] {
  const byPackage = Map.groupBy(entries, (entry) => entry.finding.package);
  return [...byPackage]
    .map(([name, found]) => summarisePackage(name, found))
    .toSorted(
      (left, right) =>
        SEVERITIES.indexOf(left.worst) - SEVERITIES.indexOf(right.worst) ||
        left.package.localeCompare(right.package),
    );
}

function summariseAudit(reports: readonly NamedReport[]): AuditSummary {
  const unreadable: { name: string; reason: string }[] = [];
  const incomplete: { name: string; errors: readonly string[] }[] = [];
  const findings: LaneFinding[] = [];
  let missing = 0;
  let completed = 0;
  for (const { name, report } of reports) {
    if (report.state === "missing") {
      missing += 1;
    } else if (report.state === "unreadable") {
      unreadable.push({ name, reason: report.reason });
    } else {
      const invalid = report.lanes.filter((lane) => lane.status === "INVALID");
      incomplete.push(
        ...invalid.map((lane) => ({ name: `${name}, ${lane.name}`, errors: lane.errors })),
      );
      if (report.status === "INVALID" && invalid.length === 0) {
        incomplete.push({ name, errors: [] });
      }
      completed += report.lanes.length - invalid.length;
      findings.push(
        ...report.lanes.flatMap((lane) =>
          lane.findings.map((finding) => ({ lane: lane.name, finding })),
        ),
      );
    }
  }
  return { missing, unreadable, incomplete, completed, packages: summarisePackages(findings) };
}

/** Whether the reports themselves say why the audit's job did not succeed. */
function auditFailureExplained(summary: AuditSummary): boolean {
  return summary.missing > 0 || summary.unreadable.length > 0 || summary.incomplete.length > 0;
}

/** Whether TruffleHog's result can be trusted: the counts of a scan that finished. */
function trufflehogScanned(trufflehog: WeeklyRun["trufflehog"]): boolean {
  const { result, verified, unchecked } = trufflehog;
  return verified !== null && unchecked !== null && (result === "success" || verified > 0);
}

/**
 * Whether any scan produced a result to report: a tree the audit scanned, gitleaks' count
 * or TruffleHog's. When none did, the message says the run failed.
 */
export function anyScanned(run: WeeklyRun): boolean {
  return (
    summariseAudit(run.audit.reports).completed > 0 ||
    run.gitleaks.findings !== null ||
    trufflehogScanned(run.trufflehog)
  );
}

function assessAudit(audit: WeeklyRun["audit"]): { alerts: string[]; notices: string[] } {
  const summary = summariseAudit(audit.reports);
  const alerts: string[] = [];
  const notices: string[] = [];
  const severe = summary.packages.filter((pkg) => isSevere(pkg.worst)).length;
  if (severe > 0) {
    alerts.push(`HIGH/CRITICAL advisories in ${plural(severe, "package", "packages")}`);
  } else if (summary.packages.length > 0) {
    const packages = plural(summary.packages.length, "package", "packages");
    notices.push(`advisories in ${packages}, none HIGH/CRITICAL`);
  }
  if (summary.missing === audit.reports.length) {
    alerts.push("a dependency audit that left no report");
  } else if (summary.missing > 0) {
    const one = "missing dependency audit report";
    alerts.push(plural(summary.missing, one, `${one}s`));
  }
  if (summary.unreadable.length > 0) {
    alerts.push(
      plural(
        summary.unreadable.length,
        "dependency audit report that could not be read",
        "dependency audit reports that could not be read",
      ),
    );
  }
  if (summary.incomplete.length > 0) {
    alerts.push(
      plural(
        summary.incomplete.length,
        "dependency scan that did not complete",
        "dependency scans that did not complete",
      ),
    );
  }
  if (audit.result !== "success" && !auditFailureExplained(summary)) {
    alerts.push(`a dependency audit job that ${ended(audit.result)}`);
  }
  return { alerts, notices };
}

/**
 * What the run found: the phrases that make it an alert, and those that make a notice.
 * Every part that failed, was cancelled or did not run is an alert.
 */
export function assess(run: WeeklyRun): { alerts: string[]; notices: string[] } {
  const { alerts, notices } = assessAudit(run.audit);

  const verified = run.trufflehog.verified ?? 0;
  if (verified > 0) {
    alerts.push(plural(verified, "verified secret", "verified secrets"));
  } else if (!trufflehogScanned(run.trufflehog)) {
    alerts.push("a TruffleHog scan that did not complete");
  }
  const unchecked = run.trufflehog.unchecked ?? 0;
  if (unchecked > 0) {
    const candidates = plural(unchecked, "secret candidate", "secret candidates");
    alerts.push(`a TruffleHog scan that could not check ${candidates}`);
  }

  const gitleaks = run.gitleaks.findings;
  if (gitleaks === null) {
    alerts.push("a gitleaks scan that did not complete");
  } else if (run.gitleaks.result !== "success") {
    alerts.push("a gitleaks upload to code scanning that did not finish");
  }
  if (gitleaks !== null && gitleaks > 0) {
    notices.push(`${plural(gitleaks, "gitleaks finding", "gitleaks findings")} to review`);
  }

  if (run.dependabot.open === null) {
    alerts.push("a Dependabot queue that was not counted");
  }
  return { alerts, notices };
}

// ---------------------------------------------------------------------------
// The weekly message

/** What happened to a history scan that gave no usable count, by its job's result. */
const NOT_SCANNED: Readonly<Record<JobResult, string>> = {
  success: "The job passed but gave no count, so its result is unknown.",
  failure: "Did not complete, so the history was not fully scanned.",
  cancelled: "Cancelled, so the history was not fully scanned.",
  skipped: "Did not run, so the history was not scanned.",
};

/** What the trees that were scanned hold; null when none was. */
function auditHeadline(summary: AuditSummary): string | null {
  const severe = summary.packages.filter((pkg) => isSevere(pkg.worst));
  const fixable = severe.filter((pkg) => pkg.severeFixable).length;
  const unfixable = severe.length - fixable;
  const packages = plural(severe.length, "package", "packages");
  if (severe.length > 0) {
    if (unfixable === 0) {
      return `:rotating_light: *Fixable HIGH/CRITICAL advisories in ${packages}.*`;
    }
    if (fixable === 0) {
      return (
        `:rotating_light: *HIGH/CRITICAL advisories in ${packages}*, with no fix available yet.`
      );
    }
    return (
      `:rotating_light: *HIGH/CRITICAL advisories in ${packages}*: ${fixable} fixable, ` +
      `${unfixable} with no fix available yet.`
    );
  }
  if (summary.packages.length > 0) {
    return (
      `:large_orange_diamond: Advisories in ` +
      `${plural(summary.packages.length, "package", "packages")}, none HIGH/CRITICAL.`
    );
  }
  if (summary.completed === 0) {
    return null;
  }
  return auditFailureExplained(summary)
    ? ":warning: No advisory in the trees that were scanned."
    : ":white_check_mark: No known advisory in any dependency tree.";
}

/** Why there is no report at all, from the audit job's result and the notify job's step. */
function noReportLine(audit: WeeklyRun["audit"]): string {
  const quiet = "The run's log says why. A quiet run is not evidence of a clean tree.";
  if (audit.result !== "success") {
    return `:x: No report: the audit job ${ended(audit.result)} and left no reports. ${quiet}`;
  }
  if (audit.download !== "success") {
    return `:x: No report: the audit's reports could not be downloaded. ${quiet}`;
  }
  return `:x: No report: the audit job passed, but its artifacts hold none. ${quiet}`;
}

function auditField(audit: WeeklyRun["audit"]): string {
  const summary = summariseAudit(audit.reports);
  const total = audit.reports.length;
  if (summary.missing === total) {
    return noReportLine(audit);
  }
  const headline = auditHeadline(summary);
  const lines = headline === null ? [] : [headline];
  if (summary.missing > 0) {
    lines.push(
      `:x: ${summary.missing} of ${total} reports ${summary.missing === 1 ? "is" : "are"} ` +
        "missing, so the trees were not fully scanned. The run's log says why.",
    );
  }
  if (summary.unreadable.length > 0) {
    lines.push(
      `:x: ${plural(summary.unreadable.length, "report", "reports")} could not be read, so ` +
        "the trees were not fully scanned.",
    );
  }
  if (summary.incomplete.length > 0) {
    lines.push(
      `:x: ${plural(summary.incomplete.length, "scan", "scans")} did not complete, so the ` +
        "trees were not fully scanned.",
    );
  }
  if (audit.result !== "success" && !auditFailureExplained(summary)) {
    lines.push(
      `:x: The job ${ended(audit.result)}, and its reports say nothing that fails it; the ` +
        "run's log says why.",
    );
  }
  return lines.join("\n");
}

/** The candidates whose check failed, so the scan is not complete; null when there are none. */
function uncheckedLine(unchecked: number): string | null {
  if (unchecked === 0) {
    return null;
  }
  const [their, them] =
    unchecked === 1 ? ["its", "it if it stays"] : ["their", "them if they stay"];
  return (
    `:x: ${plural(unchecked, "secret candidate", "secret candidates")} could not be checked at ` +
    `${their} provider, so the history was not fully scanned. Run the workflow again; ` +
    `.github/CONTRIBUTING.md says how to find ${them}.`
  );
}

function trufflehogField(trufflehog: WeeklyRun["trufflehog"]): string {
  const lines = [verifiedLine(trufflehog), uncheckedLine(trufflehog.unchecked ?? 0)];
  return lines.filter((line) => line !== null).join("\n");
}

/** What the scan verified; null when only {@link uncheckedLine} has something to say. */
function verifiedLine(trufflehog: WeeklyRun["trufflehog"]): string | null {
  const verified = trufflehog.verified ?? 0;
  if (verified > 0) {
    const secrets =
      `:rotating_light: ${plural(verified, "secret", "secrets")} in the history still ` +
      `${verified === 1 ? "works" : "work"}. Revoke each one where it was issued.`;
    const post = trufflehog.locationsPost;
    if (post === "success") {
      return `${secrets} Where each one is was posted before this message.`;
    }
    return (
      `${secrets}\n:x: Where each one is was not posted: that step ` +
      `${post === null ? "did not run" : ended(post)}. Run ` +
      `\`${SHOW_LOCATIONS}\` in a clone to see it.`
    );
  }
  if (trufflehogScanned(trufflehog)) {
    return trufflehog.unchecked === 0
      ? ":white_check_mark: No verified secret in the history."
      : null;
  }
  return `:x: ${NOT_SCANNED[trufflehog.result]} The run's log says why.`;
}

/**
 * The count step sets the finding count; only the upload to code scanning runs after it,
 * so a job that failed with a count is an upload that did not finish.
 */
function gitleaksField(gitleaks: WeeklyRun["gitleaks"]): string {
  const { result, findings: found } = gitleaks;
  if (found === null) {
    return `:x: ${NOT_SCANNED[result]} The run's log says why.`;
  }
  if (result !== "success") {
    const what = found === 0 ? "No finding" : plural(found, "finding", "findings");
    return (
      `:x: ${what} in the history, but the upload to code scanning did not ` +
      `finish (the job ${ended(result)}), so its alerts are not up to date.`
    );
  }
  return found === 0
    ? ":white_check_mark: No finding in the history."
    : `:mag: ${plural(found, "finding", "findings")} in code scanning to review.`;
}

function dependabotField(dependabot: WeeklyRun["dependabot"]): string {
  const { open, oldestDays } = dependabot;
  if (open === null) {
    return ":x: Not counted: dependabot-queue.sh failed. The run's log says why.";
  }
  if (open === 0) {
    return ":white_check_mark: No open pull request.";
  }
  const queue = plural(open, "open pull request", "open pull requests");
  let age = "";
  if (oldestDays === 0) {
    age = ", the oldest less than a day old";
  } else if (oldestDays !== null) {
    age = `, the oldest ${plural(oldestDays, "day", "days")} old`;
  }
  const overdue = oldestDays !== null && oldestDays > DEPENDABOT_OVERDUE_DAYS;
  return `${overdue ? ":warning:" : ":inbox_tray:"} ${queue}${age}.`;
}

/** The first {@link MAX_LINE_ITEMS} of `items`, each made by `show`, then how many more. */
function firstFew(items: readonly string[], show: (item: string) => string): string {
  const shown = items.slice(0, MAX_LINE_ITEMS).map(show).join(", ");
  const left = items.length - MAX_LINE_ITEMS;
  return left > 0 ? `${shown} +${left} more` : shown;
}

function fixText(pkg: PackageSummary): string {
  if (pkg.fix === null) {
    return "no fix available";
  }
  const unfixed =
    pkg.unfixed > 0
      ? ` (${plural(pkg.unfixed, "advisory", "advisories")} with no fix available)`
      : "";
  return `upgrade to ${codeSpan(pkg.fix)}${unfixed}`;
}

/**
 * One line per package: its versions, worst severity, advisories, fix and trees. An
 * advisory can have two ids, pnpm audit's and Trivy's, so the line names ids rather than
 * counting advisories.
 */
function packageLine(pkg: PackageSummary): string {
  const line =
    `• ${codeSpan(pkg.package)} ${firstFew(pkg.versions, (version) => codeSpan(version, 40))} — ` +
    `${pkg.worst} worst (${firstFew(pkg.ids, (id) => escapeMrkdwn(id, 40))}) — ` +
    `${fixText(pkg)} — in ${pkg.lanes.map((lane) => escapeMrkdwn(lane, 40)).join(", ")}`;
  const extras: string[] = [];
  if (pkg.consumerRisk.length > 0) {
    extras.push(
      "a customer's lockfile can keep it through " +
        firstFew(pkg.consumerRisk, (range) => codeSpan(range)),
    );
  }
  if (pkg.raiseFloor.length > 0) {
    extras.push(`raise the floor with ${firstFew(pkg.raiseFloor, (floor) => codeSpan(floor))}`);
  }
  return [line, ...extras].join("; ");
}

/** The sections that list the audit's packages and the scans that did not complete. */
function auditSections(audit: WeeklyRun["audit"]): Block[] {
  const summary = summariseAudit(audit.reports);
  const blocks: Block[] = [];
  if (summary.packages.length > 0) {
    // Only the packages with a HIGH/CRITICAL advisory, when there are any: they are what
    // to fix first, and a long list would hide them.
    const severe = summary.packages.filter((pkg) => isSevere(pkg.worst));
    const shown = severe.length > 0 ? severe : summary.packages;
    const title =
      severe.length > 0
        ? "*Packages with a HIGH/CRITICAL advisory*"
        : "*Packages with an advisory*";
    blocks.push(section(`${title}\n${fitLines(shown.map(packageLine), MAX_LIST_LINES)}`));
  }
  const failed = [
    ...summary.unreadable.map(
      ({ name, reason }) => `• ${escapeMrkdwn(name)}: ${escapeMrkdwn(reason, 200)}`,
    ),
    ...summary.incomplete.map(({ name, errors }) => {
      const why = errors.length === 0 ? "it gave no reason" : errors.join("; ");
      return `• ${escapeMrkdwn(name)}: ${escapeMrkdwn(why, 300)}`;
    }),
  ];
  if (failed.length > 0) {
    blocks.push(
      section(`*Dependency scans that did not complete*\n${fitLines(failed, MAX_LIST_LINES)}`),
    );
  }
  return blocks;
}

export type Level = "alert" | "notice";

/**
 * The weekly message: an alert, a notice, or null when every part ran and found nothing.
 * The alert opens with a header, :rotating_light: and "Security alert"; the notice with a
 * line, :information_source: and "Security notice". When no scan produced a result, the
 * alert's header says the scan failed.
 */
export function buildWeeklyMessage(
  run: WeeklyRun,
): { readonly level: Level; readonly payload: SlackPayload } | null {
  const { alerts, notices } = assess(run);
  if (alerts.length === 0 && notices.length === 0) {
    return null;
  }
  const isAlert = alerts.length > 0;
  const failed = !anyScanned(run);
  const summary = [...alerts, ...notices].join("; ");
  const scanned = `${run.context.repo} (${run.context.branch})`;
  const scannedMrkdwn = `${escapeMrkdwn(run.context.repo)} (${escapeMrkdwn(run.context.branch)})`;
  let opening: Block[];
  let text: string;
  if (failed) {
    opening = [
      header(`:rotating_light: Security alert: the weekly security scan of ${scanned} failed`),
      section(
        `*<${run.context.runUrl}|The run> failed: no scan produced a result*, so nothing is ` +
          `known about the dependencies or the history from it: ${summary}.`,
      ),
    ];
    text =
      `:rotating_light: Security alert: the weekly security scan of ${scannedMrkdwn} ` +
      `failed: ${summary}.`;
  } else if (isAlert) {
    opening = [
      header(`:rotating_light: Security alert: ${scanned}`),
      section(`*Weekly security scan*: ${summary}.`),
    ];
    text = `:rotating_light: Security alert: weekly security scan of ${scannedMrkdwn}: ${summary}.`;
  } else {
    opening = [
      section(
        `:information_source: *Security notice: weekly security scan of ${scannedMrkdwn}*: ` +
          `${summary}.`,
      ),
    ];
    text =
      `:information_source: Security notice: weekly security scan of ${scannedMrkdwn}: ` +
      `${summary}.`;
  }
  const fields = [
    `*Dependency audit*\n${auditField(run.audit)}`,
    `*TruffleHog (verified secrets)*\n${trufflehogField(run.trufflehog)}`,
    `*gitleaks (whole history)*\n${gitleaksField(run.gitleaks)}`,
    `*Dependabot queue*\n${dependabotField(run.dependabot)}`,
  ];
  const blocks: Block[] = [
    ...opening,
    { type: "section", fields: fields.map((text) => ({ type: "mrkdwn", text })) },
    ...auditSections(run.audit),
    contextBlock(run.context),
  ];
  return {
    level: isAlert ? "alert" : "notice",
    payload: {
      text,
      blocks,
      unfurl_links: false,
      unfurl_media: false,
    },
  };
}

// ---------------------------------------------------------------------------
// The verified secrets

/** Shows, in a clone, where each verified secret is; jq drops the secret itself. */
const SHOW_LOCATIONS =
  "trufflehog git file://. --results=verified --json | jq .SourceMetadata.Data.Git";

// TruffleHog's fields that hold the secret or what it opens. They are dropped while each
// line is parsed, so nothing after that can log or post them.
const SECRET_FIELDS = new Set([
  "Raw",
  "RawV2",
  "Redacted",
  "SecretParts",
  "ExtraData",
  "StructuredData",
]);

function objectOrEmpty(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {};
}

/**
 * Where one verified secret is: `Github: tests/x.ts, line 7, commit fedcba987654`. A secret
 * in a commit's message has no file or line. A part TruffleHog left out is named unknown,
 * since a secret that still works is worth an alert even when its place is not complete.
 */
function locationText(result: Json): string {
  const data = objectOrEmpty(objectOrEmpty(result["SourceMetadata"])["Data"]);
  const { file, line, commit } = objectOrEmpty(data["Git"]);
  const detector = result["DetectorName"];
  const named = (value: unknown, otherwise: string) =>
    typeof value === "string" && value !== "" ? value : otherwise;
  const place = [
    named(file, "unknown file"),
    ...(typeof line === "number" && line > 0 ? [`line ${line}`] : []),
    `commit ${named(commit, "unknown").slice(0, 12)}`,
  ];
  return `${named(detector, "unknown detector")}: ${place.join(", ")}`;
}

/**
 * Where each secret of TruffleHog's `--results=verified --json` output is, one JSON object
 * per line. Throws an InputError on a line that is not one, naming the line, never its text.
 */
export function parseLocations(content: string): string[] {
  return content.split("\n").flatMap((line, index) => {
    if (line.trim() === "") {
      return [];
    }
    const what = `LOCATIONS_FILE line ${index + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(line, (key, item: unknown) => (SECRET_FIELDS.has(key) ? undefined : item));
    } catch {
      throw new InputError(`${what} is not JSON.`);
    }
    return [locationText(object(value, what))];
  });
}

export function buildVerifiedSecretsPayload(
  context: RunContext,
  locations: readonly string[],
): SlackPayload {
  const scanned = `${context.repo} (${context.branch})`;
  const secrets = plural(locations.length, "secret that still works", "secrets that still work");
  // A location names a detector, file, line and commit; a file name is untrusted.
  const lines = locations.map((location) => `• ${codeSpan(location, 300)}`);
  return {
    text:
      `:rotating_light: Security alert: TruffleHog verified ${secrets} in ` +
      `${escapeMrkdwn(context.repo)} (${escapeMrkdwn(context.branch)}). Revoke each one ` +
      "where it was issued.",
    blocks: [
      header(`:rotating_light: Security alert: verified secrets in ${scanned}`),
      section(
        `*TruffleHog verified ${secrets}.* Revoke each one where it was issued: removing ` +
          "it from the code does not, as it stays in the history.",
      ),
      section(fitLines(lines, MAX_LOCATION_LINES)),
      contextBlock(context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

// ---------------------------------------------------------------------------
// The step

function scannedNodeVersions(env: Env): string[] {
  const versions = required(env, "SCANNED_NODE_VERSIONS").split(" ");
  if (!versions.every((version) => /^\d+\.\d+\.\d+$/.test(version))) {
    throw new InputError("SCANNED_NODE_VERSIONS is not a list of versions, one space apart.");
  }
  return versions;
}

async function weeklyRun(env: Env, context: RunContext): Promise<WeeklyRun> {
  return {
    context,
    audit: {
      result: jobResult(env, "AUDIT_RESULT"),
      download: jobResult(env, "AUDIT_DOWNLOAD"),
      reports: await readAuditReports(required(env, "AUDIT_DIR"), scannedNodeVersions(env)),
    },
    gitleaks: {
      result: jobResult(env, "GITLEAKS_RESULT"),
      findings: optionalCount(env, "GITLEAKS_FINDINGS"),
    },
    trufflehog: {
      result: jobResult(env, "TRUFFLEHOG_RESULT"),
      verified: optionalCount(env, "TRUFFLEHOG_VERIFIED"),
      unchecked: optionalCount(env, "TRUFFLEHOG_UNCHECKED"),
      locationsPost:
        (env["TRUFFLEHOG_LOCATIONS_POST"] ?? "") === ""
          ? null
          : jobResult(env, "TRUFFLEHOG_LOCATIONS_POST"),
    },
    dependabot: {
      open: optionalCount(env, "DEPENDABOT_OPEN"),
      oldestDays: optionalCount(env, "DEPENDABOT_OLDEST_DAYS"),
    },
  };
}

/**
 * The locations in the file LOCATIONS_FILE names. The workflow posts them only once the
 * scan verified a secret, so a file that is missing or names none is an error: a pass
 * would let the weekly message say they were posted.
 */
async function readLocations(path: string): Promise<string[]> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) {
      throw new InputError("LOCATIONS_FILE names a file that does not exist.");
    }
    throw error;
  }
  const locations = parseLocations(content);
  if (locations.length === 0) {
    throw new InputError("LOCATIONS_FILE holds no verified secret.");
  }
  return locations;
}

const NOTICES = ["weekly", "verified-secrets"] as const;

async function build(env: Env): Promise<Message | { readonly nothing: string }> {
  const notice = NOTICES.find((known) => known === env["SLACK_NOTICE"]);
  if (notice === undefined) {
    throw new InputError(`SLACK_NOTICE is not one of ${NOTICES.join(", ")}.`);
  }
  const context = runContext(env);
  if (notice === "weekly") {
    const message = buildWeeklyMessage(await weeklyRun(env, context));
    if (message === null) {
      return { nothing: "The weekly scan found nothing, so nothing is posted." };
    }
    return {
      payload: message.payload,
      what: `the weekly security ${message.level}`,
      secretName: SECRET_NAME,
      notConfigured:
        `${SECRET_NAME} is not set on this repository, so the weekly security scan's ` +
        "results were not posted. Add the secret to post them.",
    };
  }
  return {
    payload: buildVerifiedSecretsPayload(
      context,
      await readLocations(required(env, "LOCATIONS_FILE")),
    ),
    what: "where the verified secrets are",
    secretName: SECRET_NAME,
    notConfigured:
      `${SECRET_NAME} is not set, so where each verified secret is was not posted. Run ` +
      `${SHOW_LOCATIONS} in a clone to see it.`,
  };
}

/** Builds the message SLACK_NOTICE names and posts it. Returns the exit code. */
export async function main(io: Io): Promise<number> {
  return runStep(io, () => build(io.env));
}

if (import.meta.main) {
  process.exitCode = await main(processIo());
}
