import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { mock, test } from "node:test";
import type { BotMemorySearchResult } from "@bsky-affirmative-bot/database";
import { buildBotMemoryTopicQuery, retrieveBotMemoryTopics, selectBotMemoryTopics } from "../src/botMemoryTopics.js";
import { BiorhythmManager } from "../src/manager.js";
import { loadUnreadRepliesForPrompt } from "../src/unreadReplies.js";

// 例文はすべて合成。実在の利用者の投稿を写さないこと。

const PAINFUL = ["愛犬が虹の橋を渡りました", "うつがひどくて動けない", "I lost my job"];
const PLAIN = ["ベランダの豆苗が伸びてた", "Baked bread this morning"];
const now = new Date("2026-12-21T12:00:00Z");

const row = (id: number, content: string, sourceType: BotMemorySearchResult["sourceType"] = "bsky_received_reply"): BotMemorySearchResult => ({
  id, sourceType, sourceId: `source-${id}`, sourceUri: null, authorId: null, content, botResponse: null,
  occurredAt: new Date(now.getTime() - id * 3_600_000), affirmationScore: 80, metadata: null, relevance: 0.03, semanticRank: id,
});

async function captureLogs<T>(run: () => T | Promise<T>) {
  const lines: string[] = [];
  const log = mock.method(console, "log", (...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  try {
    return { result: await run(), lines };
  } finally {
    log.mock.restore();
  }
}

test("つらい返信だけを外し、ログには件数だけを出す", async () => {
  const { result, lines } = await captureLogs(() =>
    loadUnreadRepliesForPrompt("whimsical", async () => [PAINFUL[0], PLAIN[0], PAINFUL[1], PLAIN[1], PAINFUL[2]]));
  assert.deepEqual(result, PLAIN);
  assert.deepEqual(lines, ["[INFO][CARE_MATERIAL] use=whimsical replies=5 omitted=3"]);

  const plain = await captureLogs(() => loadUnreadRepliesForPrompt("status", async () => PLAIN));
  assert.deepEqual(plain.result, PLAIN);
  assert.deepEqual(plain.lines, []);
});

test("全部外れたら返信の無い日と同じで、記憶の検索語にも入らない", async () => {
  const mixed = await captureLogs(() => loadUnreadRepliesForPrompt("whimsical", async () => [...PAINFUL, PLAIN[0]]));
  const query = buildBotMemoryTopicQuery({ currentMood: "お茶を飲んでいる", unreadReplies: mixed.result });
  assert.ok(query.includes(PLAIN[0]));
  for (const text of PAINFUL) assert.ok(!query.includes(text), text);

  const { result } = await captureLogs(() => loadUnreadRepliesForPrompt("whimsical", async () => PAINFUL));
  assert.deepEqual(result, []);
  assert.equal(
    buildBotMemoryTopicQuery({ currentMood: "お茶を飲んでいる", unreadReplies: result }),
    buildBotMemoryTopicQuery({ currentMood: "お茶を飲んでいる", unreadReplies: [] }),
  );
});

test("状況文のプロンプトに、つらい返信が入らない", async () => {
  const buildPrompt = (replies: string[]): string =>
    (BiorhythmManager.prototype as any).buildPrompt.call({ status: "Relax" }, "いま", false, "晴れ", replies);
  const { result } = await captureLogs(() => loadUnreadRepliesForPrompt("status", async () => [...PAINFUL, PLAIN[0]]));
  const prompt = buildPrompt(result);
  assert.ok(prompt.includes(PLAIN[0]));
  for (const text of PAINFUL) assert.ok(!prompt.includes(text), text);
  assert.equal(prompt, buildPrompt([PLAIN[0]]));
});

test("未読返信は loadUnreadRepliesForPrompt を通してだけ読む", () => {
  const src = new URL("../src/", import.meta.url);
  const direct = readdirSync(src)
    .filter((file) => file.endsWith(".ts") && /getUnreadReplies\(/.test(readFileSync(new URL(file, src), "utf8")));
  assert.deepEqual(direct, ["unreadReplies.ts"]);
  for (const [file, use] of [["manager.ts", "status"], ["ScheduledPostCoordinator.ts", "whimsical"]]) {
    assert.ok(readFileSync(new URL(file, src), "utf8").includes(`loadUnreadRepliesForPrompt("${use}")`), file);
  }
});

test("つらい記憶は順位づけの前に外れ、空いた枠は次の候補で埋まる", async () => {
  // 同じ種類からは2件まで。新しい1と2が外れたら、3と4が入る。
  const { result, lines } = await captureLogs(() =>
    selectBotMemoryTopics([row(1, PAINFUL[0]), row(2, PAINFUL[2]), row(3, PLAIN[0]), row(4, PLAIN[1]), row(5, "カレーを作った")], [], now));
  assert.deepEqual(result.map((item) => item.id), [3, 4]);
  assert.deepEqual(lines, ["[INFO][CARE_MATERIAL] use=memory candidates=5 omitted=2"]);
});

test("外したつらい記憶は、残る候補の順位にも影響しない", async () => {
  const kept = [row(3, "愛犬と散歩した", "nagi_received_reply"), row(4, PLAIN[1])];
  const { result } = await captureLogs(() => selectBotMemoryTopics([row(1, PAINFUL[0]), ...kept], [], now));
  assert.deepEqual(result, selectBotMemoryTopics(kept, [], now));
});

test("記憶の候補が全部外れたら、記憶の無い日と同じ空の一覧になる", async () => {
  const { result } = await captureLogs(() => retrieveBotMemoryTopics({ query: "話", now }, {
    search: async (request) => (request.until ? [row(30, PAINFUL[1])] : [row(1, PAINFUL[0])]),
    getUsedIds: async () => [],
  }));
  assert.deepEqual(result, []);
});
