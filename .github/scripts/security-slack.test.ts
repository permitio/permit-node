// Tests for security-slack.ts: `node --test .github/scripts/security-slack.test.ts`.
// testdata/security-slack/notice holds reports scripts/audit-dependencies.mjs wrote on a
// real run; scripts/audit-dependencies.test.mjs checks that this script still reads what
// it writes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  type AuditReport,
  buildVerifiedSecretsPayload,
  buildWeeklyMessage,
  compareVersions,
  lowestFix,
  main,
  type NamedReport,
  parseAuditReport,
  parseLocations,
  readAuditReport,
  type WeeklyRun,
} from "./security-slack.ts";
import {
  auditFiles,
  capturedAuditFiles,
  invalidLane,
  NODE_VERSIONS,
  rawFinding,
  type RawFinding,
  rawLane,
  type RawLane,
  rawReport,
  reportPath,
} from "./security-testing.ts";
import { type Block, InputError, runContext, type SlackPayload } from "./slack.ts";
import { posted, recordingIo, RUNNER_ENV, WEBHOOK } from "./slack-testing.ts";

const TESTDATA = join(import.meta.dirname, "testdata", "security-slack");
const TRUFFLEHOG_OUTPUT = join(TESTDATA, "trufflehog.jsonl");
const CONTEXT = runContext(RUNNER_ENV);
const NAME = "Node 22.13.0 security-report";
const SHOW_LOCATIONS =
  "trufflehog git file://. --results=verified --json | jq .SourceMetadata.Data.Git";

function readReport(lanes?: readonly RawLane[]): AuditReport {
  return parseAuditReport(rawReport(lanes));
}

type Audit = WeeklyRun["audit"];

/** The audit part of a run: its job and the download passed, with `changes`. */
function audit(changes: Partial<Audit> = {}): Audit {
  return {
    result: "success",
    download: "success",
    reports: [{ name: NAME, report: readReport() }],
    ...changes,
  };
}

/** A run that found nothing, with `changes` on top. */
function run(changes: Partial<WeeklyRun> = {}): WeeklyRun {
  return {
    context: CONTEXT,
    audit: audit(),
    gitleaks: { result: "success", findings: 0 },
    trufflehog: { result: "success", verified: 0, unchecked: 0, locationsPost: null },
    dependabot: { open: 2, oldestDays: 3 },
    ...changes,
  };
}

function withLanes(lanes: readonly RawLane[], result: Audit["result"] = "success"): WeeklyRun {
  return run({ audit: audit({ result, reports: [{ name: NAME, report: readReport(lanes) }] }) });
}

function withFindings(...findings: readonly RawFinding[]): WeeklyRun {
  return withLanes([rawLane("locked-runtime", findings)]);
}

const HIGH = rawFinding({ severity: "high" });
const MISSING: NamedReport = { name: "Node 24.0.0 security-report", report: { state: "missing" } };

/** A run in which no scan produced a result. */
const NOTHING_SCANNED = run({
  audit: audit({ result: "failure", download: "failure", reports: [MISSING] }),
  gitleaks: { result: "cancelled", findings: null },
  trufflehog: { result: "failure", verified: null, unchecked: null, locationsPost: "skipped" },
  dependabot: { open: null, oldestDays: null },
});

function message(weekly: WeeklyRun) {
  const built = buildWeeklyMessage(weekly);
  assert.ok(built !== null, "expected a message");
  return built;
}

function blockTexts(payload: SlackPayload): string[] {
  return payload.blocks.flatMap((block: Block) => {
    switch (block.type) {
      case "header":
        return [block.text.text];
      case "context":
        return block.elements.map((element) => element.text);
      case "section":
        return "fields" in block ? block.fields.map((field) => field.text) : [block.text.text];
    }
  });
}

/** The text under the bold `title` that opens a field or a section. */
function field(payload: SlackPayload, title: string): string {
  const found = blockTexts(payload).find((text) => text.startsWith(`*${title}*\n`));
  assert.ok(found !== undefined, `no field ${title}`);
  return found.slice(title.length + 3);
}

function listed(payload: SlackPayload, title: string): string[] {
  return field(payload, title).split("\n");
}

const FIELDS = [
  "Dependency audit",
  "TruffleHog (verified secrets)",
  "gitleaks (whole history)",
  "Dependabot queue",
] as const;

/** The fields with a line marked :x:, the red mark of a part that failed or did not run. */
function redFields(payload: SlackPayload): string[] {
  return FIELDS.filter((title) =>
    listed(payload, title).some((line) => line.startsWith(":x:")),
  );
}

/** A new directory that holds `files`, each at its path. */
async function directory(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "security-slack-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

describe("readAuditReport", () => {
  it("reads the reports a real run wrote", async () => {
    const report = await readAuditReport(join(TESTDATA, "notice", "security-report.json"));
    assert.ok(report.state === "read");
    assert.equal(report.status, "PASS");
    assert.deepEqual(
      report.lanes.map((lane) => [lane.name, lane.findings.length]),
      [
        ["locked-runtime", 0],
        ["development-tooling", 4],
        ["migration-skill", 0],
        ["minimum-runtime", 4],
        ["newest-runtime", 0],
      ],
    );
    assert.deepEqual(report.lanes[1]?.findings[0], {
      id: "GHSA-g3hv-75wg-m249",
      package: "minimatch",
      versions: ["10.2.6"],
      severity: "MEDIUM",
      fixable: true,
      fixedVersions: ">=11.0.1",
      consumerRisk: [],
      raiseFloor: null,
    });
  });

  it("says when there is no report", async () => {
    const dir = await directory({});
    assert.deepEqual(await readAuditReport(join(dir, "absent.json")), { state: "missing" });
  });

  const lane = rawLane("locked-runtime");
  /** A report whose one finding has `changes` a real report would not have. */
  const withOdd = (changes: Readonly<Record<string, unknown>>) =>
    JSON.stringify(
      rawReport([rawLane("a", [{ ...rawFinding(), ...changes } as unknown as RawFinding])]),
    );
  const unreadable: [string, string, string][] = [
    ["text that is not JSON", "{not json", "it is not JSON"],
    ["a list", "[]", "The report is not a JSON object."],
    ["a report without lanes", '{"status": "PASS"}', "The report has no list lanes."],
    ["a report with no lane", JSON.stringify(rawReport([])), "The report lists no lane."],
    [
      "a status it does not know",
      JSON.stringify({ ...rawReport(), status: "CLEAN" }),
      "The report has no status PASS, FAIL or INVALID.",
    ],
    [
      "a lane without scans",
      JSON.stringify(rawReport([{ ...lane, scans: "none" } as unknown as RawLane])),
      "lanes[0] has no list scans.",
    ],
    [
      "a severity it does not know",
      withOdd({ severity: "severe" }),
      "lanes[0].scans[0].findings[0] has a severity this script does not know.",
    ],
    [
      "a finding whose versions are not text",
      withOdd({ versions: [1] }),
      "lanes[0].scans[0].findings[0] has a versions that is not all text.",
    ],
    [
      "a finding that does not say whether it has a fix",
      withOdd({ fixable: "yes" }),
      "lanes[0].scans[0].findings[0] has no true or false fixable.",
    ],
  ];
  for (const [what, content, reason] of unreadable) {
    it(`calls ${what} unreadable`, async () => {
      const dir = await directory({ "report.json": content });
      assert.deepEqual(await readAuditReport(join(dir, "report.json")), {
        state: "unreadable",
        reason,
      });
    });
  }
});

describe("compareVersions", () => {
  it("orders versions as semver does", () => {
    const ordered = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0",
      "1.2.0",
      "1.10.0",
      "2.0.0",
    ];
    assert.deepEqual(ordered.toReversed().toSorted(compareVersions), ordered);
    assert.equal(compareVersions("1.2.0+build.1", "1.2.0"), 0);
  });
});

describe("lowestFix", () => {
  for (const [installed, fixedVersions, expected] of [
    ["1.15.0", ">=1.15.6", "1.15.6"],
    ["1.0.0", ">=1.2.4 <2.0.0 || >=2.0.1", "1.2.4"],
    ["2.0.0", ">=1.2.4 <2.0.0 || >=2.0.1", "2.0.1"],
    ["4.0.0", "2.6.9, 3.1.0, 3.2.7, 4.3.1", "4.3.1"],
    ["3.0.0", "4.1.0, 3.1.0, 2.2.0", "3.1.0"],
    ["2.0.0-rc.1", "2.0.0", "2.0.0"],
    ["5.0.0", "4.3.1", null],
    ["1.0.0", "", null],
  ] as const) {
    it(`gives ${expected ?? "none"} for ${installed} fixed in "${fixedVersions}"`, () => {
      const report = parseAuditReport(
        rawReport([rawLane("a", [rawFinding({ versions: [installed], fixedVersions })])]),
      );
      const [finding] = report.lanes[0]?.findings ?? [];
      assert.ok(finding !== undefined);
      assert.equal(lowestFix(finding), expected);
      assert.equal(lowestFix({ ...finding, fixable: false }), null);
    });
  }
});

describe("buildWeeklyMessage", () => {
  it("posts nothing when the run found nothing", () => {
    assert.equal(buildWeeklyMessage(run()), null);
  });

  it("posts nothing for open Dependabot pull requests alone", () => {
    assert.equal(buildWeeklyMessage(run({ dependabot: { open: 9, oldestDays: 40 } })), null);
  });

  it("alerts on HIGH and CRITICAL advisories, with each package to fix", () => {
    const unfixed = rawFinding({
      id: "CVE-2026-1",
      package: "axios",
      versions: ["1.22.0"],
      severity: "critical",
      fixable: false,
      fixedVersions: "",
    });
    const low = rawFinding({ package: "debug", severity: "low" });
    const { level, payload } = message(
      withLanes([
        rawLane("locked-runtime", [HIGH, low]),
        rawLane("newest-runtime", [HIGH, unfixed]),
      ]),
    );

    assert.equal(level, "alert");
    assert.deepEqual(payload.blocks[0], {
      type: "header",
      text: {
        type: "plain_text",
        text: ":rotating_light: Security alert: permitio/permit-node (main)",
        emoji: true,
      },
    });
    const summaryLine = "HIGH/CRITICAL advisories in 2 packages";
    assert.equal(blockTexts(payload)[1], `*Weekly security scan*: ${summaryLine}.`);
    assert.equal(
      payload.text,
      ":rotating_light: Security alert: weekly security scan of permitio/permit-node (main): " +
        `${summaryLine}.`,
    );
    assert.equal(
      field(payload, "Dependency audit"),
      ":rotating_light: *HIGH/CRITICAL advisories in 2 packages*: 1 fixable, 1 with no fix " +
        "available yet.",
    );
    // The LOW one's package is left out while there are HIGH/CRITICAL ones.
    assert.deepEqual(listed(payload, "Packages with a HIGH/CRITICAL advisory"), [
      "• `axios` `1.22.0` — CRITICAL worst (CVE-2026-1) — no fix available — in newest-runtime",
      "• `follow-redirects` `1.15.0` — HIGH worst (GHSA-aaaa-bbbb-cccc) — upgrade to `1.15.6` " +
        "— in locked-runtime, newest-runtime",
    ]);
    assert.equal(
      blockTexts(payload).at(-1),
      "Branch `main` · Commit " +
        `<https://github.com/permitio/permit-node/commit/${RUNNER_ENV.GITHUB_SHA}|0123456> · ` +
        "<https://github.com/permitio/permit-node/actions/runs/42|View the run>",
    );
  });

  it("gives the captured reports' advisories below HIGH a notice", async () => {
    const report = await readAuditReport(join(TESTDATA, "notice", "security-report.json"));
    const { level, payload } = message(
      run({ audit: audit({ reports: [{ name: NAME, report }] }) }),
    );

    assert.equal(level, "notice");
    assert.ok(!payload.blocks.some((block) => block.type === "header"));
    const summaryLine = "advisories in 3 packages, none HIGH/CRITICAL";
    assert.equal(
      blockTexts(payload)[0],
      ":information_source: *Security notice: weekly security scan of permitio/permit-node " +
        `(main)*: ${summaryLine}.`,
    );
    assert.ok(payload.text.startsWith(":information_source: Security notice: "));
    assert.equal(
      field(payload, "Dependency audit"),
      ":large_orange_diamond: Advisories in 3 packages, none HIGH/CRITICAL.",
    );
    assert.deepEqual(listed(payload, "Packages with an advisory"), [
      "• `fast-copy` `3.0.0` — MEDIUM worst (GHSA-jggr-w7fw-pc2j) — upgrade to `3.1.0` — in " +
        "minimum-runtime",
      "• `minimatch` `10.2.6` — MEDIUM worst (CVE-2026-118764, CVE-2026-140006, " +
        "GHSA-c859-jr93-m5j4 +1 more) — upgrade to `11.0.8` — in development-tooling",
      "• `debug` `4.0.0` — LOW worst (CVE-2017-16137, GHSA-gxpj-cx7g-858c) — upgrade to " +
        "`4.3.1` — in minimum-runtime",
    ]);
  });

  it("names every scan's result in its fields", () => {
    const { payload } = message(withFindings(rawFinding()));
    assert.equal(
      field(payload, "TruffleHog (verified secrets)"),
      ":white_check_mark: No verified secret in the history.",
    );
    assert.equal(
      field(payload, "gitleaks (whole history)"),
      ":white_check_mark: No finding in the history.",
    );
    assert.equal(
      field(payload, "Dependabot queue"),
      ":inbox_tray: 2 open pull requests, the oldest 3 days old.",
    );
  });

  const alerts: [string, WeeklyRun, string][] = [
    ["a HIGH advisory", withFindings(HIGH), "HIGH/CRITICAL advisories in 1 package"],
    [
      "a CRITICAL advisory with no fix",
      withFindings(rawFinding({ severity: "critical", fixable: false, fixedVersions: "" })),
      "HIGH/CRITICAL advisories in 1 package",
    ],
    [
      "a HIGH advisory only a customer's lockfile can keep",
      withFindings({ ...HIGH, consumerRisk: ["axios@1.22.0 allows follow-redirects@^1.15.0"] }),
      "HIGH/CRITICAL advisories in 1 package",
    ],
    [
      "a verified secret",
      run({
        trufflehog: { result: "failure", verified: 2, unchecked: 0, locationsPost: "success" },
      }),
      "2 verified secrets",
    ],
  ];
  for (const [what, weekly, phrase] of alerts) {
    it(`alerts on ${what}, with no part in red`, () => {
      const { level, payload } = message(weekly);
      assert.equal(level, "alert");
      assert.ok(payload.text.includes(phrase), payload.text);
      assert.equal(payload.blocks[0]?.type, "header");
      assert.deepEqual(redFields(payload), []);
    });
  }

  const QUIET = "The run's log says why. A quiet run is not evidence of a clean tree.";
  // Each part that failed, was cancelled or did not run: the phrase the alert gives it,
  // its field, and the line that field marks :x:.
  const failures: [string, WeeklyRun, string, (typeof FIELDS)[number], string][] = [
    [
      "an audit job that ended before uploading its reports",
      run({ audit: audit({ result: "cancelled", download: "failure", reports: [MISSING] }) }),
      "a dependency audit that left no report",
      "Dependency audit",
      `:x: No report: the audit job was cancelled and left no reports. ${QUIET}`,
    ],
    [
      "audit reports that could not be downloaded",
      run({ audit: audit({ download: "failure", reports: [MISSING] }) }),
      "a dependency audit that left no report",
      "Dependency audit",
      `:x: No report: the audit's reports could not be downloaded. ${QUIET}`,
    ],
    [
      "an audit job that passed with no report in its artifacts",
      run({ audit: audit({ reports: [MISSING] }) }),
      "a dependency audit that left no report",
      "Dependency audit",
      `:x: No report: the audit job passed, but its artifacts hold none. ${QUIET}`,
    ],
    [
      "one report that is missing",
      run({ audit: audit({ reports: [...audit().reports, MISSING] }) }),
      "1 missing dependency audit report",
      "Dependency audit",
      ":x: 1 of 2 reports is missing, so the trees were not fully scanned. The run's log " +
        "says why.",
    ],
    [
      "a report that could not be read",
      run({
        audit: audit({
          reports: [
            ...audit().reports,
            { name: "other", report: { state: "unreadable", reason: "it is not JSON" } },
          ],
        }),
      }),
      "1 dependency audit report that could not be read",
      "Dependency audit",
      ":x: 1 report could not be read, so the trees were not fully scanned.",
    ],
    [
      "a lane whose scan did not complete",
      withLanes(
        [rawLane("locked-runtime"), invalidLane("newest-runtime", ["trivy: no output."])],
        "failure",
      ),
      "1 dependency scan that did not complete",
      "Dependency audit",
      ":x: 1 scan did not complete, so the trees were not fully scanned.",
    ],
    [
      "an audit job that failed with clean reports",
      withLanes([rawLane("locked-runtime")], "failure"),
      "a dependency audit job that failed",
      "Dependency audit",
      ":x: The job failed, and its reports say nothing that fails it; the run's log says why.",
    ],
    [
      "a TruffleHog scan that did not complete",
      run({
        trufflehog: { result: "failure", verified: 0, unchecked: 0, locationsPost: "skipped" },
      }),
      "a TruffleHog scan that did not complete",
      "TruffleHog (verified secrets)",
      ":x: Did not complete, so the history was not fully scanned. The run's log says why.",
    ],
    [
      "a TruffleHog scan that was cancelled",
      run({
        trufflehog: { result: "cancelled", verified: null, unchecked: null, locationsPost: null },
      }),
      "a TruffleHog scan that did not complete",
      "TruffleHog (verified secrets)",
      ":x: Cancelled, so the history was not fully scanned. The run's log says why.",
    ],
    [
      "a TruffleHog job that did not run",
      run({
        trufflehog: { result: "skipped", verified: null, unchecked: null, locationsPost: null },
      }),
      "a TruffleHog scan that did not complete",
      "TruffleHog (verified secrets)",
      ":x: Did not run, so the history was not scanned. The run's log says why.",
    ],
    [
      "a TruffleHog job that passed without a count",
      run({
        trufflehog: {
          result: "success",
          verified: null,
          unchecked: null,
          locationsPost: "skipped",
        },
      }),
      "a TruffleHog scan that did not complete",
      "TruffleHog (verified secrets)",
      ":x: The job passed but gave no count, so its result is unknown. The run's log says why.",
    ],
    [
      "a TruffleHog scan that could not check two candidates",
      run({ trufflehog: { result: "success", verified: 0, unchecked: 2, locationsPost: null } }),
      "a TruffleHog scan that could not check 2 secret candidates",
      "TruffleHog (verified secrets)",
      ":x: 2 secret candidates could not be checked at their provider, so the history was " +
        "not fully scanned. Run the workflow again; .github/CONTRIBUTING.md says how to find " +
        "them if they stay.",
    ],
    [
      "a TruffleHog scan that verified a secret and could not check another",
      run({
        trufflehog: { result: "failure", verified: 1, unchecked: 1, locationsPost: "success" },
      }),
      "1 verified secret; a TruffleHog scan that could not check 1 secret candidate",
      "TruffleHog (verified secrets)",
      ":x: 1 secret candidate could not be checked at its provider, so the history was not " +
        "fully scanned. Run the workflow again; .github/CONTRIBUTING.md says how to find it " +
        "if it stays.",
    ],
    [
      "a TruffleHog job that did not count what it could not check",
      run({
        trufflehog: { result: "success", verified: 0, unchecked: null, locationsPost: null },
      }),
      "a TruffleHog scan that did not complete",
      "TruffleHog (verified secrets)",
      ":x: The job passed but gave no count, so its result is unknown. The run's log says why.",
    ],
    [
      "a verified secret whose locations were not posted",
      run({
        trufflehog: { result: "failure", verified: 1, unchecked: 0, locationsPost: "failure" },
      }),
      "1 verified secret",
      "TruffleHog (verified secrets)",
      ":x: Where each one is was not posted: that step failed. Run " +
        `\`${SHOW_LOCATIONS}\` in a clone to see it.`,
    ],
    [
      "a gitleaks scan that did not count",
      run({ gitleaks: { result: "failure", findings: null } }),
      "a gitleaks scan that did not complete",
      "gitleaks (whole history)",
      ":x: Did not complete, so the history was not fully scanned. The run's log says why.",
    ],
    [
      "a gitleaks job that was cancelled",
      run({ gitleaks: { result: "cancelled", findings: null } }),
      "a gitleaks scan that did not complete",
      "gitleaks (whole history)",
      ":x: Cancelled, so the history was not fully scanned. The run's log says why.",
    ],
    [
      "a gitleaks upload that failed",
      run({ gitleaks: { result: "failure", findings: 0 } }),
      "a gitleaks upload to code scanning that did not finish",
      "gitleaks (whole history)",
      ":x: No finding in the history, but the upload to code scanning did not finish (the " +
        "job failed), so its alerts are not up to date.",
    ],
    [
      "a Dependabot queue that was not counted",
      run({ dependabot: { open: null, oldestDays: null } }),
      "a Dependabot queue that was not counted",
      "Dependabot queue",
      ":x: Not counted: dependabot-queue.sh failed. The run's log says why.",
    ],
  ];
  for (const [what, weekly, phrase, title, line] of failures) {
    it(`alerts on ${what}, marking that part alone in red`, () => {
      const { level, payload } = message(weekly);
      assert.equal(level, "alert");
      assert.equal(payload.blocks[0]?.type, "header");
      assert.ok(payload.text.includes(phrase), payload.text);
      assert.deepEqual(redFields(payload), [title]);
      assert.ok(listed(payload, title).includes(line), field(payload, title));
      // The parts that ran are shown as they are.
      const [other, clean] =
        title === "gitleaks (whole history)"
          ? [
              "TruffleHog (verified secrets)",
              ":white_check_mark: No verified secret in the history.",
            ]
          : ["gitleaks (whole history)", ":white_check_mark: No finding in the history."];
      assert.equal(field(payload, other), clean);
    });
  }

  it("never calls the trees clean while a report is missing or a scan did not complete", () => {
    for (const weekly of [
      run({ audit: audit({ reports: [...audit().reports, MISSING] }) }),
      withLanes([rawLane("locked-runtime"), invalidLane("newest-runtime", [])]),
    ]) {
      const [headline] = listed(message(weekly).payload, "Dependency audit");
      assert.equal(headline, ":warning: No advisory in the trees that were scanned.");
    }
  });

  it("marks every part that failed in one alert", () => {
    const { payload } = message(
      run({
        gitleaks: { result: "failure", findings: null },
        dependabot: { open: null, oldestDays: null },
      }),
    );
    assert.deepEqual(redFields(payload), ["gitleaks (whole history)", "Dependabot queue"]);
    assert.equal(
      field(payload, "TruffleHog (verified secrets)"),
      ":white_check_mark: No verified secret in the history.",
    );
    assert.equal(
      blockTexts(payload)[0],
      ":rotating_light: Security alert: permitio/permit-node (main)",
    );
  });

  it("says the run failed, with its link, when no scan produced a result", () => {
    const { level, payload } = message(NOTHING_SCANNED);
    assert.equal(level, "alert");
    const runUrl = "https://github.com/permitio/permit-node/actions/runs/42";
    assert.deepEqual(blockTexts(payload).slice(0, 2), [
      ":rotating_light: Security alert: the weekly security scan of permitio/permit-node " +
        "(main) failed",
      `*<${runUrl}|The run> failed: no scan produced a result*, so nothing is known about the ` +
        "dependencies or the history from it: a dependency audit that left no report; a " +
        "TruffleHog scan that did not complete; a gitleaks scan that did not complete; a " +
        "Dependabot queue that was not counted.",
    ]);
    assert.ok(
      payload.text.startsWith(
        ":rotating_light: Security alert: the weekly security scan of permitio/permit-node " +
          "(main) failed: ",
      ),
      payload.text,
    );
    assert.deepEqual(redFields(payload), [...FIELDS]);
    assert.ok(blockTexts(payload).at(-1)?.includes(`<${runUrl}|View the run>`));
  });

  it("does not say the run failed while one scan produced a result", () => {
    for (const weekly of [
      { ...NOTHING_SCANNED, gitleaks: { result: "success", findings: 0 } } as const,
      {
        ...NOTHING_SCANNED,
        trufflehog: { result: "success", verified: 0, unchecked: 0, locationsPost: null },
      } as const,
      { ...NOTHING_SCANNED, audit: audit() },
    ]) {
      const { payload } = message(weekly);
      assert.equal(
        blockTexts(payload)[0],
        ":rotating_light: Security alert: permitio/permit-node (main)",
      );
    }
  });

  const notices: [string, WeeklyRun, string][] = [
    [
      "an advisory below HIGH",
      withFindings(rawFinding()),
      "advisories in 1 package, none HIGH/CRITICAL",
    ],
    [
      "an advisory of unknown severity",
      withFindings(rawFinding({ severity: "unknown" })),
      "advisories in 1 package, none HIGH/CRITICAL",
    ],
    [
      "gitleaks findings to review",
      run({ gitleaks: { result: "success", findings: 3 } }),
      "3 gitleaks findings to review",
    ],
  ];
  for (const [what, weekly, phrase] of notices) {
    it(`gives ${what} a notice`, () => {
      const { level, payload } = message(weekly);
      assert.equal(level, "notice");
      assert.ok(payload.text.includes(phrase), payload.text);
      assert.deepEqual(redFields(payload), []);
    });
  }

  it("does not blame the audit job for a failure its reports explain", () => {
    const { payload } = message(withLanes([invalidLane("locked-runtime", ["x"])], "failure"));
    assert.ok(!payload.text.includes("audit job that failed"), payload.text);
  });

  it("lists the scans that did not complete, with why", () => {
    const unreadable = { state: "unreadable", reason: "it is <not> JSON" } as const;
    const report = readReport([
      invalidLane("newest-runtime", ["trivy: <x> is empty", "pnpm: no output"]),
      invalidLane("minimum-runtime", []),
    ]);
    const { payload } = message(
      run({
        audit: audit({
          reports: [
            { name: "Node 24.0.0 security-report", report: unreadable },
            { name: NAME, report },
          ],
        }),
      }),
    );
    assert.deepEqual(listed(payload, "Dependency scans that did not complete"), [
      "• Node 24.0.0 security-report: it is &lt;not&gt; JSON",
      "• Node 22.13.0 security-report, newest-runtime: trivy: &lt;x&gt; is empty; pnpm: no output",
      "• Node 22.13.0 security-report, minimum-runtime: it gave no reason",
    ]);
  });

  it("alerts on an INVALID report even when no lane says why", () => {
    const report = parseAuditReport({ ...rawReport(), status: "INVALID" });
    const { level, payload } = message(
      run({ audit: audit({ reports: [{ name: NAME, report }] }) }),
    );
    assert.equal(level, "alert");
    assert.deepEqual(listed(payload, "Dependency scans that did not complete"), [
      `• ${NAME}: it gave no reason`,
    ]);
  });

  it("words each package's fix, versions and where it can stay", () => {
    const { payload } = message(
      withFindings(
        rawFinding({
          package: "a",
          id: "X-1",
          versions: ["2.0.0", "1.0.0"],
          fixedVersions: "3.0.0",
        }),
        rawFinding({ package: "a", id: "X-2", fixable: false, fixedVersions: "" }),
        rawFinding({ package: "b", raiseFloor: "axios@1.23.0" }),
        rawFinding({ package: "c", consumerRisk: ["axios@1.22.0 allows c@^1.0.0"] }),
        rawFinding({ package: "d", versions: ["1.0.0", "1.1.0", "1.2.0", "1.3.0"] }),
      ),
    );
    assert.deepEqual(listed(payload, "Packages with an advisory"), [
      "• `a` `1.0.0`, `1.15.0`, `2.0.0` — MEDIUM worst (X-1, X-2) — upgrade to `3.0.0` " +
        "(1 advisory with no fix available) — in locked-runtime",
      "• `b` `1.15.0` — MEDIUM worst (GHSA-aaaa-bbbb-cccc) — upgrade to `1.15.6` — in " +
        "locked-runtime; raise the floor with `axios@1.23.0`",
      "• `c` `1.15.0` — MEDIUM worst (GHSA-aaaa-bbbb-cccc) — upgrade to `1.15.6` — in " +
        "locked-runtime; a customer's lockfile can keep it through " +
        "`axios@1.22.0 allows c@^1.0.0`",
      "• `d` `1.0.0`, `1.1.0`, `1.2.0` +1 more — MEDIUM worst (GHSA-aaaa-bbbb-cccc) — upgrade " +
        "to `1.15.6` — in locked-runtime",
    ]);
  });

  it("gives the version that fixes every advisory of a package", () => {
    const { payload } = message(
      withFindings(
        rawFinding({ id: "X-1", versions: ["1.0.0"], fixedVersions: "1.0.5" }),
        rawFinding({ id: "X-2", versions: ["1.0.0"], fixedVersions: "1.2.0" }),
        rawFinding({ id: "X-3", versions: ["1.0.0"], fixedVersions: "1.1.0" }),
      ),
    );
    assert.match(listed(payload, "Packages with an advisory")[0] ?? "", /upgrade to `1\.2\.0` —/);
  });

  it("lists ten packages and says how many more there are", () => {
    const findings = Array.from({ length: 12 }, (_, index) => rawFinding({ package: `p${index}` }));
    const { payload } = message(withFindings(...findings));
    const lines = listed(payload, "Packages with an advisory");
    assert.equal(lines.at(-1), "…and 2 more.");
    assert.equal(lines.length, 11);
  });

  it("keeps untrusted text from pinging or formatting", () => {
    const { payload } = message(
      withFindings(rawFinding({ package: "<!channel>`x", versions: ["*1*"], id: "*_<@U1>" })),
    );
    const [line = ""] = listed(payload, "Packages with an advisory");
    assert.ok(line.includes("`&lt;!channel&gt;’x` `*1*`"), line);
    assert.ok(!line.includes("<@U1>"), line);
  });

  it("says a Dependabot pull request opened today is less than a day old", () => {
    const { payload } = message(
      run({ gitleaks: { result: "success", findings: 1 }, dependabot: { open: 1, oldestDays: 0 } }),
    );
    assert.equal(
      field(payload, "Dependabot queue"),
      ":inbox_tray: 1 open pull request, the oldest less than a day old.",
    );
  });

  for (const [oldestDays, mark] of [
    [7, ":inbox_tray:"],
    [8, ":warning:"],
  ] as const) {
    it(`marks a Dependabot pull request ${oldestDays} days old ${mark}`, () => {
      const { payload } = message(
        run({ gitleaks: { result: "success", findings: 1 }, dependabot: { open: 1, oldestDays } }),
      );
      assert.equal(
        field(payload, "Dependabot queue"),
        `${mark} 1 open pull request, the oldest ${oldestDays} days old.`,
      );
    });
  }
});

describe("parseLocations", () => {
  it("gives each secret's detector, file, line and commit, never the secret", async () => {
    const locations = parseLocations(await readFile(TRUFFLEHOG_OUTPUT, "utf8"));
    assert.deepEqual(locations, [
      "AWS: src/tests/fixtures/config.ts, line 12, commit 0123456789ab",
      "Slack @here: docs/<!channel> `notes`_*draft*.md, line 3, commit 89abcdef0123",
    ]);
  });

  it("names what TruffleHog left out, since the secret still works", () => {
    const commit = "fedcba9876543210fedcba9876543210fedcba98";
    const inMessage = { DetectorName: "Github", SourceMetadata: { Data: { Git: { commit } } } };
    const lines = [inMessage, { Raw: "planted" }].map((result) => JSON.stringify(result));
    assert.deepEqual(parseLocations(lines.join("\n")), [
      "Github: unknown file, commit fedcba987654",
      "unknown detector: unknown file, commit unknown",
    ]);
  });

  it("names a line it cannot read without quoting it", () => {
    assert.throws(
      () => parseLocations('{}\nplanted-secret {"Raw"'),
      (error) =>
        error instanceof InputError && error.message === "LOCATIONS_FILE line 2 is not JSON.",
    );
    assert.throws(() => parseLocations('"planted-secret"'), {
      message: "LOCATIONS_FILE line 1 is not a JSON object.",
    });
  });
});

describe("buildVerifiedSecretsPayload", () => {
  it("alerts with where each secret is, as written", () => {
    const payload = buildVerifiedSecretsPayload({ ...CONTEXT, branch: "dev" }, [
      "Github: tests/conftest_x.ts, line 7, commit fedcba987654",
      "Stripe: a <b>.ts, line 2, commit 0123456789ab",
    ]);
    assert.equal(payload.blocks[0]?.type, "header");
    assert.deepEqual(blockTexts(payload).slice(0, 3), [
      ":rotating_light: Security alert: verified secrets in permitio/permit-node (dev)",
      "*TruffleHog verified 2 secrets that still work.* Revoke each one where it was issued: " +
        "removing it from the code does not, as it stays in the history.",
      "• `Github: tests/conftest_x.ts, line 7, commit fedcba987654`\n" +
        "• `Stripe: a &lt;b&gt;.ts, line 2, commit 0123456789ab`",
    ]);
  });
});

describe("main", () => {
  const WEEKLY_ENV = {
    ...RUNNER_ENV,
    GITHUB_EVENT_NAME: "schedule",
    SLACK_NOTICE: "weekly",
    PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: WEBHOOK,
    SCANNED_NODE_VERSIONS: NODE_VERSIONS.join(" "),
    AUDIT_DOWNLOAD: "success",
    AUDIT_RESULT: "success",
    GITLEAKS_RESULT: "success",
    GITLEAKS_FINDINGS: "0",
    TRUFFLEHOG_RESULT: "success",
    TRUFFLEHOG_VERIFIED: "0",
    TRUFFLEHOG_UNCHECKED: "0",
    TRUFFLEHOG_LOCATIONS_POST: "skipped",
    DEPENDABOT_OPEN: "1",
    DEPENDABOT_OLDEST_DAYS: "2",
  };
  const FOUND = auditFiles(rawReport([rawLane("locked-runtime", [HIGH])]));
  const ABSENT = join(TESTDATA, "absent");

  /** The weekly step's environment over the audit's `files`. */
  async function weeklyEnv(files: Readonly<Record<string, string>> = auditFiles()) {
    return { ...WEEKLY_ENV, AUDIT_DIR: await directory(files) };
  }

  it("posts the weekly alert to PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL", async () => {
    const { io, recorded } = recordingIo({
      ...(await weeklyEnv(FOUND)),
      PERMITIO_RND_SLACK_WEBHOOK_URL: "https://x",
    });
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls[0]?.url, WEBHOOK);
    const [payload] = posted(recorded);
    assert.ok(payload?.text.startsWith(":rotating_light: Security alert: weekly security scan"));
    assert.deepEqual(recorded.lines, ["Posted the weekly security alert to Slack."]);
  });

  it("posts the weekly notice for the captured reports", async () => {
    const { io, recorded } = recordingIo(await weeklyEnv(await capturedAuditFiles()));
    assert.equal(await main(io), 0);
    assert.deepEqual(recorded.lines, ["Posted the weekly security notice to Slack."]);
  });

  it("posts nothing when every part ran and found nothing", async () => {
    const { io, recorded } = recordingIo(await weeklyEnv());
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls.length, 0);
    assert.deepEqual(recorded.lines, ["The weekly scan found nothing, so nothing is posted."]);
  });

  for (const version of NODE_VERSIONS) {
    for (const kind of ["security-preinstall", "security-report"] as const) {
      it(`alerts when Node ${version} left no ${kind}`, async () => {
        const { [reportPath(version, kind)]: _left, ...files } = auditFiles();
        const { io, recorded } = recordingIo(await weeklyEnv(files));
        assert.equal(await main(io), 0);
        const [payload] = posted(recorded);
        assert.ok(payload?.text.includes("1 missing dependency audit report"), payload?.text);
      });
    }
  }

  // The workflow's failures as the notify job's environment gives them, each from a run
  // that would otherwise post nothing: the post still runs, and alerts.
  const failedEnv: [string, Record<string, string>, string][] = [
    [
      "the audit job failed and left no reports",
      { AUDIT_RESULT: "failure", AUDIT_DOWNLOAD: "failure", AUDIT_DIR: ABSENT },
      "a dependency audit that left no report",
    ],
    [
      "gitleaks was cancelled before it counted",
      { GITLEAKS_RESULT: "cancelled", GITLEAKS_FINDINGS: "" },
      "a gitleaks scan that did not complete",
    ],
    [
      "TruffleHog did not complete",
      { TRUFFLEHOG_RESULT: "failure", TRUFFLEHOG_VERIFIED: "", TRUFFLEHOG_UNCHECKED: "" },
      "a TruffleHog scan that did not complete",
    ],
    [
      "TruffleHog could not check some candidates",
      { TRUFFLEHOG_UNCHECKED: "3" },
      "a TruffleHog scan that could not check 3 secret candidates",
    ],
    [
      "the Dependabot count failed",
      { DEPENDABOT_OPEN: "", DEPENDABOT_OLDEST_DAYS: "" },
      "a Dependabot queue that was not counted",
    ],
  ];
  for (const [what, changes, phrase] of failedEnv) {
    it(`posts an alert when ${what}`, async () => {
      const { io, recorded } = recordingIo({ ...(await weeklyEnv()), ...changes });
      assert.equal(await main(io), 0);
      const [payload] = posted(recorded);
      assert.ok(payload?.text.includes(phrase), payload?.text);
      assert.equal(payload?.blocks[0]?.type, "header");
    });
  }

  it("posts an alert when a report is not JSON", async () => {
    const files = { ...auditFiles(), [reportPath("24.0.0", "security-report")]: "{truncated" };
    const { io, recorded } = recordingIo(await weeklyEnv(files));
    assert.equal(await main(io), 0);
    const [payload] = posted(recorded);
    assert.ok(payload?.text.includes("1 dependency audit report that could not be read"));
  });

  it("posts that the run failed when every job failed or was cancelled", async () => {
    const { io, recorded } = recordingIo({
      ...WEEKLY_ENV,
      AUDIT_DIR: ABSENT,
      AUDIT_RESULT: "cancelled",
      AUDIT_DOWNLOAD: "failure",
      GITLEAKS_RESULT: "cancelled",
      GITLEAKS_FINDINGS: "",
      TRUFFLEHOG_RESULT: "cancelled",
      TRUFFLEHOG_VERIFIED: "",
      TRUFFLEHOG_UNCHECKED: "",
      TRUFFLEHOG_LOCATIONS_POST: "",
      DEPENDABOT_OPEN: "",
      DEPENDABOT_OLDEST_DAYS: "",
    });
    assert.equal(await main(io), 0);
    const [payload] = posted(recorded);
    assert.ok(
      payload?.text.startsWith(
        ":rotating_light: Security alert: the weekly security scan of permitio/permit-node " +
          "(main) failed: ",
      ),
      payload?.text,
    );
  });

  it("fails without a webhook on a run of the upstream repository", async () => {
    const env = { ...(await weeklyEnv(FOUND)), PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: "" };
    const { io, recorded } = recordingIo(env);
    assert.equal(await main(io), 1);
    assert.equal(recorded.calls.length, 0);
    assert.match(
      recorded.lines[0] ?? "",
      /^::error title=Slack not configured::PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL is not set/,
    );
  });

  it("skips the post with a notice without a webhook on a fork", async () => {
    const { io, recorded } = recordingIo({
      ...(await weeklyEnv(FOUND)),
      GITHUB_REPOSITORY: "someone/permit-node",
      PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: "",
    });
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls.length, 0);
    assert.match(
      recorded.lines[0] ?? "",
      /^::notice title=Slack not configured::PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL is not set/,
    );
  });

  it("fails when Slack refuses the post", async () => {
    const { io } = recordingIo(await weeklyEnv(FOUND), [
      new Response("invalid_token", { status: 403 }),
    ]);
    assert.equal(await main(io), 1);
  });

  it("fails when Slack cannot be reached", async () => {
    const { io, recorded } = recordingIo(await weeklyEnv(FOUND), [new TypeError("fetch failed")]);
    assert.equal(await main(io), 1);
    assert.equal(recorded.calls.length, 3);
    assert.match(recorded.lines[0] ?? "", /^::error title=Slack post failed::/);
  });

  for (const [name, value] of [
    ["SLACK_NOTICE", "daily"],
    ["AUDIT_RESULT", "neutral"],
    ["AUDIT_DOWNLOAD", ""],
    ["GITLEAKS_FINDINGS", "three"],
    ["TRUFFLEHOG_UNCHECKED", "some"],
    ["TRUFFLEHOG_LOCATIONS_POST", "maybe"],
    ["AUDIT_DIR", ""],
    ["SCANNED_NODE_VERSIONS", ""],
    ["SCANNED_NODE_VERSIONS", "22.13.0 ../x"],
  ] as const) {
    it(`exits 2 on ${name}=${JSON.stringify(value)}`, async () => {
      const { io, recorded } = recordingIo({ ...(await weeklyEnv(FOUND)), [name]: value });
      assert.equal(await main(io), 2);
      assert.equal(recorded.calls.length, 0);
    });
  }

  const SECRETS_ENV = {
    ...RUNNER_ENV,
    GITHUB_EVENT_NAME: "schedule",
    SLACK_NOTICE: "verified-secrets",
    LOCATIONS_FILE: TRUFFLEHOG_OUTPUT,
    PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: WEBHOOK,
  };

  it("posts where the verified secrets are, never the secret", async () => {
    const { io, recorded } = recordingIo(SECRETS_ENV);
    assert.equal(await main(io), 0);
    assert.ok(posted(recorded)[0]?.text.includes("TruffleHog verified 2 secrets that still work"));
    const sent = String(recorded.calls[0]?.init.body) + recorded.lines.join("\n");
    assert.doesNotMatch(sent, /MARKER/);
    assert.match(await readFile(TRUFFLEHOG_OUTPUT, "utf8"), /RAW-MARKER-ONE/);
  });

  it("fails to post where the verified secrets are without a webhook upstream", async () => {
    const { io, recorded } = recordingIo({
      ...SECRETS_ENV,
      PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL: "",
    });
    assert.equal(await main(io), 1);
    assert.equal(recorded.calls.length, 0);
    assert.ok(recorded.lines[0]?.includes(`Run ${SHOW_LOCATIONS} in a clone`));
  });

  it("exits 2 when the scan's output is missing or names no secret", async () => {
    const dir = await directory({ empty: "\n" });
    for (const path of [join(dir, "absent"), join(dir, "empty")]) {
      const { io, recorded } = recordingIo({ ...SECRETS_ENV, LOCATIONS_FILE: path });
      assert.equal(await main(io), 2);
      assert.equal(recorded.calls.length, 0);
    }
  });
});
