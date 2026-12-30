import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { features } from "../src/features/index.js";

/**
 * Bluesky へ投稿する経路の棚卸し（#454）。1分あたりの上限がかかるのは limited だけ。
 *
 * 投稿の呼び出しを足す・減らすとここが落ちる。頼まれていない全肯定の返信なら
 * `createAutoReplyPost` を通して limited に、それ以外は理由をつけて immediate に足すこと。
 */
const ROUTES: Record<string, { calls: number; limit: "limited" | "immediate"; what: string }> = {
  "features/replyai.ts": { calls: 2, limit: "limited", what: "AI の全肯定返信と、同時に出す Lv. MAX のお祝い（宛メンションは即時）" },
  "features/replyrandom.ts": { calls: 1, limit: "limited", what: "定型文の全肯定返信（宛メンションは即時）" },

  "features/ConversationFeature.ts": { calls: 3, limit: "immediate", what: "会話モード・質問への返信・気まぐれポストへの返信" },
  "features/AnalyzeFeature.ts": { calls: 1, limit: "immediate", what: "分析（画像つき）" },
  "features/AnniversaryFeature.ts": { calls: 5, limit: "immediate", what: "記念日の登録・確認・お祝い" },
  "features/CheerFeature.ts": { calls: 1, limit: "immediate", what: "応援" },
  "features/DiaryFeature.ts": { calls: 3, limit: "immediate", what: "日記の登録・解除と、登録した人への日記" },
  "features/DJFeature.ts": { calls: 1, limit: "immediate", what: "DJ" },
  "features/FortuneFeature.ts": { calls: 1, limit: "immediate", what: "占い（画像つき）" },
  "features/FrequencyFeature.ts": { calls: 1, limit: "immediate", what: "返信頻度の設定" },
  "features/LimitedFeature.ts": { calls: 4, limit: "immediate", what: "定型文・AI限定モードの設定" },
  "features/RecapYearFeatures.ts": { calls: 1, limit: "immediate", what: "一年のまとめ（画像つき）" },
  "features/RoomVisitBadgeFeature.ts": { calls: 1, limit: "immediate", what: "お部屋の常連 Lv. MAX のお祝い" },
  "features/utils.ts": { calls: 5, limit: "immediate", what: "handleMode（上の各機能の返信）" },
  "bsky/roomInvitation.ts": { calls: 1, limit: "immediate", what: "お部屋へのお誘い" },
  "bsky/replyGreets.ts": { calls: 1, limit: "immediate", what: "新規フォロワーへの挨拶" },
  "ScheduledPostFeature.ts": { calls: 1, limit: "immediate", what: "定期ポスト（返信ではない）" },
};

const SRC = new URL("../src/", import.meta.url);
const stripComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

async function sources(): Promise<Map<string, string>> {
  const files = (await readdir(SRC, { recursive: true })).filter((file) => file.endsWith(".ts"));
  return new Map(await Promise.all(files.map(async (file) =>
    [file, stripComments(await readFile(new URL(file, SRC), "utf8"))] as const)));
}
const filesMatching = (code: Map<string, string>, pattern: RegExp) =>
  [...code].filter(([, text]) => pattern.test(text)).map(([file]) => file).sort();

test("投稿する経路がすべて分類されている", async () => {
  const found: Record<string, number> = {};
  for (const [file, text] of await sources()) {
    // router.post / axios.post / agent.post は除く（agent.post は下のテストで見る）。
    const calls = [...text.matchAll(/(?<![.\w]|function )(?:postContinuous|handleMode|post)\(/g)].length;
    if (calls > 0) found[file] = calls;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(ROUTES).map(([file, { calls }]) => [file, calls])));
});

test("Bluesky への投稿は post.ts だけが行う（実績の数え漏れを防ぐ）", async () => {
  assert.deepEqual(filesMatching(await sources(), /\bagent\.post\(|\bcreateRecord\(|\bapplyWrites\(/), ["bsky/post.ts"]);
});

test("上限つきの投稿関数は NormalReply だけが使い、対象の経路は渡された投稿関数で出す", async () => {
  const code = await sources();
  assert.deepEqual(filesMatching(code, /\bcreateAutoReplyPost\b/), ["bsky/autoReply.ts", "features/NormalReplyFeature.ts"]);
  assert.deepEqual(filesMatching(code, /\breplyAI\b/), ["features/NormalReplyFeature.ts", "features/replyai.ts"]);
  assert.deepEqual(filesMatching(code, /\breplyRandom\b/), [
    "features/NormalReplyFeature.ts", "features/replyai.ts", "features/replyrandom.ts",
  ]);
  const limited = Object.keys(ROUTES).filter((file) => ROUTES[file].limit === "limited").sort();
  assert.deepEqual(filesMatching(code, /, postImpl\);/).filter((file) => file.startsWith("features/")), limited);
  for (const file of limited) {
    const posts = code.get(file)!.match(/postContinuous\(.*\);/g) ?? [];
    assert.equal(posts.length, ROUTES[file].calls);
    for (const call of posts) assert.match(call, /, postImpl\);$/);
  }
});

test("機能の一覧と上限の対象", () => {
  assert.deepEqual(features.map((feature) => [feature.name, feature.name === "NormalReply" ? "limited" : "immediate"]), [
    ["Anniversary", "immediate"],
    ["Limited", "immediate"],
    ["Frequency", "immediate"],
    ["Diary", "immediate"],
    ["Fortune", "immediate"],
    ["Analyze", "immediate"],
    ["DJ", "immediate"],
    ["Cheer", "immediate"],
    ["RecapFeature", "immediate"],
    ["Conversation", "immediate"],
    ["NormalReply", "limited"],
  ]);
});
