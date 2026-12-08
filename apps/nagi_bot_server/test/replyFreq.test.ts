import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
const { loadReplyFreq, toReplyFreq } = await import("@bsky-affirmative-bot/database");

/** select().from().where().limit() の形だけ真似た読み手。 */
const readerReturning = (rows: unknown[] | Error) =>
  ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if (rows instanceof Error) throw rows;
            return rows;
          },
        }),
      }),
    }),
  }) as any;

test("loadReplyFreq: 保存値をそのまま返す", async () => {
  assert.equal(await loadReplyFreq("did:plc:a", readerReturning([{ replyFreq: 50 }])), 50);
  assert.equal(await loadReplyFreq("did:plc:a", readerReturning([{ replyFreq: 0 }])), 0);
});

test("loadReplyFreq: 行なし・null は100", async () => {
  assert.equal(await loadReplyFreq("did:plc:a", readerReturning([])), 100);
  assert.equal(await loadReplyFreq("did:plc:a", readerReturning([{ replyFreq: null }])), 100);
});

test("loadReplyFreq: 読めなくても返信は止めず100", async () => {
  assert.equal(await loadReplyFreq("did:plc:a", readerReturning(new Error("down"))), 100);
});

test("toReplyFreq: 範囲外・不正な値は100", () => {
  assert.equal(toReplyFreq(150), 100);
  assert.equal(toReplyFreq(-1), 100);
  assert.equal(toReplyFreq("x"), 100);
  assert.equal(toReplyFreq("30"), 30);
});

test("ワーカー: 会話（bot宛の返信）とこっそりは返信確率で止めない", async () => {
  const { isHeldByReplyFreq } = await import("../src/NagiReplyWorker.js");
  // どちらも DB を読む前に抜ける（読みに行けばテスト用の DATABASE_URL で失敗して 100 になる）。
  assert.equal(
    await isHeldByReplyFreq({
      sourceUri: "at://did:plc:a/app.suibari.nagi.post/1",
      authorDid: "did:plc:a",
      recordJson: { text: "猫の絵を描いて", reply: { root: {}, parent: {} } },
    }),
    undefined,
  );
  const { appviewRecordUri, NAGI } = await import("@bsky-affirmative-bot/nagi-lexicon");
  assert.equal(
    await isHeldByReplyFreq({
      sourceUri: appviewRecordUri(NAGI.post, "kossori1"),
      authorDid: "did:plc:a",
      recordJson: { text: "猫の絵を描いて" },
    }),
    undefined,
  );
});
