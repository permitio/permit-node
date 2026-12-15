// Tests for reference-pages-slack.ts:
// `node --test .github/scripts/reference-pages-slack.test.ts`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { main, REFERENCE_JOBS } from "./reference-pages-slack.ts";
import type { Block, SlackPayload } from "./slack.ts";
import { posted, recordingIo, RUNNER_ENV, WEBHOOK } from "./slack-testing.ts";

const ENV = {
  ...RUNNER_ENV,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  PERMITIO_RND_SLACK_WEBHOOK_URL: WEBHOOK,
  GUARD_RESULT: "success",
  BUILD_RESULT: "success",
  DEPLOY_RESULT: "success",
};
const SITE = "https://permitio.github.io/permit-node/";
const CONTEXT_LINE =
  "Branch `main` · Commit " +
  `<https://github.com/permitio/permit-node/commit/${RUNNER_ENV.GITHUB_SHA}|0123456> · ` +
  "<https://github.com/permitio/permit-node/actions/runs/42|View the run>";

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

async function postedFor(env: Readonly<Record<string, string>>): Promise<SlackPayload> {
  const { io, recorded } = recordingIo(env);
  assert.equal(await main(io), 0);
  const [payload] = posted(recorded);
  assert.ok(payload !== undefined);
  assert.equal(recorded.calls[0]?.url, WEBHOOK);
  return payload;
}

describe("main", () => {
  it("posts that the reference was published, with the site and the commit", async () => {
    const payload = await postedFor(ENV);
    assert.equal(
      payload.text,
      ":white_check_mark: API reference published for permitio/permit-node.",
    );
    assert.deepEqual(blockTexts(payload), [
      `:white_check_mark: *API reference published: permitio/permit-node*. <${SITE}|The site> ` +
        "now documents the commit below.",
      CONTEXT_LINE,
    ]);
  });

  it("alerts when a job failed, with each job's result in words", async () => {
    const payload = await postedFor({ ...ENV, BUILD_RESULT: "failure", DEPLOY_RESULT: "skipped" });
    assert.equal(
      payload.text,
      ":x: API reference not published for permitio/permit-node: Build the approved reference " +
        "artifact failed.",
    );
    assert.deepEqual(blockTexts(payload), [
      ":x: API reference not published: permitio/permit-node",
      `*<${SITE}|The site> may still document an older commit*: Build the approved reference ` +
        "artifact failed. The run's log says why.",
      "*Jobs*\n" +
        ":white_check_mark: Validate approved reference source\n" +
        ":x: Build the approved reference artifact failed\n" +
        ":x: Deploy the approved reference did not run",
      CONTEXT_LINE,
    ]);
  });

  for (const job of REFERENCE_JOBS) {
    for (const [result, words] of [
      ["failure", "failed"],
      ["cancelled", "was cancelled"],
      ["skipped", "did not run"],
    ] as const) {
      it(`never says it was published when ${job.name} ended ${result}`, async () => {
        const payload = await postedFor({ ...ENV, [job.variable]: result });
        assert.equal(payload.blocks[0]?.type, "header");
        assert.ok(blockTexts(payload)[2]?.split("\n").includes(`:x: ${job.name} ${words}`));
        assert.ok(payload.text.startsWith(":x: API reference not published"), payload.text);
      });
    }
  }

  it("fails without a webhook on a run of the upstream repository", async () => {
    const { io, recorded } = recordingIo({ ...ENV, PERMITIO_RND_SLACK_WEBHOOK_URL: "" });
    assert.equal(await main(io), 1);
    assert.equal(recorded.calls.length, 0);
    assert.match(recorded.lines[0] ?? "", /^::error title=Slack not configured::/);
  });

  it("skips the post with a notice without a webhook on a fork", async () => {
    const { io, recorded } = recordingIo({
      ...ENV,
      GITHUB_REPOSITORY: "someone/permit-node",
      PERMITIO_RND_SLACK_WEBHOOK_URL: "",
    });
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls.length, 0);
    assert.match(recorded.lines[0] ?? "", /^::notice title=Slack not configured::/);
  });

  it("fails when Slack refuses the post", async () => {
    const { io } = recordingIo(ENV, [new Response("no_service", { status: 404 })]);
    assert.equal(await main(io), 1);
  });

  it("exits 2 on a result it does not know, posting nothing", async () => {
    const { io, recorded } = recordingIo({ ...ENV, GUARD_RESULT: "neutral" });
    assert.equal(await main(io), 2);
    assert.equal(recorded.calls.length, 0);
  });
});
