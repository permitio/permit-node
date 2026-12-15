// Posts the result of the Scratch Environment Sweep workflow
// (.github/workflows/scratch-env-sweep.yaml) to the R&D channel, through slack.ts: its
// notify job runs `node .github/scripts/scratch-env-sweep-slack.ts` after the sweep job,
// on a scheduled run that found a leftover or did not pass, and on every manual run.
// scripts/scratch-env-sweep.mjs writes how many leftover environments it found, deleted
// and could not delete as step outputs; this script words them.
//
// - Found, none deleted: the run only listed them. A notice, :information_source:.
// - Deleted: the run deleted every one it found. Plain, :wastebasket:.
// - Could not all be deleted: the sweep exited 1, so a leftover may still exist. An
//   alert, with the counts.
// - Did not complete: the sweep job failed or was cancelled before the sweep wrote its
//   counts, or the sweep could not run (it exited 2). An alert, saying which.
// - None found: plain, :white_check_mark:, on a manual run, so the Slack path can be tried
//   on demand. A scheduled run that found none posts nothing.
//
// Input, through the environment:
// - PERMITIO_RND_SLACK_WEBHOOK_URL: the R&D channel's incoming webhook. When it is not set,
//   runStep in slack.ts fails the step on the upstream repository, and logs a notice on a fork.
// - SWEEP_RESULT: the sweep job's result.
// - SWEEP_EXIT: the sweep's exit code; empty when the job stopped before it ended.
// - FOUND, DELETED and FAILED: the counts the sweep writes; empty when it wrote none.
// - MODE: `delete` or `dry-run`, which the sweep writes first; empty when the job stopped
//   before that.
// - MAX_AGE_HOURS: the workflow's, the age past which a CI environment is a leftover.
// - GITHUB_EVENT_NAME, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA
//   and GITHUB_REF_NAME come from the runner.
//
// Exit codes are runStep's (slack.ts).

import {
  type Block,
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
  optionalCount,
  plural,
  processIo,
  type RunContext,
  runContext,
  runStep,
  section,
  type SlackPayload,
} from "./slack.ts";

export const SECRET_NAME = "PERMITIO_RND_SLACK_WEBHOOK_URL";
export const GUIDE_ANCHOR = "leftover-scratch-environments";
const GUIDE_TITLE = "Leftover scratch environments";

export interface SweepCounts {
  readonly found: number;
  readonly deleted: number;
  readonly failed: number;
}

export interface SweepRun {
  readonly context: RunContext;
  /** Whether a schedule started the run, rather than a person. */
  readonly scheduled: boolean;
  readonly job: JobResult;
  /** The sweep's exit code; null when the job stopped before it ended. */
  readonly exit: number | null;
  /** The counts the sweep wrote; null when it wrote none. */
  readonly counts: SweepCounts | null;
  /** Whether the sweep deleted the leftovers or only listed them; null when not known. */
  readonly deleting: boolean | null;
  /** The age past which a CI environment is a leftover, as the workflow sets it. */
  readonly maxAgeHours: number;
}

export type Outcome = "found" | "deleted" | "none" | "could-not-delete" | "did-not-complete";
export type Level = "alert" | "notice" | "plain";

/** What the sweep did, from its job's result and outputs. */
export function outcome(run: SweepRun): Outcome {
  const { job, exit, counts, deleting } = run;
  if (exit === 1 && counts !== null && counts.failed > 0) {
    return "could-not-delete";
  }
  if (job !== "success" || exit !== 0 || counts === null || deleting === null) {
    return "did-not-complete";
  }
  if (counts.found === 0) {
    return "none";
  }
  return deleting ? "deleted" : "found";
}

/** Why a sweep that did not complete has no result. */
function noResult(run: SweepRun): string {
  if (run.exit === 2) {
    return (
      "`PERMITIO_SDK_CI_PROJECT_API_KEY` is not set or not a project's key, or the CI " +
      "project's environments could not be listed"
    );
  }
  if (run.exit === null) {
    return `the sweep job ${ended(run.job)} before the sweep wrote its result`;
  }
  return `the sweep exited ${run.exit} without writing its counts`;
}

function leftovers(count: number): string {
  return plural(count, "leftover scratch environment", "leftover scratch environments");
}

function message(
  level: Level,
  text: string,
  blocks: readonly Block[],
): { readonly level: Level; readonly payload: SlackPayload } {
  return { level, payload: { text, blocks, unfurl_links: false, unfurl_media: false } };
}

/**
 * The message for a sweep: an alert when a leftover may still exist or the sweep did not
 * complete, a notice when it only listed the leftovers, plain when it deleted them or, on
 * a manual run, found none; null for a scheduled run that found none.
 */
export function buildSweepMessage(
  run: SweepRun,
): { readonly level: Level; readonly payload: SlackPayload } | null {
  const { context, counts } = run;
  const repo = escapeMrkdwn(context.repo);
  const guidePath = `blob/main/.github/CONTRIBUTING.md#${GUIDE_ANCHOR}`;
  const guide = `<${context.repoUrl}/${guidePath}|${GUIDE_TITLE}>`;
  const whatToDo = section(`What to do: ${guide}.`);
  const result = outcome(run);
  if (result === "did-not-complete" || counts === null) {
    const title = "Scratch environment sweep did not complete";
    const why = noResult(run);
    return message("alert", `:rotating_light: ${title} in ${repo}: ${why}.`, [
      header(`:rotating_light: ${title}: ${context.repo}`),
      section(
        `:x: *The sweep did not run to the end*: ${why}. There is no result, which is not a ` +
          "clean one. Read the log and run the workflow again.",
      ),
      whatToDo,
      contextBlock(context),
    ]);
  }
  const { found, deleted, failed } = counts;
  switch (result) {
    case "could-not-delete": {
      const title = "Leftover scratch environments could not all be deleted";
      const counted = `${found} found, ${deleted} deleted, ${failed} still there`;
      return message("alert", `:rotating_light: ${title} in ${repo}: ${counted}.`, [
        header(`:rotating_light: ${title}: ${context.repo}`),
        section(
          `:x: *${counted}.* The job summary says what the API answered for each one still ` +
            "there.",
        ),
        whatToDo,
        contextBlock(context),
      ]);
    }
    case "found": {
      const line = `${leftovers(found)} found in ${repo}, none deleted`;
      return message("notice", `:information_source: ${line}.`, [
        section(
          `:information_source: *${line}*. This run only lists them, in its job summary. A ` +
            "manual run with `delete` ticked deletes them, and so does every scheduled run " +
            "once the repository variable `SCRATCH_ENV_SWEEP` is `delete`.",
        ),
        whatToDo,
        contextBlock(context),
      ]);
    }
    case "deleted": {
      const line = `${leftovers(deleted)} deleted in ${repo}`;
      return message("plain", `:wastebasket: ${line}.`, [
        section(
          `:wastebasket: *${line}*. CI runs left them in the CI project. The job summary ` +
            "lists them; the cleanup job of each run says why it left them.",
        ),
        whatToDo,
        contextBlock(context),
      ]);
    }
    case "none": {
      if (run.scheduled) {
        return null;
      }
      const line = `No leftover scratch environments in ${repo}`;
      const age = plural(run.maxAgeHours, "hour", "hours");
      return message("plain", `:white_check_mark: ${line}.`, [
        section(
          `:white_check_mark: *${line}*. The CI project holds no environment older than ` +
            `${age} that this repository's CI made.`,
        ),
        section(`How the sweep works: ${guide}.`),
        contextBlock(context),
      ]);
    }
  }
}

/** The counts, when the sweep wrote all three; null when it wrote none. */
function readCounts(env: Env): SweepCounts | null {
  const found = optionalCount(env, "FOUND");
  const deleted = optionalCount(env, "DELETED");
  const failed = optionalCount(env, "FAILED");
  if (found === null && deleted === null && failed === null) {
    return null;
  }
  if (found === null || deleted === null || failed === null) {
    throw new InputError("FOUND, DELETED and FAILED are not all set.");
  }
  return { found, deleted, failed };
}

function readDeleting(env: Env): boolean | null {
  const mode = env["MODE"] ?? "";
  if (mode === "") {
    return null;
  }
  if (mode !== "delete" && mode !== "dry-run") {
    throw new InputError(`MODE is "${mode}", not delete or dry-run.`);
  }
  return mode === "delete";
}

export function readSweepRun(env: Env): SweepRun {
  return {
    context: runContext(env),
    scheduled: env["GITHUB_EVENT_NAME"] === "schedule",
    job: jobResult(env, "SWEEP_RESULT"),
    exit: optionalCount(env, "SWEEP_EXIT"),
    counts: readCounts(env),
    deleting: readDeleting(env),
    maxAgeHours: Number(matching(env, "MAX_AGE_HOURS", /^\d+(?:\.\d+)?$/)),
  };
}

const WHAT: Readonly<Record<Level, string>> = {
  alert: "the sweep alert",
  notice: "the sweep notice",
  plain: "the sweep result",
};

function build(env: Env): Message | { readonly nothing: string } {
  const built = buildSweepMessage(readSweepRun(env));
  if (built === null) {
    return { nothing: "The scheduled sweep found no leftover, so nothing is posted." };
  }
  return {
    payload: built.payload,
    what: WHAT[built.level],
    secretName: SECRET_NAME,
    notConfigured:
      `${SECRET_NAME} is not set on this repository, so the scratch environment sweep's ` +
      "result was not posted. Add the secret to post it.",
  };
}

/** Builds the sweep message and posts it. Returns the exit code. */
export async function main(io: Io): Promise<number> {
  return runStep(io, async () => build(io.env));
}

if (import.meta.main) {
  process.exitCode = await main(processIo());
}
