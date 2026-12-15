// Posts the outcome of publishing the API reference to the R&D channel: the notify job of
// .github/workflows/reference-pages.yaml runs
// `node .github/scripts/reference-pages-slack.ts` once every other job has ended, whatever
// their results, and posts through slack.ts.
// - When every job passed, the message links the site and names the commit it documents.
// - Otherwise the alert says the site was not updated, and marks each job that failed, was
//   cancelled or did not run with :x:. A dispatch the guard job refused is one of these.
// Every message ends with the branch, the commit and a link to the run.
//
// Input, through the environment:
// - PERMITIO_RND_SLACK_WEBHOOK_URL: the R&D channel's incoming webhook,
//   https://hooks.slack.com/services/... When it is not set, slack.ts's runStep fails the
//   step on the upstream repository, and skips the post with a notice on a fork.
// - GUARD_RESULT, BUILD_RESULT and DEPLOY_RESULT: the result of each job before this one.
// - GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REF_NAME and
//   GITHUB_EVENT_NAME come from the runner.
//
// Exit codes are runStep's (slack.ts): 0 posted, or no webhook on a fork (a notice); 1
// Slack did not take the message, PERMITIO_RND_SLACK_WEBHOOK_URL is not a Slack webhook, or it
// is not set on the upstream repository; 2 an input is missing or invalid. On 1 or 2 the notify
// job's last step posts that the run failed, without this script.

import {
  contextBlock,
  ended,
  type Env,
  escapeMrkdwn,
  header,
  type Io,
  type JobResult,
  jobResult,
  type Message,
  processIo,
  type RunContext,
  runContext,
  runStep,
  section,
  type SlackPayload,
} from "./slack.ts";

export const SECRET_NAME = "PERMITIO_RND_SLACK_WEBHOOK_URL";
const SITE = "https://permitio.github.io/permit-node/";

/** The jobs before notify in reference-pages.yaml, in order, as the run's page names them. */
export const REFERENCE_JOBS = [
  { variable: "GUARD_RESULT", name: "Validate approved reference source" },
  { variable: "BUILD_RESULT", name: "Build the approved reference artifact" },
  { variable: "DEPLOY_RESULT", name: "Deploy the approved reference" },
] as const;

export interface JobOutcome {
  readonly name: string;
  readonly result: JobResult;
}

export function buildPublishedPayload(context: RunContext): SlackPayload {
  const repo = escapeMrkdwn(context.repo);
  return {
    text: `:white_check_mark: API reference published for ${repo}.`,
    blocks: [
      section(
        `:white_check_mark: *API reference published: ${repo}*. <${SITE}|The site> now ` +
          "documents the commit below.",
      ),
      contextBlock(context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

/** The alert for a run that did not publish, with each job's result. */
export function buildFailurePayload(
  context: RunContext,
  jobs: readonly JobOutcome[],
): SlackPayload {
  const stopped = jobs.filter((job) => job.result === "failure" || job.result === "cancelled");
  const why =
    stopped.length === 0
      ? "No job ran"
      : stopped.map((job) => `${job.name} ${ended(job.result)}`).join("; ");
  const lines = jobs.map((job) =>
    job.result === "success"
      ? `:white_check_mark: ${job.name}`
      : `:x: ${job.name} ${ended(job.result)}`,
  );
  return {
    text: `:x: API reference not published for ${escapeMrkdwn(context.repo)}: ${why}.`,
    blocks: [
      header(`:x: API reference not published: ${context.repo}`),
      section(
        `*<${SITE}|The site> may still document an older commit*: ${why}. The run's log says why.`,
      ),
      section(`*Jobs*\n${lines.join("\n")}`),
      contextBlock(context),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

export function readJobs(env: Env): JobOutcome[] {
  return REFERENCE_JOBS.map((job) => ({ name: job.name, result: jobResult(env, job.variable) }));
}

/** That the reference was published when every job passed; the alert otherwise. */
export function buildMessage(env: Env): Message {
  const context = runContext(env);
  const jobs = readJobs(env);
  const published = jobs.every((job) => job.result === "success");
  return {
    payload: published ? buildPublishedPayload(context) : buildFailurePayload(context, jobs),
    what: published ? "that the reference was published" : "that the reference was not published",
    secretName: SECRET_NAME,
    notConfigured:
      `${SECRET_NAME} is not set on this repository, so the reference's outcome was not ` +
      "posted. Add the secret to post it.",
  };
}

/** Builds the message and posts it. Returns the exit code. */
export async function main(io: Io): Promise<number> {
  return runStep(io, async () => buildMessage(io.env));
}

if (import.meta.main) {
  process.exitCode = await main(processIo());
}
