// Shows how every Slack message looks: `node .github/scripts/slack-previews.ts` runs each
// Slack script over each of its cases, the way a workflow step runs it, and writes what
// it posts to testdata/slack-previews/<message>--<case>.json as
// {message, case, channel, when, payload}. `payload` is null when the script posts
// nothing. It deletes the files of cases that no longer exist, and prints a Slack Block
// Kit Builder link for each message, to see it rendered.
//
// slack-format.test.ts checks that each file is what this script writes today, so a
// change to a message shows as a diff of these files. A new Slack script needs one entry
// in MESSAGES: its main(), the channel it posts to, and its cases. A `fallback` case
// shows what a notify job's last step, in bash, posts in place of its script's message;
// run-failed-step.ts runs that step from the workflow.

import { mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { main as outsidePrsMain } from "./outside-prs-slack.ts";
import { main as referencePagesMain } from "./reference-pages-slack.ts";
import { main as releaseMain } from "./release-slack.ts";
import { runFailedStep } from "./run-failed-step.ts";
import { main as scratchEnvSweepMain } from "./scratch-env-sweep-slack.ts";
import { main as securityMain } from "./security-slack.ts";
import {
  auditFiles,
  capturedAuditFiles,
  invalidLane,
  NODE_VERSIONS,
  rawFinding,
  rawLane,
  type RawReport,
  rawReport,
  reportPath,
} from "./security-testing.ts";
import { type Io, type SlackPayload, validatePayload } from "./slack.ts";
import { posted, recordingIo, RUNNER_ENV, WEBHOOK } from "./slack-testing.ts";

const TESTDATA = join(import.meta.dirname, "testdata");
export const PREVIEWS_DIR = join(TESTDATA, "slack-previews");
const BLOCK_KIT_BUILDER = "https://app.slack.com/block-kit-builder#";

/** The channels the webhooks post to: R&D, security and #github-support. */
export type Channel = "rnd" | "security" | "github-support";

type CaseEnv = Readonly<Record<string, string | undefined>>;

export interface PreviewCase {
  readonly case: string;
  /** One plain sentence: when the script posts this. */
  readonly when: string;
  /** The step's environment on top of the message's; undefined leaves a variable unset. */
  readonly env?: CaseEnv;
  /** Files the script reads: the variable that names each one, and what it holds. */
  readonly files?: Readonly<Record<string, string>>;
  /** What the directory AUDIT_DIR names holds: each file's path in it, and its text. */
  readonly audit?: Readonly<Record<string, string>>;
  /** What Slack answers the post; it takes it when this is not set. */
  readonly slackAnswer?: SlackAnswer;
  /** What posts it, when that is not the message's script. */
  readonly main?: (io: Io) => Promise<number>;
}

export interface SlackAnswer {
  readonly status: number;
  readonly body: string;
}

export interface PreviewMessage {
  readonly message: string;
  readonly channel: Channel;
  /** The secret that holds the channel's webhook. */
  readonly secretName: string;
  readonly main: (io: Io) => Promise<number>;
  /** The environment every case starts from, on top of the runner's. */
  readonly env: CaseEnv;
  readonly cases: readonly PreviewCase[];
}

export interface Preview {
  readonly message: string;
  readonly case: string;
  readonly channel: Channel;
  readonly when: string;
  /** What the script posts; null when it posts nothing. */
  readonly payload: SlackPayload | null;
  /** For a case where Slack refuses the post: Slack's answer, and what the step logs. */
  readonly slackAnswer?: SlackAnswer;
  readonly log?: readonly string[];
}

// ---------------------------------------------------------------------------
// Inputs

// Text a message must show as written: it must not ping, link, format or break a line.
const SPECIAL =
  "<!channel> @here & *bold* _it_ ~s~ `code` |pipe| <https://evil.example|click> " +
  "‮rtl​\nnext line \u{1F680}";
const LONG_BRANCH = `feature/${"a-very-long-branch-name-".repeat(9)}${SPECIAL}`;

const NOT_ALL_SWEPT = {
  SWEEP_RESULT: "failure",
  SWEEP_EXIT: "1",
  FOUND: "3",
  DELETED: "2",
  FAILED: "1",
  MODE: "delete",
};
const NO_SWEEP_COUNTS = { SWEEP_EXIT: "", FOUND: "", DELETED: "", FAILED: "" };

const ABSENT = join(TESTDATA, "slack-previews-absent");

const CLEAN_AUDIT = auditFiles();
const CAPTURED_AUDIT = await capturedAuditFiles();

/** A HIGH advisory with a fix, a CRITICAL one without, and a MEDIUM one. */
const ALERT_AUDIT = auditFiles(
  rawReport([
    rawLane("locked-runtime", [
      rawFinding({ severity: "high", raiseFloor: "axios@1.23.0" }),
      rawFinding({ id: "CVE-2026-70001", package: "debug", versions: ["4.0.0"] }),
    ]),
    rawLane("newest-runtime", [
      rawFinding({
        id: "CVE-2026-70002",
        package: "form-data",
        versions: ["4.0.6"],
        severity: "critical",
        fixedVersions: "",
        fixable: false,
      }),
    ]),
  ]),
);

const SEVERITY_CYCLE = ["critical", "high", "high", "moderate", "low", "unknown"] as const;

/** 65 advisories in 65 packages, and 15 trees whose scan did not complete. */
function worstCaseReport(): RawReport {
  const name = (index: number) =>
    index % 10 === 0 ? `pkg-${index}-${SPECIAL}` : `@scope/a-long-package-name-${index}`;
  return rawReport([
    rawLane(
      `tree-${SPECIAL}`,
      Array.from({ length: 65 }, (_, index) =>
        rawFinding({
          id: index % 7 === 0 ? `CVE-${SPECIAL}` : `GHSA-long-long-${index}`,
          package: name(index),
          versions: [`${index}.0.0`, `${index}.0.1-rc.1`, `${index}.1.0`, `${index}.2.0`],
          severity: SEVERITY_CYCLE[index % SEVERITY_CYCLE.length] ?? "low",
          fixedVersions: index % 4 === 0 ? "" : `>=${index}.9.0`,
          fixable: index % 4 !== 0,
          consumerRisk: [`${name(index)}@1.0.0 allows ${SPECIAL}@^1.0.0`, "a", "b", "c", "d"],
          raiseFloor: `${name(index)}@2.0.0`,
        }),
      ),
    ),
    ...Array.from({ length: 15 }, (_, index) =>
      invalidLane(`tree-${index}`, [`trivy: ${SPECIAL} ${"x".repeat(250)}`, "y".repeat(250)]),
    ),
  ]);
}

const COMMIT = "fedcba9876543210fedcba9876543210fedcba98";

/** The line TruffleHog writes for one verified secret, the secret included. */
function verifiedSecret(detector: string, file: string, line: number, commit: string): string {
  return `${JSON.stringify({
    SourceMetadata: { Data: { Git: { commit, file, line } } },
    DetectorName: detector,
    Verified: true,
    Raw: "planted-secret",
    Redacted: "planted-redacted",
  })}\n`;
}

// ---------------------------------------------------------------------------
// The messages and their cases

const RELEASE_URL = "https://github.com/permitio/permit-node/releases/tag/";

export const MESSAGES: readonly PreviewMessage[] = [
  {
    message: "security-weekly",
    channel: "security",
    secretName: "PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL",
    main: securityMain,
    env: {
      GITHUB_EVENT_NAME: "schedule",
      SLACK_NOTICE: "weekly",
      SCANNED_NODE_VERSIONS: NODE_VERSIONS.join(" "),
      AUDIT_RESULT: "success",
      AUDIT_DOWNLOAD: "success",
      GITLEAKS_RESULT: "success",
      GITLEAKS_FINDINGS: "0",
      TRUFFLEHOG_RESULT: "success",
      TRUFFLEHOG_VERIFIED: "0",
      TRUFFLEHOG_UNCHECKED: "0",
      TRUFFLEHOG_LOCATIONS_POST: "skipped",
      DEPENDABOT_OPEN: "1",
      DEPENDABOT_OLDEST_DAYS: "2",
    },
    cases: [
      {
        case: "alert",
        when:
          "The weekly scan finds a HIGH or CRITICAL advisory, here one with a fix and one " +
          "without.",
        env: { DEPENDABOT_OPEN: "3", DEPENDABOT_OLDEST_DAYS: "9" },
        audit: ALERT_AUDIT,
      },
      {
        case: "post-refused",
        when:
          "Slack refuses the weekly alert, here because the webhook was removed, so the step " +
          "fails and the run shows red.",
        audit: ALERT_AUDIT,
        slackAnswer: { status: 404, body: "no_service" },
      },
      {
        case: "notice",
        when:
          "The weekly scan finds only advisories below HIGH, here those of a real run, or " +
          "gitleaks findings to review.",
        env: { GITLEAKS_FINDINGS: "2" },
        audit: CAPTURED_AUDIT,
      },
      {
        case: "notice-gitleaks-only",
        when: "The weekly scan's only finding is a gitleaks finding to review.",
        env: { GITLEAKS_FINDINGS: "1", DEPENDABOT_OPEN: "0", DEPENDABOT_OLDEST_DAYS: undefined },
        audit: CLEAN_AUDIT,
      },
      {
        case: "nothing-found",
        when: "Every scan of the weekly run ran and found nothing, so nothing is posted.",
        audit: CLEAN_AUDIT,
      },
      {
        case: "dependabot-not-counted",
        when:
          "Every scan found nothing, but the Dependabot queue could not be counted, so the " +
          "run is an alert with that part in red.",
        env: { DEPENDABOT_OPEN: "", DEPENDABOT_OLDEST_DAYS: "" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "audit-job-failed",
        when: "The dependency audit job failed, and its reports show nothing that explains it.",
        env: { AUDIT_RESULT: "failure" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "audit-report-missing",
        when: "The dependency audit job failed and left no reports to download.",
        env: { AUDIT_DIR: ABSENT, AUDIT_RESULT: "failure", AUDIT_DOWNLOAD: "failure" },
      },
      {
        case: "audit-download-failed",
        when: "The dependency audit job passed, but its reports could not be downloaded.",
        env: { AUDIT_DIR: ABSENT, AUDIT_DOWNLOAD: "failure" },
      },
      {
        case: "audit-one-node-version-missing",
        when: "The dependency audit stopped on one Node version before it wrote its reports.",
        env: { AUDIT_RESULT: "failure" },
        audit: Object.fromEntries(
          Object.entries(CLEAN_AUDIT).filter(([path]) => path.includes(NODE_VERSIONS[0])),
        ),
      },
      {
        case: "audit-report-unreadable",
        when: "One of the dependency audit's reports is not valid JSON.",
        audit: { ...CLEAN_AUDIT, [reportPath("24.0.0", "security-report")]: "{not json" },
      },
      {
        case: "audit-scan-incomplete",
        when: "The audit of one dependency tree did not complete, so the job failed.",
        env: { AUDIT_RESULT: "failure" },
        audit: auditFiles(
          rawReport([
            rawLane("locked-runtime"),
            invalidLane("newest-runtime", ["trivy: the process ended without output."]),
          ]),
        ),
      },
      {
        case: "trufflehog-failed",
        when: "TruffleHog did not finish its scan of the history.",
        env: { TRUFFLEHOG_RESULT: "failure", TRUFFLEHOG_VERIFIED: "", TRUFFLEHOG_UNCHECKED: "" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "trufflehog-unchecked",
        when:
          "TruffleHog verified no secret, but could not check some candidates, as when their " +
          "provider is down.",
        env: { TRUFFLEHOG_UNCHECKED: "2" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "trufflehog-cancelled",
        when: "The TruffleHog job was cancelled before it counted, the run cancelled included.",
        env: {
          TRUFFLEHOG_RESULT: "cancelled",
          TRUFFLEHOG_VERIFIED: "",
          TRUFFLEHOG_UNCHECKED: "",
          TRUFFLEHOG_LOCATIONS_POST: "",
        },
        audit: CLEAN_AUDIT,
      },
      {
        case: "verified-secrets",
        when: "TruffleHog verified secrets that still work, and posted where they are first.",
        env: {
          TRUFFLEHOG_RESULT: "failure",
          TRUFFLEHOG_VERIFIED: "2",
          TRUFFLEHOG_LOCATIONS_POST: "success",
        },
        audit: CLEAN_AUDIT,
      },
      {
        case: "verified-secrets-locations-not-posted",
        when: "TruffleHog verified a secret, but the post of where it is failed.",
        env: {
          TRUFFLEHOG_RESULT: "failure",
          TRUFFLEHOG_VERIFIED: "1",
          TRUFFLEHOG_LOCATIONS_POST: "failure",
        },
        audit: CLEAN_AUDIT,
      },
      {
        case: "gitleaks-failed",
        when: "gitleaks did not finish its scan of the history.",
        env: { GITLEAKS_RESULT: "failure", GITLEAKS_FINDINGS: "" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "gitleaks-upload-failed",
        when: "gitleaks scanned the history, but its upload to code scanning failed.",
        env: { GITLEAKS_RESULT: "failure", GITLEAKS_FINDINGS: "3" },
        audit: CLEAN_AUDIT,
      },
      {
        case: "every-scan-failed",
        when:
          "No scan of the weekly run produced a result, so the alert says the run failed and " +
          "links it.",
        env: {
          AUDIT_DIR: ABSENT,
          AUDIT_RESULT: "failure",
          AUDIT_DOWNLOAD: "failure",
          GITLEAKS_RESULT: "failure",
          GITLEAKS_FINDINGS: "",
          TRUFFLEHOG_RESULT: "failure",
          TRUFFLEHOG_VERIFIED: "",
          TRUFFLEHOG_UNCHECKED: "",
          DEPENDABOT_OPEN: "",
          DEPENDABOT_OLDEST_DAYS: "",
        },
      },
      {
        case: "run-cancelled",
        when:
          "The run was cancelled before any scan finished, so the alert says the run failed " +
          "and links it.",
        env: {
          AUDIT_DIR: ABSENT,
          AUDIT_RESULT: "cancelled",
          AUDIT_DOWNLOAD: "failure",
          GITLEAKS_RESULT: "cancelled",
          GITLEAKS_FINDINGS: "",
          TRUFFLEHOG_RESULT: "cancelled",
          TRUFFLEHOG_VERIFIED: "",
          TRUFFLEHOG_UNCHECKED: "",
          TRUFFLEHOG_LOCATIONS_POST: "",
        },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: 65 advisories and long lists of everything, " +
          "long names, special characters and a long branch name.",
        env: {
          GITHUB_REF_NAME: LONG_BRANCH,
          AUDIT_RESULT: "failure",
          GITLEAKS_RESULT: "failure",
          GITLEAKS_FINDINGS: "120",
          TRUFFLEHOG_RESULT: "failure",
          TRUFFLEHOG_VERIFIED: "3",
          TRUFFLEHOG_UNCHECKED: "14",
          TRUFFLEHOG_LOCATIONS_POST: "failure",
          DEPENDABOT_OPEN: "40",
          DEPENDABOT_OLDEST_DAYS: "120",
        },
        audit: auditFiles(worstCaseReport()),
      },
      {
        case: "fallback",
        when:
          "The post above did not succeed, here because Node.js could not be set up, so the " +
          "job's last step posts this with bash, jq and curl.",
        main: runFailedStep("security.yaml"),
      },
    ],
  },
  {
    message: "security-verified-secrets",
    channel: "security",
    secretName: "PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL",
    main: securityMain,
    env: { GITHUB_EVENT_NAME: "schedule", SLACK_NOTICE: "verified-secrets" },
    cases: [
      {
        case: "found",
        when: "TruffleHog verified secrets; this post, before the weekly one, says where each is.",
        files: {
          LOCATIONS_FILE:
            verifiedSecret("Github", "src/tests/fixtures/x.ts", 7, COMMIT) +
            verifiedSecret("Stripe", "docs/example.md", 2, RUNNER_ENV.GITHUB_SHA),
        },
      },
      {
        case: "post-refused",
        when:
          "Slack refuses the post of where the secrets are, here because the webhook's token " +
          "is not valid, so the step fails and the run shows red.",
        files: { LOCATIONS_FILE: verifiedSecret("Github", "src/tests/fixtures/x.ts", 7, COMMIT) },
        slackAnswer: { status: 403, body: "invalid_token" },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: 60 secrets in long paths with special " +
          "characters.",
        env: { GITHUB_REF_NAME: LONG_BRANCH },
        files: {
          LOCATIONS_FILE: Array.from({ length: 60 }, (_, index) =>
            verifiedSecret(`Detector${index}`, `${"dir/".repeat(40)}${SPECIAL}.ts`, index, COMMIT),
          ).join(""),
        },
      },
    ],
  },
  {
    message: "release",
    channel: "rnd",
    secretName: "PERMITIO_RND_SLACK_WEBHOOK_URL",
    main: releaseMain,
    env: {
      GITHUB_EVENT_NAME: "release",
      GITHUB_REF_NAME: "3.1.0",
      CANDIDATE_RESULT: "success",
      PUBLISH_RESULT: "success",
      RELEASE_TAG: "3.1.0",
      RELEASE_NAME: "permitio 3.1.0",
      RELEASE_URL: `${RELEASE_URL}3.1.0`,
      RELEASE_VERSION: "3.1.0",
      DIST_TAG: "latest",
    },
    cases: [
      {
        case: "latest",
        when: "npm has a release that is newer than every other, with the npm tag latest.",
      },
      {
        case: "post-refused",
        when:
          "Slack refuses the release announcement, so the notify job fails; the release is " +
          "already on npm.",
        slackAnswer: { status: 400, body: "invalid_payload" },
      },
      {
        case: "pre-release",
        when: "npm has a pre-release, with the npm tag its version names.",
        env: {
          GITHUB_REF_NAME: "3.2.0-rc.1",
          RELEASE_TAG: "3.2.0-rc.1",
          RELEASE_NAME: "permitio 3.2.0-rc.1",
          RELEASE_URL: `${RELEASE_URL}3.2.0-rc.1`,
          RELEASE_VERSION: "3.2.0-rc.1",
          DIST_TAG: "rc",
        },
      },
      {
        case: "tag-taken",
        when:
          "A rerun finished the checks of a release that npm already had, after a newer release " +
          "had taken its npm tag.",
        env: { DIST_TAG: "none" },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: a large version number, a long name with " +
          "special characters, and a long branch name.",
        env: {
          GITHUB_REF_NAME: LONG_BRANCH,
          RELEASE_TAG: "40.100.2000-alpha.12345",
          RELEASE_NAME: `${SPECIAL} ${"a long release name ".repeat(20)}`,
          RELEASE_URL: `${RELEASE_URL}40.100.2000-alpha.12345`,
          RELEASE_VERSION: "40.100.2000-alpha.12345",
          DIST_TAG: "alpha",
        },
      },
      {
        case: "candidate-failed",
        when: "A test, build or scan of the release candidate failed, so nothing was published.",
        env: {
          CANDIDATE_RESULT: "failure",
          PUBLISH_RESULT: "skipped",
          RELEASE_VERSION: "",
          DIST_TAG: "",
        },
      },
      {
        case: "publish-failed",
        when: "The publish job failed, before npm took the release or while checking it after.",
        env: { PUBLISH_RESULT: "failure" },
      },
      {
        case: "run-cancelled",
        when: "The release run was cancelled while the candidate was tested.",
        env: {
          CANDIDATE_RESULT: "cancelled",
          PUBLISH_RESULT: "skipped",
          RELEASE_VERSION: "",
          DIST_TAG: "",
        },
      },
      {
        case: "failed-worst-case",
        when:
          "A test of the limits, not a real run: a release that failed, with a tag that is " +
          "not a version and a long name with special characters.",
        env: {
          RELEASE_TAG: `latest-${SPECIAL}`,
          RELEASE_NAME: `${SPECIAL} ${"a long release name ".repeat(20)}`,
          RELEASE_URL: `${RELEASE_URL}latest`,
          CANDIDATE_RESULT: "failure",
          PUBLISH_RESULT: "skipped",
          RELEASE_VERSION: "",
          DIST_TAG: "",
        },
      },
      {
        case: "fallback",
        when:
          "The announcement did not succeed, here because the checkout failed after npm took " +
          "the release, so the job's last step posts this with bash, jq and curl.",
        main: runFailedStep("node_sdk_publish.yaml"),
      },
    ],
  },
  {
    message: "reference-pages",
    channel: "rnd",
    secretName: "PERMITIO_RND_SLACK_WEBHOOK_URL",
    main: referencePagesMain,
    env: {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GUARD_RESULT: "success",
      BUILD_RESULT: "success",
      DEPLOY_RESULT: "success",
    },
    cases: [
      { case: "published", when: "The API reference was built and deployed to its site." },
      {
        case: "post-refused",
        when: "Slack refuses the message, so the notify job fails; the site is already updated.",
        slackAnswer: { status: 404, body: "no_service" },
      },
      {
        case: "guard-failed",
        when: "The check of the commit to publish failed, so nothing was built or deployed.",
        env: { GUARD_RESULT: "failure", BUILD_RESULT: "skipped", DEPLOY_RESULT: "skipped" },
      },
      {
        case: "deploy-failed",
        when: "The reference was built, but the deployment to its site failed.",
        env: { DEPLOY_RESULT: "failure" },
      },
      {
        case: "run-cancelled",
        when: "The run was cancelled while the reference was built.",
        env: { BUILD_RESULT: "cancelled", DEPLOY_RESULT: "skipped" },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: every job failed, on a long branch name with " +
          "special characters.",
        env: {
          GITHUB_REF_NAME: LONG_BRANCH,
          GUARD_RESULT: "failure",
          BUILD_RESULT: "failure",
          DEPLOY_RESULT: "failure",
        },
      },
      {
        case: "fallback",
        when:
          "The post above did not succeed, here because the checkout failed, so the job's last " +
          "step posts this with bash, jq and curl.",
        main: runFailedStep("reference-pages.yaml"),
      },
    ],
  },
  {
    message: "scratch-env-sweep",
    channel: "rnd",
    secretName: "PERMITIO_RND_SLACK_WEBHOOK_URL",
    main: scratchEnvSweepMain,
    env: {
      GITHUB_EVENT_NAME: "schedule",
      MAX_AGE_HOURS: "6",
      SWEEP_RESULT: "success",
      SWEEP_EXIT: "0",
      FOUND: "0",
      DELETED: "0",
      FAILED: "0",
      MODE: "dry-run",
    },
    cases: [
      {
        case: "found-not-deleted",
        when:
          "The sweep finds leftover scratch environments and only lists them, because " +
          "deleting is off.",
        env: { FOUND: "3" },
      },
      {
        case: "deleted",
        when: "The sweep finds leftover scratch environments and deletes every one.",
        env: { FOUND: "4", DELETED: "4", MODE: "delete" },
      },
      {
        case: "could-not-delete",
        when:
          "The sweep deletes the leftovers it finds, but one still exists after its delete, " +
          "so the sweep job fails.",
        env: NOT_ALL_SWEPT,
      },
      {
        case: "sweep-did-not-run",
        when:
          "The sweep cannot run, here because the CI project's environments could not be " +
          "listed, so the sweep job fails with no counts.",
        env: { SWEEP_RESULT: "failure", ...NO_SWEEP_COUNTS, SWEEP_EXIT: "2", MODE: "delete" },
      },
      {
        case: "job-stopped",
        when:
          "The sweep job fails before the sweep writes its counts, for example when the " +
          "checkout fails.",
        env: { SWEEP_RESULT: "failure", ...NO_SWEEP_COUNTS, MODE: "" },
      },
      {
        case: "job-cancelled",
        when: "The sweep job is cancelled while the sweep deletes, before it writes its counts.",
        env: { SWEEP_RESULT: "cancelled", ...NO_SWEEP_COUNTS, MODE: "delete" },
      },
      {
        case: "nothing-found",
        when: "A scheduled sweep finds no leftover, so nothing is posted.",
      },
      {
        case: "nothing-found-manual",
        when: "A sweep started by hand finds no leftover.",
        env: { GITHUB_EVENT_NAME: "workflow_dispatch" },
      },
      {
        case: "post-refused",
        when:
          "Slack refuses the sweep alert, here because the webhook was removed, so the notify " +
          "job fails and the run shows red.",
        env: NOT_ALL_SWEPT,
        slackAnswer: { status: 404, body: "no_service" },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: large counts and a long branch name with " +
          "special characters.",
        env: {
          ...NOT_ALL_SWEPT,
          GITHUB_REF_NAME: LONG_BRANCH,
          FOUND: "123456",
          DELETED: "123000",
          FAILED: "456",
        },
      },
      {
        case: "fallback",
        when:
          "The sweep alert did not succeed, here because the checkout failed, so the job's " +
          "last step posts this with bash, jq and curl.",
        env: NOT_ALL_SWEPT,
        main: runFailedStep("scratch-env-sweep.yaml"),
      },
    ],
  },
  {
    message: "outside-prs",
    channel: "github-support",
    secretName: "PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL",
    main: outsidePrsMain,
    env: {
      GITHUB_EVENT_NAME: "pull_request_target",
      PR_NUMBER: "139",
      PR_TITLE: "fix: keep the tenant in a bulk check",
      PR_AUTHOR: "octocat",
      PR_AUTHOR_ASSOCIATION: "FIRST_TIME_CONTRIBUTOR",
      PR_AUTHOR_PERMISSION: "read",
    },
    cases: [
      { case: "posted", when: "Someone outside the team opens a pull request." },
      {
        case: "from-the-team",
        when: "Someone with write, maintain or admin access opens it, so nothing is posted.",
        env: { PR_AUTHOR_ASSOCIATION: "MEMBER", PR_AUTHOR_PERMISSION: "write" },
      },
      {
        case: "access-not-read",
        when:
          "GitHub does not give the author's access, and author_association does not put the " +
          "author on the team.",
        env: { PR_AUTHOR_PERMISSION: "" },
      },
      {
        case: "access-not-read-member",
        when:
          "GitHub does not give the author's access, and author_association says the author is " +
          "a member, so nothing is posted.",
        env: { PR_AUTHOR_ASSOCIATION: "MEMBER", PR_AUTHOR_PERMISSION: "" },
      },
      {
        case: "post-refused",
        when:
          "Slack refuses the message, here because the webhook was removed, so the notify job " +
          "fails.",
        slackAnswer: { status: 404, body: "no_service" },
      },
      {
        case: "worst-case",
        when:
          "A test of the limits, not a real run: the longest title GitHub takes, with special " +
          "characters, from the longest login.",
        env: {
          PR_NUMBER: "1234567",
          PR_TITLE: `${SPECIAL} ${"&".repeat(256)}`.slice(0, 256),
          PR_AUTHOR: "a-login-of-39-characters-".padEnd(39, "x"),
        },
      },
      {
        case: "fallback",
        when:
          "The post above did not succeed, here because the checkout failed, so the job's last " +
          "step posts this with bash, jq and curl. The author can be on the team.",
        main: runFailedStep("outside-prs.yml"),
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Running the cases

function defined(env: CaseEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[name] = value;
    }
  }
  return result;
}

/** Writes the case's files under `dir` and gives the variables that name them. */
async function writeInputs(dir: string, entry: PreviewCase): Promise<Record<string, string>> {
  const variables: Record<string, string> = {};
  for (const [name, content] of Object.entries(entry.files ?? {})) {
    const path = join(dir, name);
    await writeFile(path, content);
    variables[name] = path;
  }
  if (entry.audit !== undefined) {
    const audit = join(dir, "audit");
    for (const [name, content] of Object.entries(entry.audit)) {
      const path = join(audit, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
    variables["AUDIT_DIR"] = audit;
  }
  return variables;
}

/**
 * What the message's script posts for the case: run as a step, with its webhook set. The
 * step must pass, or fail when the case has Slack refuse the post.
 */
async function runCase(message: PreviewMessage, entry: PreviewCase): Promise<Preview> {
  const dir = await mkdtemp(join(tmpdir(), "slack-previews-"));
  try {
    const env = defined({
      ...RUNNER_ENV,
      [message.secretName]: WEBHOOK,
      ...message.env,
      ...entry.env,
      ...(await writeInputs(dir, entry)),
    });
    const answer = entry.slackAnswer;
    const { io, recorded } = recordingIo(
      env,
      answer === undefined ? undefined : [new Response(answer.body, { status: answer.status })],
    );
    const status = await (entry.main ?? message.main)(io);
    const expected = answer === undefined || (answer.status >= 200 && answer.status < 300) ? 0 : 1;
    // A post Slack answers with a 5xx is tried again, with the same payload.
    const payloads = new Set(posted(recorded).map((payload) => JSON.stringify(payload)));
    if (status !== expected || payloads.size > 1) {
      throw new Error(
        `${message.message}--${entry.case}: exit ${status}, not ${expected}, and ` +
          `${payloads.size} different posts. ${recorded.lines.join(" | ")}`,
      );
    }
    const [payload] = posted(recorded);
    return {
      message: message.message,
      case: entry.case,
      channel: message.channel,
      when: entry.when,
      payload: payload === undefined ? null : validatePayload(payload),
      ...(answer === undefined ? {} : { slackAnswer: answer, log: recorded.lines }),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Every case of every message, in the order MESSAGES lists them. */
export async function buildPreviews(): Promise<Preview[]> {
  const previews: Preview[] = [];
  for (const message of MESSAGES) {
    for (const entry of message.cases) {
      previews.push(await runCase(message, entry));
    }
  }
  return previews;
}

export function previewFile(preview: Preview): string {
  return `${preview.message}--${preview.case}.json`;
}

export function previewJson(preview: Preview): string {
  return `${JSON.stringify(preview, null, 2)}\n`;
}

/** The Block Kit Builder page that renders the payload's blocks. */
export function blockKitBuilderUrl(payload: SlackPayload): string {
  return `${BLOCK_KIT_BUILDER}${encodeURIComponent(JSON.stringify({ blocks: payload.blocks }))}`;
}

async function writePreviews(): Promise<void> {
  const previews = await buildPreviews();
  const files = new Set(previews.map(previewFile));
  for (const file of await readdir(PREVIEWS_DIR)) {
    if (file.endsWith(".json") && !files.has(file)) {
      await unlink(join(PREVIEWS_DIR, file));
      console.log(`Deleted ${file}: no case writes it.`);
    }
  }
  for (const preview of previews) {
    await writeFile(join(PREVIEWS_DIR, previewFile(preview)), previewJson(preview));
    const shown =
      preview.payload === null ? "nothing is posted" : blockKitBuilderUrl(preview.payload);
    console.log(`${previewFile(preview)}: ${shown}`);
  }
}

if (import.meta.main) {
  await writePreviews();
}
