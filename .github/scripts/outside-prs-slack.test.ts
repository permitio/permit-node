// Tests for outside-prs-slack.ts: `node --test .github/scripts/outside-prs-slack.test.ts`.
// src/tests/unit/outside-prs-workflow.spec.ts checks the workflow that runs it, and
// pr-author-permission.sh.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isOutsideTeam, main, type Permission, type PullRequest } from "./outside-prs-slack.ts";
import { type SlackPayload, validatePayload } from "./slack.ts";
import { posted, recordingIo, type Recorded, RUNNER_ENV, WEBHOOK } from "./slack-testing.ts";

const ENV = {
  ...RUNNER_ENV,
  GITHUB_EVENT_NAME: "pull_request_target",
  PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: WEBHOOK,
  PR_NUMBER: "12",
  PR_TITLE: "fix: a typo",
  PR_AUTHOR: "octocat",
  PR_AUTHOR_ASSOCIATION: "NONE",
  PR_AUTHOR_PERMISSION: "read",
};
const PULL_REQUEST = "https://github.com/permitio/permit-node/pull/12";
const RUN_LINK = "<https://github.com/permitio/permit-node/actions/runs/42|View the run>";

async function run(
  env: Readonly<Record<string, string>>,
  answers?: readonly (Response | Error)[],
): Promise<{ status: number; recorded: Recorded }> {
  const { io, recorded } = recordingIo({ ...ENV, ...env }, answers);
  return { status: await main(io), recorded };
}

async function postedFor(env: Readonly<Record<string, string>>): Promise<SlackPayload> {
  const { status, recorded } = await run(env);
  assert.equal(status, 0, recorded.lines.join("\n"));
  const [payload, ...more] = posted(recorded);
  assert.ok(payload !== undefined, recorded.lines.join("\n"));
  assert.deepEqual(more, []);
  return payload;
}

function sectionText(payload: SlackPayload): string {
  const [block] = payload.blocks;
  assert.ok(block?.type === "section" && "text" in block, "no section text");
  return block.text.text;
}

describe("isOutsideTeam", () => {
  const by = (permission: Permission | null, association: string): PullRequest => ({
    number: "12",
    title: "",
    author: "octocat",
    association,
    permission,
  });

  // The API gives maintain as write, and triage as read.
  for (const [permission, outside] of [
    ["admin", false],
    ["write", false],
    ["read", true],
    ["none", true],
  ] as const) {
    for (const association of ["MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE"]) {
      it(`is ${outside} for ${permission} access, whatever ${association} says`, () => {
        assert.equal(isOutsideTeam(by(permission, association)), outside);
      });
    }
  }

  for (const [association, outside] of [
    ["OWNER", false],
    ["MEMBER", false],
    ["COLLABORATOR", false],
    ["CONTRIBUTOR", true],
    ["FIRST_TIME_CONTRIBUTOR", true],
    ["FIRST_TIMER", true],
    ["MANNEQUIN", true],
    ["NONE", true],
  ] as const) {
    it(`is ${outside} for ${association} when the access could not be read`, () => {
      assert.equal(isOutsideTeam(by(null, association)), outside);
    });
  }
});

describe("main", () => {
  it("posts an outside author's pull request, linked, to the support webhook", async () => {
    const { status, recorded } = await run({});

    assert.equal(status, 0);
    assert.deepEqual(
      recorded.calls.map((call) => call.url),
      [WEBHOOK],
    );
    assert.deepEqual(posted(recorded), [
      {
        text: "New pull request from octocat in permitio/permit-node: #12 fix: a typo",
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text:
                "New pull request from <https://github.com/octocat|octocat> in " +
                `*permitio/permit-node*: <${PULL_REQUEST}|#12 fix: a typo>`,
            },
          },
          { type: "context", elements: [{ type: "mrkdwn", text: RUN_LINK }] },
        ],
        unfurl_links: false,
        unfurl_media: false,
      },
    ]);
    assert.deepEqual(recorded.lines, ["Posted pull request #12 to Slack."]);
  });

  for (const permission of ["admin", "write"]) {
    it(`posts nothing for an author with ${permission} access, webhook or not`, async () => {
      for (const webhook of [WEBHOOK, ""]) {
        const { status, recorded } = await run({
          PR_AUTHOR_PERMISSION: permission,
          PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: webhook,
        });
        assert.equal(status, 0);
        assert.equal(recorded.calls.length, 0);
        assert.deepEqual(recorded.lines, [
          "Nothing to post: octocat, who opened #12, is on the team.",
        ]);
      }
    });
  }

  it("decides by author_association, with a warning, when the access was not read", async () => {
    const warning =
      "::warning title=Author's access not read::The access of octocat to permitio/permit-node " +
      "could not be read, so author_association, ";
    const member = await run({ PR_AUTHOR_PERMISSION: "", PR_AUTHOR_ASSOCIATION: "MEMBER" });
    assert.equal(member.status, 0);
    assert.equal(member.recorded.calls.length, 0);
    assert.ok(member.recorded.lines[0]?.startsWith(`${warning}MEMBER, `));

    const outsider = await run({ PR_AUTHOR_PERMISSION: "", PR_AUTHOR_ASSOCIATION: "NONE" });
    assert.equal(outsider.status, 0);
    assert.equal(outsider.recorded.calls.length, 1);
    assert.ok(outsider.recorded.lines[0]?.startsWith(`${warning}NONE, `));
  });

  for (const [name, title, shown] of [
    ["a ping", "<!channel> @here <@U123>", "&lt;!channel&gt; @​here &lt;@U123&gt;"],
    ["a link", "<https://evil.example|x>", "&lt;https://evil.example|x&gt;"],
    ["a way out of its own link", "x> <https://evil.example|y", "x&gt; &lt;https://evil.example|y"],
    ["formatting", "*a* _b_ ~c~ `d`", "∗a∗ ＿b＿ ～c～ ’d’"],
    ["more lines", "a\n\n*b\tc", "a ∗b c"],
    ["shell syntax", "$(id) `id` ${HOME} \"'\\", "$(id) ’id’ ${HOME} \"'\\"],
    ["invisible characters only", "​‮", ""],
  ] as const) {
    it(`shows a title with ${name} as inert text`, async () => {
      const payload = await postedFor({ PR_TITLE: title });

      assert.ok(
        sectionText(payload).endsWith(`: <${PULL_REQUEST}|${`#12 ${shown}`.trim()}>`),
        sectionText(payload),
      );
      assert.ok(payload.text.endsWith(`: ${`#12 ${shown}`.trim()}`), payload.text);
      assert.deepEqual(validatePayload(payload), payload);
    });
  }

  for (const [name, char] of [
    ["ampersands", "&"],
    ["emoji", "\u{1F680}"],
  ] as const) {
    it(`shows the whole of the longest title, of ${name}, within Slack's limits`, async () => {
      const payload = await postedFor({ PR_TITLE: char.repeat(256), PR_AUTHOR: "x".repeat(39) });

      // validatePayload would cut a text over a limit.
      assert.deepEqual(validatePayload(payload), payload);
      assert.equal(sectionText(payload).split(char).length - 1, 256);
    });
  }

  it("never logs the title, which could hold a workflow command", async () => {
    const title = "::error::planted";
    for (const env of [
      {},
      { PR_AUTHOR_PERMISSION: "" },
      { PR_AUTHOR_PERMISSION: "write" },
      { PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: "" },
      { PR_AUTHOR: "not a login" },
    ]) {
      const { recorded } = await run({ ...env, PR_TITLE: title });
      assert.ok(recorded.lines.length > 0);
      assert.doesNotMatch(recorded.lines.join("\n"), /planted/);
    }
  });

  for (const webhook of ["", " \n"]) {
    it(`passes with a notice when the webhook is ${JSON.stringify(webhook)}`, async () => {
      const { status, recorded } = await run({
        PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: webhook,
      });

      assert.equal(status, 0);
      assert.equal(recorded.calls.length, 0);
      assert.deepEqual(recorded.lines, [
        "::notice title=Slack not configured::PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL " +
          "is not set for this repository, so #12 was not posted. Add the secret to post it.",
      ]);
    });
  }

  it("takes a webhook that was pasted with a line break", async () => {
    const { status, recorded } = await run({
      PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL: ` ${WEBHOOK}\n`,
    });

    assert.equal(status, 0);
    assert.equal(recorded.calls[0]?.url, WEBHOOK);
  });

  for (const status of [429, 503]) {
    it(`tries again when Slack answers ${status} with a body`, async () => {
      const refused = new Response("rate_limited", { status });
      const result = await run({}, [refused, new Response("ok")]);

      assert.equal(result.status, 0);
      assert.equal(result.recorded.calls.length, 2);
    });
  }

  it("fails when Slack refuses the post, naming the secret and never the webhook", async () => {
    const { status, recorded } = await run({}, [new Response("no_service", { status: 404 })]);

    assert.equal(status, 1);
    assert.deepEqual(recorded.lines, [
      "::error title=Slack post failed::Slack answered 404 (no_service). Check the " +
        "PERMITIO_SUPPORT_GITHUB_SLACK_WEBHOOK_URL secret.",
    ]);
  });

  for (const [name, value] of [
    ["PR_NUMBER", ""],
    ["PR_NUMBER", "12/files"],
    ["PR_AUTHOR", ""],
    ["PR_AUTHOR", "octocat|x> <!channel"],
    ["PR_AUTHOR", "octocat\n"],
    ["PR_AUTHOR_ASSOCIATION", ""],
    ["PR_AUTHOR_PERMISSION", "null"],
  ] as const) {
    it(`exits 2 and posts nothing when ${name} is ${JSON.stringify(value)}`, async () => {
      const { status, recorded } = await run({ [name]: value });

      assert.equal(status, 2);
      assert.equal(recorded.calls.length, 0);
      assert.match(recorded.lines.at(-1) ?? "", new RegExp(`^::error .*::${name} is not `));
    });
  }
});
