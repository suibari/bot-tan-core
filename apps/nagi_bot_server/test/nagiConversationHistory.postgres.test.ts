import assert from "node:assert/strict";
import { after, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる（作り方は nagi_appview/test/recommended.postgres.test.ts）。
const testUrl = process.env.NAGI_RECOMMENDED_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_recommended_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_recommended_test";
}
const BOT = "did:plc:convhistbot";
const ME = "did:plc:convhistme";
const OTHER = "did:plc:convhistother";
process.env.NAGI_BOT_DID = BOT;
const { client, MemoryService } = await import("@bsky-affirmative-bot/database");
const { buildNagiConversationHistory } = await import("../src/nagiConversationHistory.js");

const skip = testUrl ? false : "NAGI_RECOMMENDED_TEST_DATABASE_URL が未設定";
const uri = (did: string, rkey: string) => `at://${did}/com.suibari.nagi.post/${rkey}`;

async function addPost(did: string, rkey: string, text: string, parent: string | null) {
  await client`insert into nagi.posts (uri, cid, rkey, did, text, reply_parent_uri, record_created_at, indexed_at)
    values (${uri(did, rkey)}, 'cid', ${rkey}, ${did}, ${text}, ${parent}, now(), now())`;
}

after(async () => {
  if (testUrl) {
    await client`delete from nagi.posts where did in (${BOT}, ${ME}, ${OTHER})`;
    await client`delete from affirmative_bot.followers where did = ${ME}`;
  }
  await client.end();
});

test("共有履歴とは別に、返信先から遡ったスレッドを古い順で返す", { skip }, async () => {
  const history = [
    { role: "user", parts: [{ text: "別の話" }] },
    { role: "model", parts: [{ text: "別の返事" }] },
  ];
  await MemoryService.upsertFollowerInteraction(ME);
  await MemoryService.updateFollower(ME, "conv_history", history);
  await addPost(ME, "1", "20戦で1位11回", null);
  await addPost(OTHER, "2", "いいね", uri(ME, "1"));
  await addPost(BOT, "3", "1位率55%だね", uri(OTHER, "2"));

  const job = (reply?: unknown) => ({ authorDid: ME, recordJson: { text: "平均は？", reply } });
  assert.deepEqual(await buildNagiConversationHistory(job({ parent: { uri: uri(BOT, "3") } })), {
    history,
    threadHistory: [
      { role: "user", parts: [{ text: "20戦で1位11回" }] },
      { role: "user", parts: [{ text: "（ほかの人の投稿）いいね" }] },
      { role: "model", parts: [{ text: "1位率55%だね" }] },
    ],
  });
  assert.deepEqual(await buildNagiConversationHistory(job()), { history, threadHistory: [] });
});
