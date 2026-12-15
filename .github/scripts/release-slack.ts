// Posts a release's outcome to the R&D channel: the notify job of
// .github/workflows/node_sdk_publish.yaml runs `node .github/scripts/release-slack.ts`
// once every other job has ended, whatever their results, and posts through slack.ts.
// - When every job passed, npm has the release, and the announcement gives the version,
//   the release's name and link, the npm link, and which npm tag it got: `latest`, the tag
//   of an older major (`latest-2`), or a pre-release's `alpha`, `beta` or `rc`.
// - Otherwise the release failed, and the alert names the version, links the release and
//   the run, and marks each job that failed, was cancelled or did not run with :x:. The
//   publish job checks what npm serves after it publishes, so when that job is the one
//   that stopped, the alert says npm may have the version already.
//
// Input, through the environment:
// - SLACK_WEBHOOK_URL: the R&D channel's incoming webhook,
//   https://hooks.slack.com/services/... When it is not set, slack.ts's runStep fails the
//   step on the upstream repository, and skips the post with a notice on a fork.
// - CANDIDATE_RESULT and PUBLISH_RESULT: the result of each job before this one.
// - RELEASE_TAG, RELEASE_NAME (empty when the release has none) and RELEASE_URL, from the
//   release event.
// - RELEASE_VERSION: the version the candidate job validated; empty when that job failed,
//   and then the tag names the release.
// - DIST_TAG: the npm tag the publish job chose; empty when it did not get that far.
// - GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REF_NAME and
//   GITHUB_EVENT_NAME come from the runner.
//
// Exit codes: 0 posted, or no webhook on a fork (a notice); 1 Slack did not take the
// message, SLACK_WEBHOOK_URL is not a Slack webhook, or it is not set on the upstream
// repository; 2 an input is missing or invalid. On 1 or 2 the workflow's next step posts
// that the release workflow failed, without this script. No job needs the notify job, so
// none of these can stop the release.

import {
  codeSpan,
  contextBlock,
  ended,
  type Env,
  escapeMrkdwn,
  header,
  InputError,
  type Io,
  type JobResult,
  jobResult,
  matching,
  type Message,
  processIo,
  required,
  type RunContext,
  runContext,
  runStep,
  section,
  type SlackPayload,
} from "./slack.ts";

export const SECRET_NAME = "SLACK_WEBHOOK_URL";
const NPM_PACKAGE = "https://www.npmjs.com/package/permitio";

// A version as scripts/npm-dist-tag.mjs publishes it: X.Y.Z, then optionally a pre-release
// that starts with alpha, beta or rc, with no build metadata.
const NUMBER = "(?:0|[1-9][0-9]*)";
const VERSION = new RegExp(
  String.raw`^${NUMBER}\.${NUMBER}\.${NUMBER}(?:-(?:alpha|beta|rc)(?:\.[0-9A-Za-z-]+)*)?$`,
);
const DIST_TAG = /^(?:latest|latest-[0-9]+|alpha|beta|rc)$/;

/** What the release event gives, whether or not the run passed. */
export interface Release {
  readonly context: RunContext;
  readonly tag: string;
  /** The version the candidate job validated, or the tag when that job failed. */
  readonly version: string;
  readonly name: string;
  readonly url: string;
}

/** The jobs before notify in node_sdk_publish.yaml, in order, as the run's page names them. */
export const RELEASE_JOBS = [
  { variable: "CANDIDATE_RESULT", name: "Release candidate" },
  { variable: "PUBLISH_RESULT", name: "Publish to npm" },
] as const;

export interface JobOutcome {
  readonly name: string;
  readonly result: JobResult;
}

/** Which release it is, from the npm tag the publish job gave it. */
function kind(distTag: string): string {
  if (distTag === "latest") {
    return "the latest release";
  }
  if (distTag.startsWith("latest-")) {
    const major = distTag.slice("latest-".length);
    return `a ${major}.x release older than the latest, with the npm tag ${codeSpan(distTag)}`;
  }
  return `a pre-release, with the npm tag ${codeSpan(distTag)}`;
}

function releaseField(release: Release): string {
  const name = escapeMrkdwn(release.name === "" ? release.tag : release.name, 150);
  return `*Release*\n<${release.url}|${name}>`;
}

/** The announcement for a release npm has. */
export function buildReleasePayload(release: Release, distTag: string): SlackPayload {
  const version = escapeMrkdwn(release.version);
  const npm = `${NPM_PACKAGE}/v/${release.version}`;
  const what = kind(distTag);
  return {
    text: `:rocket: permitio ${version} is on npm: ${what}.`,
    blocks: [
      section(`:rocket: *permitio ${version} is on npm*: ${what}.`),
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: releaseField(release) },
          { type: "mrkdwn", text: `*npm*\n<${npm}|permitio ${version}>` },
        ],
      },
      contextBlock(release.context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

/**
 * The alert for a release that did not reach npm, or did not finish: a header naming the
 * version, the jobs that failed or were cancelled, and each job's result, :x: for every one
 * that did not pass.
 */
export function buildFailurePayload(
  release: Release,
  jobs: readonly JobOutcome[],
): SlackPayload {
  const version = escapeMrkdwn(release.version);
  const stopped = jobs.filter((job) => job.result === "failure" || job.result === "cancelled");
  const why =
    stopped.length === 0
      ? "No job ran"
      : stopped.map((job) => `${job.name} ${ended(job.result)}`).join("; ");
  const published = stopped.some((job) => job.name === "Publish to npm");
  const outcome = published
    ? `*The release of permitio ${version} did not finish*: ${why}. npm may have the version ` +
      `already, so <${NPM_PACKAGE}?activeTab=versions|check its versions> before another try.`
    : `*permitio ${version} was not released*: ${why}.`;
  const lines = jobs.map((job) =>
    job.result === "success"
      ? `:white_check_mark: ${job.name}`
      : `:x: ${job.name} ${ended(job.result)}`,
  );
  return {
    text: `:x: Release failed: permitio ${version}. ${why}.`,
    blocks: [
      header(`:x: Release failed: permitio ${release.version}`),
      section(`${outcome} The run's log says why.`),
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: releaseField(release) },
          { type: "mrkdwn", text: `*Jobs*\n${lines.join("\n")}` },
        ],
      },
      contextBlock(release.context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

/** The release event's tag, name and link, and the version when the candidate job gave one. */
export function readRelease(env: Env): Release {
  const context = runContext(env);
  const url = required(env, "RELEASE_URL");
  if (!url.startsWith(`${context.repoUrl}/releases/`)) {
    throw new InputError(`RELEASE_URL is not a release of ${context.repo}.`);
  }
  const tag = required(env, "RELEASE_TAG");
  const version = env["RELEASE_VERSION"] ?? "";
  return {
    context,
    tag,
    version:
      version === "" ? tag.replace(/^v(?=\d)/, "") : matching(env, "RELEASE_VERSION", VERSION),
    name: env["RELEASE_NAME"] ?? "",
    url,
  };
}

export function readJobs(env: Env): JobOutcome[] {
  return RELEASE_JOBS.map((job) => ({ name: job.name, result: jobResult(env, job.variable) }));
}

/** The announcement when every job passed; the alert that the release failed otherwise. */
export function buildMessage(env: Env): Message {
  const jobs = readJobs(env);
  const release = readRelease(env);
  const common = {
    secretName: SECRET_NAME,
    notConfigured:
      `${SECRET_NAME} is not set on this repository, so the release's outcome was not ` +
      "posted. Add the secret to post it.",
  };
  if (jobs.every((job) => job.result === "success")) {
    // Both jobs passed, so each gave its output: the npm link needs the version.
    required(env, "RELEASE_VERSION");
    return {
      ...common,
      payload: buildReleasePayload(release, matching(env, "DIST_TAG", DIST_TAG)),
      what: "the release announcement",
    };
  }
  return {
    ...common,
    payload: buildFailurePayload(release, jobs),
    what: "that the release failed",
  };
}

/** Builds the announcement or the alert and posts it. Returns the exit code. */
export async function main(io: Io): Promise<number> {
  return runStep(io, async () => buildMessage(io.env));
}

if (import.meta.main) {
  process.exitCode = await main(processIo());
}
