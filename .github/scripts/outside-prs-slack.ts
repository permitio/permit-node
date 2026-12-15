// Posts a pull request that someone outside the team opened to the #github-support channel:
// the notify job of .github/workflows/outside-prs.yml runs
// `node .github/scripts/outside-prs-slack.ts` when a pull request is opened, and posts
// through slack.ts. Nothing is posted when the author is on the team (isOutsideTeam). The
// message is one line that links the author and the pull request, then a link to the run.
//
// The author chose the title, and the login too, so both are untrusted: the title is only
// shown through escapeMrkdwn, and the login must have the form GitHub gives one. This script
// never prints the title, because the runner would run a workflow command in it. The public
// log still shows the title: the runner prints each step's environment.
//
// Input, through the environment:
// - PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: the #github-support channel's incoming webhook,
//   https://hooks.slack.com/services/... When it is not set, slack.ts's runStep skips the
//   post with a notice, as on every pull request's run, so the contributor's pull request
//   does not show a failure.
// - PR_NUMBER, PR_TITLE, PR_AUTHOR (a login) and PR_AUTHOR_ASSOCIATION, from the event.
// - PR_AUTHOR_PERMISSION: the author's access to the repository, admin, write, read or none
//   (pr-author-permission.sh); empty when it could not be read.
// - GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA, GITHUB_REF_NAME and
//   GITHUB_EVENT_NAME come from the runner.
//
// Exit codes are runStep's (slack.ts): 0 posted, nothing to post, or no webhook (a notice);
// 1 Slack did not take the message, or PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL is not a
// Slack webhook; 2 an input is missing or invalid. On 1 or 2 the notify job's last step posts
// that the run failed, without this script.

import {
  annotation,
  type Env,
  escapeMrkdwn,
  InputError,
  type Io,
  matching,
  type Message,
  processIo,
  type RunContext,
  runContext,
  runStep,
  section,
  type SlackPayload,
} from "./slack.ts";

export const SECRET_NAME = "PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL";

// GitHub's limit for a title, so a title is never cut.
const TITLE_MAX_CHARS = 256;

/** The access levels the API gives: it gives maintain as write, and triage as read. */
const PERMISSIONS = ["admin", "write", "read", "none"] as const;
export type Permission = (typeof PERMISSIONS)[number];

const TEAM_PERMISSIONS: readonly Permission[] = ["admin", "write"];
const TEAM_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

export interface PullRequest {
  readonly number: string;
  readonly title: string;
  /** The author's login. */
  readonly author: string;
  /** GitHub's author_association: MEMBER, CONTRIBUTOR, NONE and so on. */
  readonly association: string;
  /** The author's access to the repository; null when it could not be read. */
  readonly permission: Permission | null;
}

/**
 * Whether the author is outside the team. The team has write, maintain or admin access to
 * the repository. author_association decides only when the access could not be read, because
 * it is less exact: a member whose membership is private is a CONTRIBUTOR there, and someone
 * who was only given read access is a COLLABORATOR.
 */
export function isOutsideTeam(pullRequest: PullRequest): boolean {
  return pullRequest.permission === null
    ? !TEAM_ASSOCIATIONS.includes(pullRequest.association)
    : !TEAM_PERMISSIONS.includes(pullRequest.permission);
}

export function buildPayload(context: RunContext, pullRequest: PullRequest): SlackPayload {
  const { number } = pullRequest;
  const repo = escapeMrkdwn(context.repo);
  const author = escapeMrkdwn(pullRequest.author);
  const title = `#${number} ${escapeMrkdwn(pullRequest.title, TITLE_MAX_CHARS)}`.trim();
  return {
    text: `New pull request from ${author} in ${repo}: ${title}`,
    blocks: [
      section(
        `New pull request from <https://github.com/${pullRequest.author}|${author}> in ` +
          `*${repo}*: <${context.repoUrl}/pull/${number}|${title}>`,
      ),
      // Not contextBlock: this run's branch and commit are the default branch's, not the
      // pull request's.
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `<${context.runUrl}|View the run>` }],
      },
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

function readPermission(env: Env): Permission | null {
  const value = env["PR_AUTHOR_PERMISSION"] ?? "";
  if (value === "") {
    return null;
  }
  const permission = PERMISSIONS.find((known) => known === value);
  if (permission === undefined) {
    throw new InputError(`PR_AUTHOR_PERMISSION is not one of ${PERMISSIONS.join(", ")}.`);
  }
  return permission;
}

export function readPullRequest(env: Env): PullRequest {
  return {
    number: matching(env, "PR_NUMBER", /^[1-9]\d*$/),
    title: env["PR_TITLE"] ?? "",
    author: matching(env, "PR_AUTHOR", /^[\w-]+$/),
    association: matching(env, "PR_AUTHOR_ASSOCIATION", /^[A-Z_]+$/),
    permission: readPermission(env),
  };
}

/** The message for an author outside the team; for the team's, why nothing is posted. */
export function buildMessage(io: Io): Message | { readonly nothing: string } {
  const context = runContext(io.env);
  const pullRequest = readPullRequest(io.env);
  const { number, author, association, permission } = pullRequest;
  if (permission === null) {
    io.log(
      annotation(
        "warning",
        "Author's access not read",
        `The access of ${author} to ${context.repo} could not be read, so author_association, ` +
          `${association}, decides whether #${number} comes from outside the team.`,
      ),
    );
  }
  if (!isOutsideTeam(pullRequest)) {
    return { nothing: `Nothing to post: ${author}, who opened #${number}, is on the team.` };
  }
  return {
    payload: buildPayload(context, pullRequest),
    what: `pull request #${number}`,
    secretName: SECRET_NAME,
    notConfigured:
      `${SECRET_NAME} is not set for this repository, so #${number} was not posted. ` +
      "Add the secret to post it.",
  };
}

/** Builds the message, when there is one, and posts it. Returns the exit code. */
export async function main(io: Io): Promise<number> {
  return runStep(io, async () => buildMessage(io));
}

if (import.meta.main) {
  process.exitCode = await main(processIo());
}
