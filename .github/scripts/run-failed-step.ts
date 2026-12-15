// Runs a workflow's "Post that the run failed" step, the last step of each Slack notify job,
// the way GitHub runs it: its bash, read from the workflow with yq, under
// `bash --noprofile --norc -eo pipefail`, with its env's `${{ }}` expressions filled in
// from the Io's environment and a stand-in `curl` that keeps the payload instead of
// sending it. The payload then goes through the Io's fetch, so the tests and
// slack-previews.ts see it as they see a Slack script's post.
//
// That step is bash so that it needs nothing from the checkout; this is how its message is
// checked against validatePayload and shown in the previews. It needs bash, jq and yq
// (mikefarah v4) on PATH, as GitHub's ubuntu-24.04 runners have them.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Io } from "./slack.ts";

const run = promisify(execFile);

const WORKFLOWS = join(import.meta.dirname, "..", "workflows");
const RUN_FAILED_STEP = "Post that the run failed";

/**
 * Each expression the step's env uses, and the variable that holds its value: the one the
 * job's Slack script reads for the same value, or the runner's.
 */
const EXPRESSIONS: Readonly<Record<string, string>> = {
  "github.repository": "GITHUB_REPOSITORY",
  "github.ref_name": "GITHUB_REF_NAME",
  "github.event.release.tag_name": "RELEASE_TAG",
  "github.event.pull_request.number": "PR_NUMBER",
  "needs.publish_node_sdk.result": "PUBLISH_RESULT",
  "needs.deploy.result": "DEPLOY_RESULT",
  "needs.sweep.result": "SWEEP_RESULT",
  "secrets.PERMITIO_RND_SLACK_WEBHOOK_URL": "PERMITIO_RND_SLACK_WEBHOOK_URL",
  "secrets.PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL":
    "PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL",
  "secrets.PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL": "PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL",
};

// What the step reads from the runner, beside its own env.
const RUNNER_VARIABLES = [
  "GITHUB_SERVER_URL",
  "GITHUB_REPOSITORY",
  "GITHUB_RUN_ID",
  "GITHUB_EVENT_NAME",
] as const;

// Keeps the file --data-binary names, and the URL, the last argument, in CAPTURE_DIR.
const FAKE_CURL = `#!/usr/bin/env bash
set -euo pipefail
previous=""
for arg in "$@"; do
  if [[ \${previous} == --data-binary ]]; then
    cp "\${arg#@}" "\${CAPTURE_DIR}/payload.json"
  fi
  previous=\${arg}
done
printf '%s' "\${previous}" >"\${CAPTURE_DIR}/url"
`;

interface Step {
  readonly run: string;
  readonly env: Readonly<Record<string, string>>;
}

async function readStep(workflowFile: string): Promise<Step> {
  const path = join(WORKFLOWS, workflowFile);
  const query = `.jobs.notify.steps[] | select(.name == "${RUN_FAILED_STEP}")`;
  const { stdout } = await run("yq", ["-o=json", query, path]);
  if (stdout.trim() === "") {
    throw new Error(`${workflowFile} has no notify step named "${RUN_FAILED_STEP}".`);
  }
  return JSON.parse(stdout) as Step;
}

/**
 * `value` with each `${{ expression }}` in it as GitHub fills it in, from the variable
 * {@link EXPRESSIONS} lists for it in `env`. Throws on an expression it does not list.
 */
export function fillExpressions(value: string, env: Io["env"], workflowFile: string): string {
  return value.replaceAll(/\$\{\{\s*([\w.-]+)\s*\}\}/g, (_match, expression: string) => {
    const variable = EXPRESSIONS[expression];
    if (variable === undefined) {
      throw new Error(
        `${workflowFile}: "${RUN_FAILED_STEP}" uses \${{ ${expression} }}, which ` +
          "run-failed-step.ts does not fill in; add it to EXPRESSIONS.",
      );
    }
    return env[variable] ?? "";
  });
}

interface BashRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What a bash run that exited non-zero left; rethrows when bash did not run at all. */
function failedRun(error: unknown): BashRun {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    const stdout = "stdout" in error ? error.stdout : "";
    const stderr = "stderr" in error ? error.stderr : "";
    if (typeof code === "number" && typeof stdout === "string" && typeof stderr === "string") {
      return { code, stdout, stderr };
    }
  }
  throw error;
}

/** The file's text, or null when there is no such file. */
async function readIfThere(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * A main(io) that runs `workflowFile`'s "Post that the run failed" step. It logs each line
 * the step prints, posts what the step's curl was given through `io.fetch`, and returns
 * the step's exit code. The stand-in curl takes every post, so a Slack that refuses one
 * is an error here rather than a step that fails.
 */
export function runFailedStep(workflowFile: string): (io: Io) => Promise<number> {
  return async (io) => {
    const step = await readStep(workflowFile);
    const dir = await mkdtemp(join(tmpdir(), "run-failed-step-"));
    try {
      const bin = join(dir, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
      const script = join(dir, "step.sh");
      await writeFile(script, step.run);
      const env: Record<string, string> = {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        RUNNER_TEMP: dir,
        CAPTURE_DIR: dir,
      };
      for (const name of RUNNER_VARIABLES) {
        env[name] = io.env[name] ?? "";
      }
      for (const [name, value] of Object.entries(step.env)) {
        env[name] = fillExpressions(value, io.env, workflowFile);
      }
      let result: BashRun;
      try {
        const bash = ["--noprofile", "--norc", "-eo", "pipefail", script];
        result = { code: 0, ...(await run("bash", bash, { env, cwd: dir })) };
      } catch (error) {
        result = failedRun(error);
      }
      for (const line of `${result.stdout}${result.stderr}`.split("\n")) {
        if (line !== "") {
          io.log(line);
        }
      }
      const body = await readIfThere(join(dir, "payload.json"));
      if (body !== null) {
        const url = new URL(await readFile(join(dir, "url"), "utf8"));
        const answer = await io.fetch(url, { method: "POST", body });
        if (!answer.ok) {
          throw new Error(
            `Slack answered ${answer.status}, but the stand-in curl of ${workflowFile}'s ` +
              `"${RUN_FAILED_STEP}" takes every post, so the step cannot show it.`,
          );
        }
      }
      return result.code;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
