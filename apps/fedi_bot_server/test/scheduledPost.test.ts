import assert from "node:assert/strict";
import test from "node:test";
import { publishFediScheduledPost } from "../src/scheduledPost.js";

test("定期ポストを public で出し、ノート ID を uri と cid の両方で返す", async () => {
  const posted: string[] = [];
  const outcome = await publishFediScheduledPost(
    { kind: "morning", text: "おはよう @bob\n\n#全肯定質問コーナー" },
    {
      createPublicNote: async (text) => {
        posted.push(text);
        return "note-1";
      },
    },
  );
  assert.deepEqual(outcome, { status: 200, body: { uri: "note-1", cid: "note-1" } });
  // ハッシュタグは残し、メンションは無効にする
  assert.deepEqual(posted, ["おはよう ＠bob\n\n#全肯定質問コーナー"]);
});

test("ひとりごと・本文なしは受け付けない", async () => {
  const deps = { createPublicNote: async () => "never" };
  assert.equal((await publishFediScheduledPost({ kind: "monologue", text: "x" }, deps)).status, 400);
  assert.equal((await publishFediScheduledPost({ kind: "morning", text: "  " }, deps)).status, 400);
  assert.equal((await publishFediScheduledPost({}, deps)).status, 400);
});

test("ドライランでは仮の ID を返す", async () => {
  const outcome = await publishFediScheduledPost(
    { kind: "good-night", text: "おやすみ" },
    { createPublicNote: async () => undefined, now: () => 42 },
  );
  assert.deepEqual(outcome, { status: 200, body: { uri: "dry-run-42", cid: "dry-run-42" } });
});
