/**
 * アドベントカレンダーの選出を、DB に書かずに25日分シミュレーションする。
 *
 *   ADVENT_SIM_DATABASE_URL=postgres://... \
 *   pnpm advent:simulate -- [--from-day=1] [--days=25] [--newcomer-days=30] [--out=path.md]
 *
 * - 接続は default_transaction_read_only=on で開く（本番DBへ向けても書き込めない）。
 * - 選出履歴（使ったポスト・選ばれた人・不採用のポスト）はメモリで持ち、advent_cards には書かない。
 * - --from-day=N を付けると、その年の advent_cards / advent_rejections を履歴として読み込み、
 *   N 日目から回す（途中から先の選出を試す用）。
 * - 対象ポストの上限は「いま」。「最近の人」もいまから14日で見る。
 * - 「12月に始めた人」は、--newcomer-days を付けたときだけ「直近 N 日に始めた人」で代用する
 *   （12月より前に試す用）。
 * - LLM は本番と同じ経路（AI_TEXT_PROVIDER 未設定なら Ollama の Gemma）。
 */
import { writeFileSync } from "node:fs";

const arg = (name: string, fallback: string) =>
  process.argv.find((value) => value.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

const source = process.env.ADVENT_SIM_DATABASE_URL;
if (!source) throw new Error("ADVENT_SIM_DATABASE_URL is required");
const url = new URL(source);
url.searchParams.set("default_transaction_read_only", "on");
process.env.DATABASE_URL = url.toString();

const fromDay = Number(arg("from-day", "1"));
const days = Number(arg("days", "25"));
const newcomerArg = arg("newcomer-days", "");
const out = arg("out", "");
const now = new Date();
const newcomerSince = newcomerArg ? now.getTime() - Number(newcomerArg) * 24 * 60 * 60_000 : 0;

const { client } = await import("@bsky-affirmative-bot/database");
const { chooseAdventCard } = await import("../src/NagiAdventFeature.js");
type BatchLog = import("../src/NagiAdventFeature.js").AdventBatchLog;

const [{ readonly }] = await client`select current_setting('default_transaction_read_only') as readonly`;
if (readonly !== "on") throw new Error("connection is not read-only");

const history: import("../src/NagiAdventFeature.js").AdventHistory = {
  usedUris: new Set<string>(),
  pickedDids: new Set<string>(),
  rejectedUris: new Set<string>(),
  ...(newcomerArg ? { isNewcomer: (joinedAt: Date) => joinedAt.getTime() >= newcomerSince } : {}),
};
if (fromDay > 1) {
  const cards = await client<{ did: string; post_uri: string }[]>`
    select did, post_uri from nagi.advent_cards where year = 2026 and day < ${fromDay}`;
  const rejections = await client<{ post_uri: string }[]>`
    select post_uri from nagi.advent_rejections where year = 2026`;
  for (const card of cards) {
    history.usedUris.add(card.post_uri);
    history.pickedDids.add(card.did);
  }
  for (const row of rejections) history.rejectedUris.add(row.post_uri);
}
const flat = (text: string, limit = 120) => {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
};

const lines: string[] = [
  `# アドカレ選出シミュレーション（${now.toISOString()}）`,
  "",
  `- 対象: ${fromDay}〜${days}日、ポストの上限と「最近の人」の基準は実行時点、新規扱いは${newcomerArg ? `直近${newcomerArg}日に始めた人` : "12月に始めた人"}`,
  `- 読み込んだ履歴: 選出済み ${history.pickedDids.size} 人`,
  "",
];
const summary: string[] = [
  "| 日 | 名前 | 最近 | 新規 | 再選 | ポストの日付 | 見出し | botたんの一言 | 試行 |",
  "|---|---|---|---|---|---|---|---|---|",
];
const jstDate = (ms: number) => new Date(ms + 9 * 60 * 60_000).toISOString().slice(0, 10);

for (let day = fromDay; day <= days; day += 1) {
  const batches: BatchLog[] = [];
  const started = Date.now();
  const chosen = await chooseAdventCard(2026, day, {
    history,
    until: now,
    onBatch: (log) => batches.push(log),
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  lines.push(`## 12月${day}日`);
  if (!chosen) {
    lines.push("", "**選べませんでした**（候補切れ、またはモデルが全部を不採用）", "");
    summary.push(`| ${day} | — | | | | | **選出なし** | | ${batches.length} |`);
    console.log(`day ${day}: none (${batches.length} batches, ${seconds}s)`);
    continue;
  }
  const again = history.pickedDids.has(chosen.post.did);
  const chosenLog = batches.at(-1)?.candidates.find((c) => c.did === chosen.post.did);
  const newcomer = chosenLog?.newcomer;
  const active = chosenLog?.active;
  history.usedUris.add(chosen.post.uri);
  history.pickedDids.add(chosen.post.did);
  const name = chosen.profile.displayName || chosen.profile.handle;
  lines.push(
    "",
    `- **${name}**（@${chosen.profile.handle}）${active ? " 🟢最近" : " 💤離れ気味"}${newcomer ? " 🆕新規" : ""}${again ? " 🔁再選" : ""}`,
    `- 見出し: **${chosen.result.titleJa}** / ${chosen.result.titleEn}`,
    `- 一言(en): ${chosen.result.commentEn}`,
    `- 一言: ${chosen.result.commentJa}`,
    `- 元ポスト（${jstDate(chosen.post.createdAt)}・気分 ${chosen.post.valence}）: ${flat(chosen.post.text, 200)}`,
    `- ${chosen.post.uri}`,
    `- 試行 ${batches.length} 回 / ${seconds}秒`,
    "",
  );
  for (const [index, batch] of batches.entries()) {
    lines.push(
      `<details><summary>試行${index + 1}（${batch.recentOnly ? "最近の未選出のみ" : "全員"} / 足切り ${batch.minValence} / 候補 ${batch.candidates.length} 件 / 選択 ${batch.pick || (batch.rejectedAll ? "なし（回ごと不採用）" : "なし（文面が書けず）")}）</summary>`,
      "",
      ...batch.candidates.map(
        (c, i) =>
          `${i + 1}. ${i + 1 === batch.pick ? "✅ " : ""}${c.name}${c.active ? "🟢" : "💤"}${c.newcomer ? "🆕" : ""}${c.picked ? "🔁" : ""}（${c.valence}）${flat(c.text)}`,
      ),
      "",
      "</details>",
      "",
    );
  }
  summary.push(
    `| ${day} | ${name} | ${active ? "🟢" : "💤"} | ${newcomer ? "🆕" : ""} | ${again ? "🔁" : ""} | ${jstDate(chosen.post.createdAt)} | ${chosen.result.titleJa} | ${flat(chosen.result.commentJa, 60)} | ${batches.length} |`,
  );
  console.log(`day ${day}: ${name} — ${chosen.result.titleJa} (${batches.length} batches, ${seconds}s)`);
}

lines.splice(4, 0, `- 回ごと不採用で除外したポスト: ${history.rejectedUris.size} 件`);
const report = [...lines.slice(0, 6), "## 一覧", "", ...summary, "", ...lines.slice(6)].join("\n");
if (out) writeFileSync(out, report);
else console.log(report);
await client.end();
