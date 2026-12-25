import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_EMOJI_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_emoji_test";
}
// 較正値（emojiTextDistMax 0.56 / emojiTextRelMargin 0.08）を固定するため、モデルを明示する。
process.env.OLLAMA_EMBED_MODEL = "qwen3-embedding:0.6b";
process.env.OLLAMA_EMBED_BASE_URL = "http://embed.test/v1";
process.env.NAGI_EMOJI_SUGGEST_LIMIT_PER_MINUTE = "100";
process.env.NAGI_APPVIEW_API_INSTANCES = "1";
// 埋め込みの失敗の試験の後で、ほかの試験まで止めない。
process.env.OLLAMA_EMBED_COOLDOWN_MS = "1";
process.env.NAGI_APPVIEW_DID ??= "did:web:localhost";
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { markAuthorActive, markAuthorInactive } = await import("./emojiAuthorActivity.js");
const { suggestAssistEmoji, suggestBotMonologueEmojis, suggestEmojis } = await import("../src/services/emojiSuggest.js");
const { searchEmojisSemantic } = await import("../src/services/emoji.js");
const { embedPendingBatch } = await import("../src/ingest/embeddingWorker.js");
const { CUSTOM_EMOJI_EMBED_VERSION } = await import("../src/services/emojiSearchText.js");
const { clearAgeAssuranceCache } = await import("../src/services/ageAssurance.js");
const { createPublicApp } = await import("../src/app.js");

const DIMENSIONS = 1024;
/** e0 との cosine 距離が distance になる単位ベクトル（e0 と e1 の平面上）。 */
function vectorAt(distance: number): number[] {
  const cos = 1 - distance;
  const vector = new Array(DIMENSIONS).fill(0);
  vector[0] = cos;
  vector[1] = Math.sqrt(1 - cos * cos);
  return vector;
}
const literal = (vector: number[]) => `[${vector.join(",")}]`;

/** 埋め込みの問い合わせ。送られた文を記録し、クエリにも文書にも e0 を返す。 */
let embedInputs: string[] = [];
let embedAvailable = true;
let embedDelay: Promise<void> | undefined;
/** 文書の埋め込みを返す前に走らせる（作り直しの最中に解説が変わる場合を作る）。 */
let duringEmbed: (() => Promise<void>) | undefined;
const realFetch = globalThis.fetch;
const fetchMock = mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
  if (!String(url).startsWith("http://embed.test/")) return realFetch(url, init);
  const { input } = JSON.parse(String(init.body));
  const inputs: string[] = Array.isArray(input) ? input : [input];
  embedInputs.push(...inputs);
  if (embedDelay) await embedDelay;
  if (duringEmbed) await duringEmbed();
  if (!embedAvailable) throw new Error("offline");
  return Response.json({ data: inputs.map(() => ({ embedding: vectorAt(0) })) });
});

const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  await client`create schema if not exists nagi`;
  await client`drop table if exists nagi.mutes`;
  await client`drop type if exists nagi.mute_subject_type`;
  await client`create type nagi.mute_subject_type as enum ('actor', 'channel', 'tag', 'post', 'reaction', 'emoji')`;
  await client`create table nagi.mutes (muter_did text not null, subject_type nagi.mute_subject_type not null,
    subject text not null, created_at timestamptz not null default now(), primary key (muter_did, subject_type, subject))`;
  // おたすけの ON/OFF（#405）。本番と同じ主キーで作る（切り替えが on conflict で頼る）。
  await client`create schema if not exists affirmative_bot`;
  await client`drop table if exists affirmative_bot.feature_opt_outs`;
  await client`create table affirmative_bot.feature_opt_outs (did text not null, feature text not null,
    created_at timestamptz not null default now(), primary key (did, feature))`;
  for (const table of [
    database.nagiEmojis,
    database.nagiUnicodeEmojis,
    database.nagiOperatorActions,
    database.nagiPosts,
    // 候補（listedEmoji、#426）は作者の活動を投稿とリアクションで見る。
    database.nagiReactions,
    database.nagiActors,
    database.nagiAgeAssurance,
  ]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)} cascade`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map(
          (column) =>
            `${quote(column.name)} ${column.getSQLType()}${column.primary ? " primary key" : ""}${
              column.hasDefault && column.default !== undefined && typeof column.default !== "object"
                ? ` default ${typeof column.default === "string" ? `'${column.default}'` : column.default}`
                : ""
            }`,
        )
        .join(", ")})`,
    );
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.unicode_emojis, nagi.operator_actions, nagi.posts, nagi.actors, nagi.age_assurance, nagi.mutes, affirmative_bot.feature_opt_outs`;
  // 呼ぶ人は成人（導入前からの利用者）。未成年の扱いは個別の試験で外す。
  for (const did of [ALICE, BOB])
    await client`insert into nagi.age_assurance (did, source) values (${did}, 'legacy')`;
  clearAgeAssuranceCache();
  embedInputs = [];
  embedAvailable = true;
  embedDelay = undefined;
  duringEmbed = undefined;
});
after(async () => {
  fetchMock.mock.restore();
  await client.end();
});

let seq = 0;
async function emoji(
  name: string,
  opts: {
    did?: string;
    distance?: number;
    explanation?: { ja: string; en: string; cid?: string; long?: boolean };
    moderationLabels?: string[];
    embeddingVersion?: number | null;
  } = {},
) {
  const did = opts.did ?? ALICE;
  const uri = `at://${did}/blue.moji.collection.item/${name.replaceAll(":", "")}-${++seq}`;
  const formats = { version: 1, asset: { kind: "blob", value: "bafkrei", mediaType: "image/png" } };
  const e = opts.explanation;
  const long = e && e.long !== false;
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     search_text, search_text_cid, embedding, embedding_version,
     explanation_short_ja, explanation_short_en, explanation_long_ja, explanation_long_en, explanation_cid)
    values (${uri}, 'cid', ${did}, ${name}, ${JSON.stringify(formats)}::jsonb, false,
      ${opts.moderationLabels ?? []}, 'test-rule', '2026-10-01T00:00:00Z', ${`2026-10-01T00:00:${String(seq % 60).padStart(2, "0")}Z`},
      ${`${name}の文字`}, 'cid',
      ${opts.distance === undefined ? null : literal(vectorAt(opts.distance))}::vector,
      ${opts.embeddingVersion === undefined ? CUSTOM_EMOJI_EMBED_VERSION : opts.embeddingVersion},
      ${e?.ja ?? null}, ${e?.en ?? null}, ${long ? `${e!.ja}（長い）` : null}, ${long ? `${e!.en} (long)` : null},
      ${e ? (e.cid ?? "cid") : null})`;
  await markAuthorActive(client, did);
  return uri;
}
async function post(
  rkey: string,
  text: string,
  opts: { did?: string; kossori?: boolean; deleted?: boolean; article?: boolean; labels?: string[] } = {},
) {
  const did = opts.did ?? BOB;
  const uri = `at://${did}/com.suibari.nagi.post/${rkey}`;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_json, moderation_labels, moderation_version, self_labels, kossori,
     record_created_at, indexed_at, deleted_at)
    values (${uri}, 'cid', ${rkey}, ${did}, ${text},
      ${JSON.stringify({ text, ...(opts.article ? { article: true } : {}) })}::jsonb,
      ${opts.labels ?? []}, 'test-rule', ${[]}, ${opts.kossori ?? false},
      now(), now(), ${opts.deleted ? new Date().toISOString() : null}::timestamptz)`;
  return uri;
}
const names = (result: { emojis: { emoji: { name: string } }[] }) => result.emojis.map((s) => s.emoji.name);
/** クエリとして埋め込んだ文（接頭辞の後ろ）。 */
const queries = () => embedInputs.map((input) => input.slice(input.indexOf("Query: ") + 7));

test("文章から、近い順にしきい値の内側の絵文字を、解説の短い版（日英）を添えて返す", { skip: !testUrl }, async () => {
  await emoji(":omedetou:", { distance: 0.4, explanation: { ja: "お祝いの言葉だよ。", en: "A word of congratulations." } });
  await emoji(":kita:", { distance: 0.45 });
  await emoji(":half:", { distance: 0.42, explanation: { ja: "長い版が無い", en: "no long", long: false } });
  await emoji(":stale:", { distance: 0.43, explanation: { ja: "古い画像の解説", en: "old", cid: "old-cid" } });
  await emoji(":edge:", { distance: 0.49 }); // 最良 0.40 + 0.08 を超える
  await emoji(":far:", { distance: 0.6 });
  await emoji(":labeled:", { distance: 0.41, moderationLabels: ["sexual"] });
  const result = await suggestEmojis(ALICE, { text: "I finally passed the exam!" });
  assert.deepEqual(names(result), [":omedetou:", ":half:", ":stale:", ":kita:"]);
  assert.deepEqual(result.emojis[0].explanation, { ja: "お祝いの言葉だよ。", en: "A word of congratulations." });
  // 4列が揃わない解説・古い画像の解説は添えない。
  assert.deepEqual(result.emojis.slice(1).map((s) => s.explanation), [undefined, undefined, undefined]);
  // 距離・順位・回数は返さない。
  assert.deepEqual(Object.keys(result.emojis[0]).sort(), ["emoji", "explanation"]);
  assert.equal(result.unicode, undefined);
  assert.deepEqual(queries(), ["I finally passed the exam!"]);
});

test("文章は単語用より広いしきい値で切る（英文は遠くに出る）", { skip: !testUrl }, async () => {
  await emoji(":nekochan:", { distance: 0.54 });
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "My cat fell asleep in a box" })), [":nekochan:"]);
  // 単語のクエリ（0.52）では出ない。
  assert.deepEqual((await searchEmojisSemantic({ q: "zzz", limit: 10, includeUnicode: false })).emojis, []);
});

test("同じ名前の絵文字は近いほうを1つだけ返し、件数で打ち止める", { skip: !testUrl }, async () => {
  await emoji(":arigatou:", { distance: 0.4 });
  await emoji(":arigatou:", { distance: 0.41 });
  for (let i = 0; i < 5; i++) await emoji(`:thanks${i}:`, { distance: 0.42 + i / 1000 });
  const result = await suggestEmojis(ALICE, { text: "ありがとう", limit: 3 });
  assert.deepEqual(names(result), [":arigatou:", ":thanks0:", ":thanks1:"]);
});

test("includeUnicode のときだけ Unicode 絵文字も返す", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.4 });
  await client`insert into nagi.unicode_emojis
    (emoji, label_ja, label_en, labels, keywords, sort_order, embed_text, embedding, data_version)
    values ('🎉', 'クラッカー', 'party popper', 'クラッカー', 'クラッカー', 0, 'クラッカー', ${literal(vectorAt(0.45))}::vector, 't'),
      ('🐟', '魚', 'fish', '魚', '魚', 1, '魚', ${literal(vectorAt(0.7))}::vector, 't')`;
  const result = await suggestEmojis(ALICE, { text: "やった！", includeUnicode: true });
  assert.deepEqual(result.unicode, [{ emoji: "🎉", labelJa: "クラッカー", labelEn: "party popper" }]);
});

test("空の書きかけは埋め込まずに空で返す", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.1 });
  assert.deepEqual(await suggestEmojis(ALICE, { text: "  \n ", includeUnicode: true }), { emojis: [], unicode: [] });
  assert.deepEqual(embedInputs, []);
});

test("投稿の URI は AppView が本文を引き、見える投稿だけに答える", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.4 });
  const visible = await post("visible", "合格した！ https://example.com/result");
  assert.deepEqual(names(await suggestEmojis(ALICE, { uri: visible })), [":yatta:"]);
  assert.deepEqual(queries(), ["合格した！"]);

  const notFound = { status: 404, error: "not_found" };
  const secret = await post("secret", "こっそり", { kossori: true });
  await assert.rejects(suggestEmojis(ALICE, { uri: secret }), notFound);
  // 自分のこっそり投稿には答える。
  assert.deepEqual(names(await suggestEmojis(BOB, { uri: secret })), [":yatta:"]);
  const deleted = await post("deleted", "消した", { deleted: true });
  await assert.rejects(suggestEmojis(BOB, { uri: deleted }), notFound);
  await assert.rejects(suggestEmojis(BOB, { uri: `at://${BOB}/com.suibari.nagi.post/missing` }), notFound);
  // 運営が全体非表示にした投稿は、作者本人以外には答えない。
  const hidden = await post("hidden", "隠された");
  await client`insert into nagi.operator_actions (target_type, action, target_key) values ('post', 'hide', ${hidden})`;
  await assert.rejects(suggestEmojis(ALICE, { uri: hidden }), notFound);
  // 停止中の作者の投稿には答えない。
  const stopped = await post("stopped", "停止", { did: "did:plc:stopped" });
  await client`insert into nagi.actors (did, handle, status) values ('did:plc:stopped', 'stopped.test', 'takendown')`;
  await assert.rejects(suggestEmojis(ALICE, { uri: stopped }), notFound);
  // 未成年（年齢の申告が無い人）には成人向けの投稿に答えない。
  const adult = await post("adult", "成人向け", { labels: ["sexual"] });
  assert.deepEqual(names(await suggestEmojis(ALICE, { uri: adult })), [":yatta:"]);
  await client`delete from nagi.age_assurance where did = ${ALICE}`;
  clearAgeAssuranceCache();
  await assert.rejects(suggestEmojis(ALICE, { uri: adult }), notFound);
});

test("ブログはタイトルと冒頭だけを使う", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.4 });
  const blog = await post("blog", `# 合格の記録\n\n**半年**の勉強が実った。\n\n${"続き".repeat(500)}`, { article: true });
  await suggestEmojis(ALICE, { uri: blog });
  const [query] = queries();
  assert.ok(query.startsWith("合格の記録\n半年の勉強が実った。 続き"), query);
  assert.ok(query.length < 400, String(query.length));
});

test("埋め込みが取れなければ 503、同じ人の同時の呼び出しと枠を超えた呼び出しは 429", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.4 });
  embedAvailable = false;
  await assert.rejects(suggestEmojis("did:plc:offline", { text: "やった" }), { status: 503 });
  // 失敗で開いた cooldown（この試験では1ms）が明ける前に次を呼ぶと、実装どおり
  // 埋め込みを送らずに503になる。明けてから同時呼び出しの試験に入る。
  while (!database.isEmbeddingAvailable()) await new Promise((resolve) => setTimeout(resolve, 1));

  embedAvailable = true;
  let release!: () => void;
  embedDelay = new Promise((resolve) => (release = resolve));
  const first = suggestEmojis("did:plc:busy", { text: "やった" });
  await assert.rejects(suggestEmojis("did:plc:busy", { text: "やった" }), { status: 429 });
  release();
  await first;
  embedDelay = undefined;

  // 枠は NAGI_EMOJI_SUGGEST_LIMIT_PER_MINUTE（この試験では100回/分）。
  for (let i = 0; i < 100; i++) await suggestEmojis("did:plc:quota", { text: "やった" });
  await assert.rejects(suggestEmojis("did:plc:quota", { text: "やった" }), (error: any) => {
    assert.equal(error.status, 429);
    assert.ok(error.retryAfterSeconds >= 1);
    return true;
  });
});

test("認証なしの呼び出しは 401", { skip: !testUrl }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/xrpc/com.suibari.nagi.suggestEmojis`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "やった" }),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(embedInputs, []);
  } finally {
    server.close();
  }
});

test("版の古い埋め込みは、残したまま解説入りの文で作り直す（埋め込みの無い行が先）", { skip: !testUrl }, async () => {
  const stale = await emoji(":omedetou:", {
    distance: 0.3,
    embeddingVersion: null,
    explanation: { ja: "お祝いの言葉だよ。", en: "A word of congratulations." },
  });
  const missing = await emoji(":new:", { embeddingVersion: null });
  const current = await emoji(":done:", { distance: 0.3 });

  // 作り直す前も、前の埋め込みで意味検索に出る。
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "おめでとう" })), [":omedetou:", ":done:"]);
  embedInputs = [];

  assert.equal(await embedPendingBatch("emojis"), 2);
  assert.deepEqual(embedInputs, [
    "new\n:new:の文字",
    "omedetou\n:omedetou:の文字\nお祝いの言葉だよ。\nA word of congratulations.",
  ]);
  const rows = await client`select uri, embedding_version, (embedding <=> ${literal(vectorAt(0))}::vector) as d
    from nagi.emojis order by uri`;
  for (const row of rows) assert.equal(row.embedding_version, CUSTOM_EMOJI_EMBED_VERSION, row.uri);
  const distanceOf = (uri: string) => Number(rows.find((row) => row.uri === uri)!.d);
  assert.ok(distanceOf(stale) < 1e-6);
  assert.ok(distanceOf(missing) < 1e-6);
  // 版が今のものは作り直さない。
  assert.ok(Math.abs(distanceOf(current) - 0.3) < 1e-6);
  embedInputs = [];
  assert.equal(await embedPendingBatch("emojis"), 0);
  assert.deepEqual(embedInputs, []);
});

test("作り直している間に解説が変わったら書かず、次の回に新しい文で作り直す", { skip: !testUrl }, async () => {
  const uri = await emoji(":omedetou:", {
    distance: 0.3,
    embeddingVersion: null,
    explanation: { ja: "前の解説", en: "old" },
  });
  duringEmbed = async () => {
    duringEmbed = undefined;
    await client`update nagi.emojis set explanation_short_ja = '新しい解説', explanation_short_en = 'new' where uri = ${uri}`;
  };
  assert.equal(await embedPendingBatch("emojis"), 0);
  const [kept] = await client`select embedding_version, (embedding <=> ${literal(vectorAt(0))}::vector) as d
    from nagi.emojis where uri = ${uri}`;
  assert.equal(kept.embedding_version, null);
  assert.ok(Math.abs(Number(kept.d) - 0.3) < 1e-6);

  embedInputs = [];
  assert.equal(await embedPendingBatch("emojis"), 1);
  assert.deepEqual(embedInputs, ["omedetou\n:omedetou:の文字\n新しい解説\nnew"]);
});

test("おたすけの絵文字は、自信の高い（emojiAssistDistMax 0.48 より近い）1件だけを、解説を添えて返す", { skip: !testUrl }, async () => {
  await emoji(":sora:", { distance: 0.44, explanation: { ja: "空を見上げる気持ち。", en: "Looking up at the sky." } });
  await emoji(":kumo:", { distance: 0.45 });
  const result = await suggestAssistEmoji(ALICE, "帰り道の空がきれいだった");
  assert.equal(result?.emoji.name, ":sora:");
  assert.deepEqual(result?.explanation, { ja: "空を見上げる気持ち。", en: "Looking up at the sky." });
  assert.deepEqual(Object.keys(result!).sort(), ["emoji", "explanation"]);
  assert.deepEqual(queries(), ["帰り道の空がきれいだった"]);
});

test("おたすけの絵文字は、一覧の候補には入る距離でも自信が低ければ出さない", { skip: !testUrl }, async () => {
  await emoji(":nekochan:", { distance: 0.5 });
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "My cat fell asleep in a box" })), [":nekochan:"]);
  assert.equal(await suggestAssistEmoji(ALICE, "My cat fell asleep in a box"), undefined);
});

test("おたすけの絵文字は、本人がミュートした絵文字と、ミュートした相手の絵文字を飛ばす", { skip: !testUrl }, async () => {
  const muted = await emoji(":muted:", { distance: 0.4 });
  await emoji(":byMutedAuthor:", { did: BOB, distance: 0.41 });
  await emoji(":next:", { distance: 0.42 });
  await client`insert into nagi.mutes (muter_did, subject_type, subject)
    values (${ALICE}, 'emoji', ${muted}), (${ALICE}, 'actor', ${BOB})`;
  assert.equal((await suggestAssistEmoji(ALICE, "やった"))?.emoji.name, ":next:");
  // ミュートは本人だけのもの。ほかの人には出る。
  assert.equal((await suggestAssistEmoji(BOB, "やった"))?.emoji.name, ":muted:");
});

test("おたすけの絵文字は、空の書きかけ・埋め込みの失敗では探さずに出さない", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.4 });
  assert.equal(await suggestAssistEmoji(ALICE, "  \n "), undefined);
  assert.deepEqual(embedInputs, []);
  embedAvailable = false;
  assert.equal(await suggestAssistEmoji(ALICE, "やった"), undefined);
});

test("おたすけを止めている人には、埋め込まずに空を返す（#405）", { skip: !testUrl }, async () => {
  await emoji(":yatta:", { distance: 0.1, explanation: { ja: "やった！", en: "Yay!" } });
  await database.setBotFeatureEnabled(ALICE, "postAssist", false);
  assert.deepEqual(await suggestEmojis(ALICE, { text: "やった！", includeUnicode: true }), { emojis: [], unicode: [] });
  const visible = await post("assist-off", "やった！");
  assert.deepEqual(await suggestEmojis(ALICE, { uri: visible }), { emojis: [] });
  assert.deepEqual(embedInputs, []);
  // ほかの人には効かない。戻せばまた返す。
  assert.deepEqual(names(await suggestEmojis(BOB, { text: "やった！" })), [":yatta:"]);
  await database.setBotFeatureEnabled(ALICE, "postAssist", true);
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "やった！" })), [":yatta:"]);
});

test("直近に活動の無い作者の絵文字は、文章からの候補にもおたすけにも出さない（#426）", { skip: !testUrl }, async () => {
  await emoji(":omedetou:", { distance: 0.4, did: "did:plc:quiet", explanation: { ja: "お祝い", en: "congrats" } });
  await emoji(":kita:", { distance: 0.42 });
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "I finally passed the exam!" })), [":omedetou:", ":kita:"]);
  assert.equal((await suggestAssistEmoji(ALICE, "I finally passed the exam!"))?.emoji.name, ":omedetou:");
  await markAuthorInactive(client, "did:plc:quiet");
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "I finally passed the exam!" })), [":kita:"]);
  assert.notEqual((await suggestAssistEmoji(ALICE, "I finally passed the exam!"))?.emoji.name, ":omedetou:");
  await markAuthorActive(client, "did:plc:quiet", "back");
  assert.deepEqual(names(await suggestEmojis(ALICE, { text: "I finally passed the exam!" })), [":omedetou:", ":kita:"]);
});

const BOT = process.env.NAGI_BOT_DID!;
const explained = (ja: string) => ({ ja, en: `${ja} (en)` });

test("ひとりごとの候補は、解説のある一覧の絵文字だけを、名前・URI・解説で返す（#433）", { skip: !testUrl }, async () => {
  const good = await emoji(":nemui:", { distance: 0.4, explanation: explained("ねむいとき") });
  await emoji(":noExplanation:", { distance: 0.41 });
  await emoji(":labeled:", { distance: 0.41, moderationLabels: ["sexual"], explanation: explained("ラベル付き") });
  const adult = await emoji(":adult:", { distance: 0.41, explanation: explained("成人向け") });
  await client`update nagi.emojis set adult_only = true where uri = ${adult}`;
  const hidden = await emoji(":hidden:", { distance: 0.41, explanation: explained("全体非表示") });
  await client`insert into nagi.operator_actions (target_type, action, target_key) values ('emoji', 'hide', ${hidden})`;
  const pending = await emoji(":pending:", { distance: 0.41, explanation: explained("判定待ち") });
  await client`update nagi.emojis set moderation_version = null where uri = ${pending}`;
  const mutedEmoji = await emoji(":botMuted:", { distance: 0.42, explanation: explained("botたんがミュート") });
  await emoji(":byMutedAuthor:", { did: "did:plc:mutedauthor", distance: 0.42, explanation: explained("ミュートした作者") });
  await client`insert into nagi.mutes (muter_did, subject_type, subject)
    values (${BOT}, 'emoji', ${mutedEmoji}), (${BOT}, 'actor', 'did:plc:mutedauthor')`;
  // ほかの人のミュートは効かない。
  const aliceMuted = await emoji(":aliceMuted:", { distance: 0.43, explanation: explained("アリスがミュート") });
  await client`insert into nagi.mutes (muter_did, subject_type, subject) values (${ALICE}, 'emoji', ${aliceMuted})`;
  await emoji(":inactive:", { did: "did:plc:inactive", distance: 0.43, explanation: explained("活動の無い作者") });
  await markAuthorInactive(client, "did:plc:inactive");
  await emoji(":far:", { distance: 0.7, explanation: explained("遠い") });

  const result = await suggestBotMonologueEmojis("ねむい https://example.com/x");
  assert.deepEqual(result.map((c) => c.name), [":nemui:", ":aliceMuted:"]);
  assert.deepEqual(result[0], { name: ":nemui:", uri: good, explanation: explained("ねむいとき") });
  assert.deepEqual(queries(), ["ねむい"]);
});

test("ひとりごとの候補は、埋め込みが取れなければ空を返す", { skip: !testUrl }, async () => {
  await emoji(":nemui:", { distance: 0.4, explanation: explained("ねむいとき") });
  assert.deepEqual(await suggestBotMonologueEmojis("   "), []);
  assert.deepEqual(embedInputs, []);
  embedAvailable = false;
  assert.deepEqual(await suggestBotMonologueEmojis("ねむい"), []);
  while (!database.isEmbeddingAvailable()) await new Promise((resolve) => setTimeout(resolve, 1));
});
