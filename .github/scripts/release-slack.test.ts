// Tests for release-slack.ts: `node --test .github/scripts/release-slack.test.ts`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildFailurePayload,
  buildReleasePayload,
  main,
  readRelease,
  RELEASE_JOBS,
} from "./release-slack.ts";
import { type Block, InputError, type JobResult, type SlackPayload } from "./slack.ts";
import { posted, recordingIo, RUNNER_ENV, WEBHOOK } from "./slack-testing.ts";

const RELEASE_URL = "https://github.com/permitio/permit-node/releases/tag/3.1.0";

const ENV = {
  ...RUNNER_ENV,
  CANDIDATE_RESULT: "success",
  PUBLISH_RESULT: "success",
  GITHUB_REF_NAME: "3.1.0",
  GITHUB_EVENT_NAME: "release",
  PERMITIO_RND_SLACK_WEBHOOK_URL: WEBHOOK,
  RELEASE_TAG: "3.1.0",
  RELEASE_NAME: "permitio 3.1.0",
  RELEASE_URL,
  RELEASE_VERSION: "3.1.0",
  DIST_TAG: "latest",
};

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

const CONTEXT_LINE =
  "Branch `3.1.0` · Commit " +
  `<https://github.com/permitio/permit-node/commit/${RUNNER_ENV.GITHUB_SHA}|0123456> · ` +
  "<https://github.com/permitio/permit-node/actions/runs/42|View the run>";

describe("buildReleasePayload", () => {
  it("gives the version, the release, npm, and that it is the latest", () => {
    const payload = buildReleasePayload(readRelease(ENV), "latest");
    assert.equal(payload.text, ":rocket: permitio 3.1.0 is on npm: the latest release.");
    assert.deepEqual(blockTexts(payload), [
      ":rocket: *permitio 3.1.0 is on npm*: the latest release.",
      `*Release*\n<${RELEASE_URL}|permitio 3.1.0>`,
      "*npm*\n<https://www.npmjs.com/package/permitio/v/3.1.0|permitio 3.1.0>",
      CONTEXT_LINE,
    ]);
    assert.equal(payload.unfurl_links, false);
  });

  for (const [version, distTag, kind] of [
    ["3.0.0", "none", "a newer release has taken its npm tag"],
    ["3.2.0-rc.1", "rc", "a pre-release, with the npm tag `rc`"],
    ["4.0.0-alpha.2", "alpha", "a pre-release, with the npm tag `alpha`"],
  ] as const) {
    it(`says what ${version} with the npm tag ${distTag} is`, () => {
      const release = readRelease({ ...ENV, RELEASE_TAG: version, RELEASE_VERSION: version });
      assert.equal(
        buildReleasePayload(release, distTag).text,
        `:rocket: permitio ${version} is on npm: ${kind}.`,
      );
    });
  }

  for (const [name, link] of [
    ["", `*Release*\n<${RELEASE_URL}|3.1.0>`],
    ["<!here> *3.1*", `*Release*\n<${RELEASE_URL}|&lt;!here&gt; ∗3.1∗>`],
  ] as const) {
    it(`links the release named ${JSON.stringify(name)}`, () => {
      const payload = buildReleasePayload(readRelease({ ...ENV, RELEASE_NAME: name }), "latest");
      assert.equal(blockTexts(payload)[1], link);
    });
  }
});

describe("readRelease", () => {
  for (const [name, value] of [
    ["RELEASE_TAG", ""],
    ["RELEASE_URL", "https://evil.example/permitio/permit-node/releases/tag/3.1.0"],
    ["RELEASE_URL", "https://github.com/other/permit-node/releases/tag/3.1.0"],
    ["RELEASE_VERSION", "3.1"],
    ["RELEASE_VERSION", "v3.1.0"],
    ["RELEASE_VERSION", "3.01.0"],
    ["RELEASE_VERSION", "3.1.0-next.1"],
    ["RELEASE_VERSION", "3.1.0|x>"],
  ] as const) {
    it(`refuses ${name}=${JSON.stringify(value)}`, () => {
      assert.throws(() => readRelease({ ...ENV, [name]: value }), InputError);
    });
  }

  it("takes the version from the candidate job, not from the tag", () => {
    assert.equal(readRelease({ ...ENV, RELEASE_TAG: "v3.1.0+build.5" }).version, "3.1.0");
  });

  it("takes the version from the tag when the candidate job gave none", () => {
    for (const [tag, version] of [
      ["3.1.0", "3.1.0"],
      ["v3.1.0-rc.1", "3.1.0-rc.1"],
      ["very-new", "very-new"],
    ] as const) {
      const release = readRelease({ ...ENV, RELEASE_TAG: tag, RELEASE_VERSION: "" });
      assert.equal(release.version, version);
    }
  });
});

describe("buildFailurePayload", () => {
  const jobs = (...results: readonly JobResult[]) =>
    RELEASE_JOBS.map((job, index) => ({ name: job.name, result: results[index] ?? "success" }));

  it("names the version, the job that failed, and marks each job that did not pass", () => {
    const payload = buildFailurePayload(readRelease(ENV), jobs("failure", "skipped"));
    assert.deepEqual(blockTexts(payload), [
      ":x: Release failed: permitio 3.1.0",
      "*permitio 3.1.0 was not released*: Release candidate failed. The run's log says why.",
      `*Release*\n<${RELEASE_URL}|permitio 3.1.0>`,
      "*Jobs*\n:x: Release candidate failed\n:x: Publish to npm did not run",
      CONTEXT_LINE,
    ]);
    assert.equal(payload.text, ":x: Release failed: permitio 3.1.0. Release candidate failed.");
  });

  for (const [result, words] of [
    ["failure", "failed"],
    ["cancelled", "was cancelled"],
  ] as const) {
    it(`says npm may have the version when the publish job ended ${result}`, () => {
      const payload = buildFailurePayload(readRelease(ENV), jobs("success", result));
      assert.equal(
        blockTexts(payload)[1],
        `*The release of permitio 3.1.0 did not finish*: Publish to npm ${words}. npm may ` +
          "have the version already, so " +
          "<https://www.npmjs.com/package/permitio?activeTab=versions|check its versions> " +
          "before another try. The run's log says why.",
      );
      assert.equal(
        blockTexts(payload)[3],
        `*Jobs*\n:white_check_mark: Release candidate\n:x: Publish to npm ${words}`,
      );
    });
  }

  it("says no job ran when each was skipped", () => {
    const payload = buildFailurePayload(readRelease(ENV), jobs("skipped", "skipped"));
    assert.equal(payload.text, ":x: Release failed: permitio 3.1.0. No job ran.");
  });

  it("shows a tag that is not a version as it is, inert", () => {
    const release = readRelease({
      ...ENV,
      RELEASE_TAG: "<!here> *v9*",
      RELEASE_NAME: "",
      RELEASE_VERSION: "",
    });
    const payload = buildFailurePayload(release, jobs("failure", "skipped"));
    assert.equal(blockTexts(payload)[0], ":x: Release failed: permitio <!here> *v9*");
    assert.equal(
      payload.text,
      ":x: Release failed: permitio &lt;!here&gt; ∗v9∗. Release candidate failed.",
    );
    assert.equal(
      blockTexts(payload)[2],
      `*Release*\n<${RELEASE_URL}|&lt;!here&gt; ∗v9∗>`,
    );
  });
});

describe("main", () => {
  it("posts the announcement to PERMITIO_RND_SLACK_WEBHOOK_URL", async () => {
    const { io, recorded } = recordingIo({
      ...ENV,
      PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL:
        "https://hooks.slack.com/services/T000/B000/security",
    });
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls.length, 1);
    assert.equal(recorded.calls[0]?.url, WEBHOOK);
    assert.ok(posted(recorded)[0]?.text.startsWith(":rocket: permitio 3.1.0 is on npm"));
    assert.deepEqual(recorded.lines, ["Posted the release announcement to Slack."]);
  });

  for (const job of RELEASE_JOBS) {
    for (const result of ["failure", "cancelled", "skipped"] as const) {
      it(`posts that the release failed when ${job.name} ended ${result}`, async () => {
        const { io, recorded } = recordingIo({ ...ENV, [job.variable]: result });
        assert.equal(await main(io), 0);
        const [payload] = posted(recorded);
        assert.ok(payload !== undefined);
        assert.ok(payload.text.startsWith(":x: Release failed: permitio 3.1.0. "), payload.text);
        assert.equal(payload.blocks[0]?.type, "header");
        assert.ok(
          blockTexts(payload).some((text) =>
            text.split("\n").some((line) => line.startsWith(`:x: ${job.name} `)),
          ),
        );
        assert.deepEqual(recorded.lines, ["Posted that the release failed to Slack."]);
      });
    }
  }

  it("posts that the release failed when the candidate refused the tag", async () => {
    const { io, recorded } = recordingIo({
      ...ENV,
      RELEASE_TAG: "very-new",
      RELEASE_VERSION: "",
      DIST_TAG: "",
      CANDIDATE_RESULT: "failure",
      PUBLISH_RESULT: "skipped",
    });
    assert.equal(await main(io), 0);
    assert.ok(posted(recorded)[0]?.text.startsWith(":x: Release failed: permitio very-new."));
  });

  it("fails without a webhook on a release of the upstream repository", async () => {
    const { io, recorded } = recordingIo({ ...ENV, PERMITIO_RND_SLACK_WEBHOOK_URL: "" });
    assert.equal(await main(io), 1);
    assert.equal(recorded.calls.length, 0);
    assert.match(
      recorded.lines[0] ?? "",
      /^::error title=Slack not configured::PERMITIO_RND_SLACK_WEBHOOK_URL is not set/,
    );
  });

  it("skips the post with a notice without a webhook on a fork", async () => {
    const { io, recorded } = recordingIo({
      ...ENV,
      GITHUB_REPOSITORY: "someone/permit-node",
      RELEASE_URL: "https://github.com/someone/permit-node/releases/tag/3.1.0",
      PERMITIO_RND_SLACK_WEBHOOK_URL: "",
    });
    assert.equal(await main(io), 0);
    assert.equal(recorded.calls.length, 0);
    assert.match(
      recorded.lines[0] ?? "",
      /^::notice title=Slack not configured::PERMITIO_RND_SLACK_WEBHOOK_URL is not set/,
    );
  });

  it("fails when Slack refuses the post", async () => {
    const { io } = recordingIo(ENV, [new Response("channel_not_found", { status: 404 })]);
    assert.equal(await main(io), 1);
  });

  it("fails when Slack refuses the alert that the release failed", async () => {
    const { io } = recordingIo({ ...ENV, PUBLISH_RESULT: "failure" }, [
      new Response("invalid_blocks", { status: 400 }),
    ]);
    assert.equal(await main(io), 1);
  });

  for (const [name, value] of [
    ["RELEASE_VERSION", ""],
    ["DIST_TAG", ""],
    ["DIST_TAG", "next"],
    ["DIST_TAG", "latest-2"],
    ["CANDIDATE_RESULT", "neutral"],
    ["PUBLISH_RESULT", ""],
    ["RELEASE_URL", ""],
  ] as const) {
    it(`exits 2 on ${name}=${JSON.stringify(value)}, posting nothing`, async () => {
      const { io, recorded } = recordingIo({ ...ENV, [name]: value });
      assert.equal(await main(io), 2);
      assert.equal(recorded.calls.length, 0);
      assert.match(recorded.lines[0] ?? "", /^::error /);
    });
  }
});
