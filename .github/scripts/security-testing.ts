// What security-slack.test.ts and slack-previews.ts share: dependency audit reports as
// scripts/audit-dependencies.mjs writes them, laid out as the Security workflow's notify
// job downloads them.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { REPORT_KINDS } from "./security-slack.ts";

/** Reports a real run wrote, without each lane's `expectedPackages`: MEDIUM advisories. */
const CAPTURED = join(import.meta.dirname, "testdata", "security-slack", "notice");

/** The Node versions the Security workflow scans on. */
export const NODE_VERSIONS = ["22.13.0", "24.0.0"] as const;

export interface RawFinding {
  readonly id: string;
  readonly package: string;
  readonly versions: readonly string[];
  readonly severity: string;
  readonly fixedVersions: string;
  readonly fixable: boolean;
  readonly paths: readonly string[];
  readonly url: string;
  readonly consumerRisk?: readonly string[];
  readonly raiseFloor?: string;
}

export interface RawLane {
  readonly name: string;
  readonly status: string;
  readonly scans: readonly {
    readonly scanner: string;
    readonly packageCount: number;
    readonly findings: readonly RawFinding[];
  }[];
  readonly errors: readonly string[];
}

export interface RawReport {
  readonly status: string;
  readonly node: string;
  readonly pnpm: string;
  readonly lanes: readonly RawLane[];
  readonly artifact: null;
  readonly consumerRisk: number;
}

/** A MEDIUM advisory with a fix, with `changes` on top. */
export function rawFinding(changes: Partial<RawFinding> = {}): RawFinding {
  return {
    id: "GHSA-aaaa-bbbb-cccc",
    package: "follow-redirects",
    versions: ["1.15.0"],
    severity: "moderate",
    fixedVersions: ">=1.15.6",
    fixable: true,
    paths: ["axios>follow-redirects"],
    url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
    ...changes,
  };
}

/** A lane whose scan completed, with `findings` from pnpm audit; `changes` on top. */
export function rawLane(
  name: string,
  findings: readonly RawFinding[] = [],
  changes: Partial<RawLane> = {},
): RawLane {
  return {
    name,
    status: "PASS",
    scans: [
      { scanner: "pnpm", packageCount: 81, findings },
      { scanner: "trivy", packageCount: 66, findings: [] },
    ],
    errors: [],
    ...changes,
  };
}

/** A lane whose scan did not complete, for the reasons in `errors`. */
export function invalidLane(name: string, errors: readonly string[]): RawLane {
  return rawLane(name, [], { status: "INVALID", scans: [], errors });
}

/** A report with `lanes`, whose status is the worst of theirs. */
export function rawReport(lanes: readonly RawLane[] = [rawLane("locked-runtime")]): RawReport {
  const status =
    ["INVALID", "FAIL"].find((worst) => lanes.some((lane) => lane.status === worst)) ?? "PASS";
  return { status, node: "v22.13.0", pnpm: "12.8.1", lanes, artifact: null, consumerRisk: 0 };
}

/** A report's path under AUDIT_DIR, in its Node version's artifact. */
export function reportPath(version: string, kind: (typeof REPORT_KINDS)[number]): string {
  return join(`dependency-security-${version}`, kind, "report.json");
}

/** What AUDIT_DIR holds when every report is `report`: each file's path and its text. */
export function auditFiles(report: RawReport = rawReport()): Record<string, string> {
  return Object.fromEntries(
    NODE_VERSIONS.flatMap((version) =>
      REPORT_KINDS.map((kind) => [reportPath(version, kind), JSON.stringify(report)]),
    ),
  );
}

/** What AUDIT_DIR holds when both Node versions wrote the captured reports. */
export async function capturedAuditFiles(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const kind of REPORT_KINDS) {
    const report = await readFile(join(CAPTURED, `${kind}.json`), "utf8");
    for (const version of NODE_VERSIONS) {
      files[reportPath(version, kind)] = report;
    }
  }
  return files;
}
