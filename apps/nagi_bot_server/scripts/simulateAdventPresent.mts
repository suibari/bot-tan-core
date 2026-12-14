/**
 * アドカレ25日のプレゼントカードの個別の文面を、DB に書かずに試す（nagi_client SEASON-23・24）。
 *
 *   ADVENT_SIM_DATABASE_URL=postgres://... \
 *   pnpm advent:present:simulate -- [--runs=1] [--limit=0] [--out=path.md]
 *
 * - 接続は default_transaction_read_only=on で開く（本番DBへ向けても書き込めない）。
 * - 対象は「いま」の時点の飾りの対象者のうち、その年のカードに選ばれていない人。
 *   材料（12月の公開投稿）も「いま」までで読む。
 * - LLM は本番と同じ経路（AI_TEXT_PROVIDER 未設定なら Ollama の Gemma）。
 * - 出力には材料の投稿を含むので、扱いに注意すること。
 */
import { writeFileSync } from "node:fs";

const arg = (name: string, fallback: string) =>
  process.argv.find((value) => value.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

const source = process.env.ADVENT_SIM_DATABASE_URL;
if (!source) throw new Error("ADVENT_SIM_DATABASE_URL is required");
const url = new URL(source);
url.searchParams.set("default_transaction_read_only", "on");
process.env.DATABASE_URL = url.toString();

const runs = Number(arg("runs", "1"));
const limit = Number(arg("limit", "0"));
const out = arg("out", "");
const now = new Date();
const year = 2026;

const { client } = await import("@bsky-affirmative-bot/database");
const { generateAdventPresent } = await import("@bsky-affirmative-bot/bot-brain");
const { loadAdventOrnamentCandidates } = await import("../src/nagiAdventOrnaments.js");
const { loadAdventPresentMaterial } = await import("../src/nagiAdventPresents.js");

const [{ readonly }] = await client`select current_setting('default_transaction_read_only') as readonly`;
if (readonly !== "on") throw new Error("connection is not read-only");

const picked = new Set(
  (await client<{ did: string }[]>`select did from nagi.advent_cards where year = ${year} and did is not null`)
    .map((row) => row.did),
);
const targets = (await loadAdventOrnamentCandidates(year, now)).filter((did) => !picked.has(did));
const names = new Map(
  (await client<{ did: string; display_name: string | null; handle: string }[]>`
    select a.did, p.display_name, a.handle from nagi.actors a left join nagi.profiles p on p.did = a.did
     where a.did = any(${targets})`).map((row) => [row.did, row.display_name?.trim() || row.handle]),
);

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const lines = [
  `# プレゼントカードの文面のシミュレーション（${now.toISOString()}）`,
  "",
  `- 対象: ${targets.length} 人（カードに選ばれた人を除く）、1人 ${runs} 回`,
  "",
];
let personal = 0;
let fixed = 0;
for (const did of limit ? targets.slice(0, limit) : targets) {
  const name = names.get(did) ?? did;
  const posts = await loadAdventPresentMaterial(year, did, now);
  lines.push(`## ${name}`, "");
  if (!posts.length) {
    lines.push("- 材料なし → 定型文", "");
    fixed += runs;
    continue;
  }
  lines.push("<details><summary>材料</summary>", "");
  for (const post of posts) lines.push(`- ${post.date} ${flat(post.text)}`);
  lines.push("", "</details>", "");
  for (let run = 1; run <= runs; run += 1) {
    const started = Date.now();
    const text = await generateAdventPresent({ displayName: name, posts });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (!text) {
      lines.push(`- ${run}回目（${seconds}秒）: 書けず → 定型文`);
      fixed += 1;
      continue;
    }
    personal += 1;
    lines.push(
      `- ${run}回目（${seconds}秒）: **${text.titleJa}** ／ ${text.commentJa}`,
      `  - ${text.titleEn} ／ ${text.commentEn}`,
    );
  }
  lines.push("");
}
lines.push(`個別 ${personal} 件、定型文 ${fixed} 件`);
const report = lines.join("\n");
if (out) writeFileSync(out, report);
console.log(report);
await client.end();
