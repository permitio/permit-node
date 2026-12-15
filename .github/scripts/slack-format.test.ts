// Checks every Slack message the scripts post, in every case slack-previews.ts lists: that
// slack.ts's validatePayload takes it with no text cut to fit, and that it matches its
// file in testdata/slack-previews. After a deliberate change to a message, rewrite the
// files and review the diff:
//   node .github/scripts/slack-previews.ts
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";

import { TRUNCATED, validatePayload } from "./slack.ts";
import {
  buildPreviews,
  MESSAGES,
  PREVIEWS_DIR,
  previewFile,
  previewJson,
} from "./slack-previews.ts";

const REWRITE = "run node .github/scripts/slack-previews.ts and review the diff";

const previews = await buildPreviews();

describe("every Slack message", () => {
  for (const preview of previews) {
    const file = previewFile(preview);
    it(`${file}: valid Block Kit, within Slack's limits, as written`, async () => {
      if (preview.payload !== null) {
        assert.deepEqual(validatePayload(preview.payload), preview.payload);
        assert.ok(
          !JSON.stringify(preview.payload).includes(TRUNCATED),
          "a text had to be cut to fit Slack's limits: make the message fit them itself",
        );
      }
      const written = await readFile(join(PREVIEWS_DIR, file), "utf8").catch(() => {
        assert.fail(`No ${file}: ${REWRITE}.`);
      });
      assert.equal(previewJson(preview), written, `${file} changed: ${REWRITE}.`);
    });
  }

  it("has a file only for a case that exists", async () => {
    const files = (await readdir(PREVIEWS_DIR)).sort();
    assert.deepEqual(files, previews.map(previewFile).sort(), REWRITE);
  });

  it("words each job or step result rather than quoting GitHub's", () => {
    // "the audit job failed", not "the audit job ended failure" or "(job result: failure)".
    const raw = /\b(?:ended|result:|job|step) (?:success|failure|cancelled|skipped)\b/;
    for (const preview of previews) {
      assert.doesNotMatch(JSON.stringify(preview.payload), raw, previewFile(preview));
    }
  });

  it("names each case once, with a sentence saying when it is posted", () => {
    for (const message of MESSAGES) {
      const names = message.cases.map((entry) => entry.case);
      assert.equal(new Set(names).size, names.length, `${message.message} repeats a case`);
      for (const entry of message.cases) {
        assert.match(entry.when, /^[^\n]+\.$/, `${message.message}--${entry.case}`);
      }
    }
  });
});
