// 絵文字の意味検索の較正（#380）。解説（短い版）を埋め込み文に入れる前後で、単語クエリと文章の
// 距離を比べる。DB には何も書かない（接続を読み取り専用にし、効いていることを確かめてから読む）。
//
//   NAGI_MEASURE_DATABASE_URL=postgres://... pnpm --filter nagi-appview exec tsx --env-file=../../.env \
//     scripts/evaluateEmojiSemantic.ts [出力JSON]
//
// - before: DB にある今の埋め込み（名前 + alt + 画像の読み取り文）
// - after:  customEmojiEmbedText（解説の短い版の日英を足した文）を、この場で埋め込み直したもの
// 文章も単語と同じ接頭辞（emojiQueryPrefix）で埋め込む。クエリは合成した文で、利用者の投稿は使わない。
// 結果の読み方としきい値の決め方は embeddingProfiles.ts の emojiTextDistMax のコメント。
// 埋め込みは OLLAMA_BASE_URL（本番と同じ qwen3-embedding）に1回ずつ送る。
import { writeFileSync } from "node:fs";

const raw = process.env.NAGI_MEASURE_DATABASE_URL;
if (!raw) {
  console.error("NAGI_MEASURE_DATABASE_URL を指定してください");
  process.exit(1);
}
const url = new URL(raw);
url.searchParams.set("default_transaction_read_only", "on");
url.searchParams.set("statement_timeout", "60000");
process.env.DATABASE_URL = url.toString();
const output = process.argv[2];

const { client, db, nagiEmojis, generateEmbedding, generateEmbeddings, embeddingProfile } = await import(
  "@bsky-affirmative-bot/database"
);
const { and, isNotNull, sql } = await import("drizzle-orm");
const { suggestableEmoji } = await import("../src/services/emoji.js");
const { customEmojiEmbedText } = await import("../src/services/emojiSearchText.js");

const WORDS_JA = ["おめでとう", "ありがとう", "ごめんなさい", "がんばれ", "ねむい", "おつかれ", "かなしい", "怒り", "ねこ", "おはよう", "わかる", "草", "すごい", "かわいい", "おやすみ"];
const WORDS_EN = ["congratulations", "thank you", "sorry", "good luck", "sleepy", "good job", "sad", "angry", "cat", "good morning", "I agree", "lol", "amazing", "cute", "good night"];
const TEXTS_JA = [
  "今日やっと資格試験に合格しました！半年がんばってよかった",
  "朝からずっと会議で、もうへとへと。帰って寝たい",
  "うちの猫が箱に入ったまま寝てて、かわいすぎる",
  "締め切りに間に合わなかった…本当に申し訳ない",
  "新しいゲームを買ったので週末はずっと遊ぶ予定！",
  "手伝ってくれて本当にありがとう、助かりました",
  "電車が止まって1時間も待たされて、さすがにイライラする",
  "明日は大事なプレゼン。緊張するけどがんばるぞ",
  "おはようございます、今日もいい天気ですね",
  "それめっちゃわかる、自分も同じこと思ってた",
];
const TEXTS_EN = [
  "I finally passed my certification exam today! Six months of studying paid off",
  "Back-to-back meetings since morning. I'm exhausted and just want to sleep",
  "My cat fell asleep inside a cardboard box and it's way too cute",
  "I missed the deadline... I'm really sorry about that",
  "Just bought a new game, so I'm going to play all weekend!",
  "Thank you so much for helping me, it really saved me",
  "The train stopped and I had to wait an hour. So annoying",
  "Big presentation tomorrow. Nervous but I'll do my best",
  "Good morning everyone, lovely weather today",
  "That's so relatable, I was thinking the exact same thing",
];

const [mode] = await client`show default_transaction_read_only`;
if (mode?.default_transaction_read_only !== "on") throw new Error("読み取り専用の接続になっていません");

const rows = await db
  .select({
    uri: nagiEmojis.uri,
    cid: nagiEmojis.cid,
    name: nagiEmojis.name,
    alt: nagiEmojis.alt,
    searchText: nagiEmojis.searchText,
    explanationCid: nagiEmojis.explanationCid,
    explanationShortJa: nagiEmojis.explanationShortJa,
    explanationShortEn: nagiEmojis.explanationShortEn,
    // pgvector は '[...]' の文字列で返る。
    embedding: sql<string>`${nagiEmojis.embedding}::text`,
  })
  .from(nagiEmojis)
  .where(and(suggestableEmoji, isNotNull(nagiEmojis.embedding)));
const explained = rows.filter((row) => row.explanationCid === row.cid && row.explanationShortJa && row.explanationShortEn);
console.log(`emojis=${rows.length} explained=${explained.length}`);

const before = new Map(rows.map((row) => [row.uri, JSON.parse(row.embedding) as number[]]));
const after = new Map(before);
const texts = explained.map((row) => customEmojiEmbedText(row));
const vectors = await generateEmbeddings(texts);
explained.forEach((row, i) => {
  const vector = vectors[i];
  if (!vector) throw new Error(`埋め込みに失敗しました: ${row.name}`);
  after.set(row.uri, vector);
});

const cosineDistance = (a: number[], b: number[]) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return 1 - dot / Math.sqrt(na * nb);
};
const names = new Map(rows.map((row) => [row.uri, row.name]));
const top = (query: number[], docs: Map<string, number[]>, k = 10) =>
  [...docs]
    .map(([uri, vector]) => ({ name: names.get(uri)!, distance: Number(cosineDistance(query, vector).toFixed(3)) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, k);

const wordPrefix = embeddingProfile().emojiQueryPrefix;
const embedQuery = async (prefix: string, text: string) => {
  const vector = await generateEmbedding(`${prefix}${text}`);
  if (!vector) throw new Error("クエリの埋め込みに失敗しました");
  return vector;
};

const results: Record<string, unknown>[] = [];
for (const [kind, queries] of [["word-ja", WORDS_JA], ["word-en", WORDS_EN]] as const) {
  for (const q of queries) {
    const vector = await embedQuery(wordPrefix, q);
    results.push({ kind, q, before: top(vector, before), after: top(vector, after) });
  }
}
for (const [kind, queries] of [["text-ja", TEXTS_JA], ["text-en", TEXTS_EN]] as const) {
  for (const q of queries) {
    const vector = await embedQuery(wordPrefix, q);
    results.push({ kind, q, before: top(vector, before), after: top(vector, after) });
  }
}
for (const result of results) {
  console.log(`\n[${result.kind}] ${result.q}`);
  for (const [label, hits] of Object.entries(result)) {
    if (!Array.isArray(hits)) continue;
    console.log(`  ${label.padEnd(16)} ${hits.slice(0, 6).map((h) => `${h.name} ${h.distance}`).join("  ")}`);
  }
}
if (output) writeFileSync(output, `${JSON.stringify({ emojis: rows.length, explained: explained.length, results }, null, 2)}\n`);
await client.end();
