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
process.env.OLLAMA_BASE_URL = "http://ollama.test/v1";
process.env.OLLAMA_MODEL = "test-model";
process.env.SEARXNG_BASE_URL = "http://gateway.test";
process.env.NAGI_EMOJI_EXPLAIN_DAILY_SEARCHES = "100";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { getEmojiExplanations, getEmojiGuide, parseGuideLimit } = await import(
  "../src/services/emojiExplanations.js"
);
const { EMOJI_REJECTED_LABEL } = await import("../src/services/emoji.js");
const { explainPendingEmojis } = await import("../src/ingest/emojiExplainWorker.js");
const review = await import("../src/services/emojiExplanationReview.js");

type Versions = { short: { ja: string; en: string }; long: { ja: string; en: string } };
const GOOD: Versions = {
  short: {
    ja: "うれしい気持ちを伝えたいときに使う絵文字だよ。",
    en: '"Ureshii" means "happy." Use it when something makes you smile.',
  },
  long: {
    ja: "うれしい気持ちを伝えたいときに使う絵文字だよ。わたしもいっしょに喜んじゃう！",
    en: '"Ureshii" means "happy." Use it when something makes you smile. I\'m so happy with you!',
  },
};
/** Ollama と検索 gateway の呼び出しを記録し、決まった答えを返す。 */
let ollamaPrompts: string[] = [];
let webQueries: string[] = [];
let searchReply: "ok" | "fail" | "quota" = "ok";
/** 書く段の答え。既定は普通の解説。 */
let writeReply: Versions = GOOD;
/**
 * :trap_card: で実際に書かれた、確認に回すべき解説（この試験の元ネタは「なし」なので、由来の言い方は外した）。
 */
const HELD: Versions = {
  short: {
    ja: "海外の掲示板で使われるネットスラングで、人をからかうときに使うよ。",
    en: "This is internet slang from anime forums, used to tease someone.",
  },
  long: {
    ja: "海外の掲示板で使われるネットスラングだよ。女の子のように見える男の子のことを指すときに使うんだ。",
    en: "This is internet slang used on anime forums. It is used to describe a boy who looks like a girl.",
  },
};
const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin === "http://gateway.test") {
    assert.equal(new Headers(init.headers).get("X-Search-Source"), "emoji-explain");
    if (url.pathname.startsWith("/wikipedia/")) return Response.json({ query: { search: [] } });
    webQueries.push(url.searchParams.get("q") ?? "");
    // 既定の順（tavily → exa）ではなく、比較で間違いの無かった Exa を先に頼む。
    assert.equal(url.searchParams.get("engines"), "exa,tavily");
    if (searchReply === "fail") return new Response("down", { status: 502 });
    if (searchReply === "quota") return new Response("quota", { status: 429 });
    return Response.json({
      results: [
        { title: "うれしい", url: "https://dic.nicovideo.jp/a/ureshii", content: "うれしいは喜びを表す言葉。" },
      ],
    });
  }
  assert.equal(String(input), "http://ollama.test/api/chat");
  const body = JSON.parse(String(init.body));
  ollamaPrompts.push(body.messages.at(-1).content);
  const fields = Object.keys(body.format?.properties ?? {});
  const content = fields.includes("phrase")
    ? { phrase: "うれしい", kana: "うれしい" }
    : fields.includes("has_origin")
      ? { has_origin: false, candidates: [], origin_ja: "", origin_en: "", kind_ja: "", kind_en: "",
          works: [], people: [], evidence: [] }
      : body.messages[0].content.includes("短い解説")
        ? { ja_origin: writeReply.short.ja, ja_usage: "", en_origin: writeReply.short.en, en_usage: "" }
        : writeReply.long;
  return Response.json({ message: { content: JSON.stringify(content) } });
});

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [database.nagiEmojis, database.nagiOperatorActions]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((column) => `${quote(column.name)} ${column.getSQLType()}${column.primary ? " primary key" : ""}`)
        .join(", ")})`,
    );
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.operator_actions`;
  ollamaPrompts = [];
  webQueries = [];
  searchReply = "ok";
  writeReply = GOOD;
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
    adultOnly?: boolean;
    /** null は判定待ち。既定は判定済み（allow）。 */
    moderationVersion?: string | null;
    moderationLabels?: string[];
    /** 既定は今の画像について読み取り済み。 */
    searchTextCid?: string | null;
    explanation?: { cid?: string };
    indexedAt?: string;
  } = {},
) {
  const did = opts.did ?? "did:plc:alice";
  const uri = `at://${did}/blue.moji.collection.item/${name}-${++seq}`;
  // 資産は bytes にして、ワーカーが PDS へ取りに行かないようにする（壊れた画像なので名前と読み取りだけで書く）。
  const formats = { version: 1, asset: { kind: "bytes", value: Buffer.from("x").toString("base64"), mediaType: "image/png" } };
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     search_text, search_text_cid, explanation_short_ja, explanation_short_en, explanation_long_ja,
     explanation_long_en, explanation_cid)
    values (${uri}, 'cid', ${did}, ${`:${name}:`}, ${JSON.stringify(formats)}::jsonb, ${opts.adultOnly ?? false},
      ${opts.moderationLabels ?? []},
      ${opts.moderationVersion === undefined ? "test-rule" : opts.moderationVersion},
      '2026-10-01T00:00:00Z', ${opts.indexedAt ?? "2026-10-01T00:00:00Z"},
      ${"うれしい\n笑顔の猫\n喜び"}, ${opts.searchTextCid === undefined ? "cid" : opts.searchTextCid},
      ${opts.explanation ? `${name}の短い解説` : null}, ${opts.explanation ? `${name} short` : null},
      ${opts.explanation ? `${name}の解説` : null}, ${opts.explanation ? `${name} explanation` : null},
      ${opts.explanation ? (opts.explanation.cid ?? "cid") : null})`;
  return uri;
}

test("解説は判定 allow で、今の画像について書いた絵文字だけ返す（API-17・API-19）", { skip: !testUrl }, async () => {
  const allow = await emoji("allow", { explanation: {} });
  const noExplanation = await emoji("plain");
  const stale = await emoji("stale", { explanation: { cid: "old-cid" } });
  const pending = await emoji("pending", { moderationVersion: null, explanation: {} });
  const legacy = await emoji("legacy", { moderationVersion: "legacy", explanation: {} });
  const labeled = await emoji("labeled", { moderationLabels: ["sexual"], explanation: {} });
  const rejected = await emoji("rejected", { moderationLabels: [EMOJI_REJECTED_LABEL], explanation: {} });
  const adult = await emoji("adult", { adultOnly: true, explanation: {} });
  const hidden = await emoji("hidden", { explanation: {} });
  const hiddenAuthor = await emoji("byhidden", { did: "did:plc:hidden", explanation: {} });
  await client`insert into nagi.operator_actions (target_type, target_key) values
    ('emoji', ${hidden}), ('emoji_author', 'did:plc:hidden')`;

  const { explanations } = await getEmojiExplanations([
    allow,
    noExplanation,
    stale,
    pending,
    legacy,
    labeled,
    rejected,
    adult,
    hidden,
    hiddenAuthor,
  ]);
  assert.deepEqual(explanations, [
    { uri: allow, short: { ja: "allowの短い解説", en: "allow short" }, long: { ja: "allowの解説", en: "allow explanation" } },
  ]);
});

test("解説の照会は Bluemoji の URI を1〜50件だけ受け付ける", { skip: !testUrl }, async () => {
  await assert.rejects(getEmojiExplanations([]), /1-50/);
  await assert.rejects(
    getEmojiExplanations(Array.from({ length: 51 }, (_, i) => `at://did:plc:a/blue.moji.collection.item/${i}`)),
    /1-50/,
  );
  await assert.rejects(getEmojiExplanations(["at://did:plc:a/app.bsky.feed.post/1"]), /Invalid/);
});

test("えもじずかんは allow だけを、解説ありを先に無作為で返し、回数や順位を持たない（#481）", { skip: !testUrl }, async () => {
  const explained = [];
  for (let i = 0; i < 4; i++) explained.push(await emoji(`ex${i}`, { explanation: {} }));
  const plain = await emoji("plain");
  await emoji("pending", { moderationVersion: null, explanation: {} });
  await emoji("labeled", { moderationLabels: ["sexual"], explanation: {} });
  const hidden = await emoji("hidden", { explanation: {} });
  await client`insert into nagi.operator_actions (target_type, target_key) values ('emoji', ${hidden})`;

  const all = await getEmojiGuide(30);
  assert.deepEqual(
    all.emojis.map((item) => item.emoji.uri).sort(),
    [...explained, plain].sort(),
  );
  // 解説のある絵文字が先、足りない分を解説なしで埋める。
  assert.deepEqual(
    all.emojis.map((item) => Boolean(item.explanation)),
    [true, true, true, true, false],
  );
  for (const item of all.emojis) {
    assert.deepEqual(Object.keys(item).sort(), item.explanation ? ["emoji", "explanation"] : ["emoji"]);
    assert.equal("count" in item.emoji, false);
  }
  const few = await getEmojiGuide(2);
  assert.equal(few.emojis.length, 2);
  assert.ok(few.emojis.every((item) => item.explanation));

  // 無作為に選ぶ（何度か引けば並びが変わる）。
  const orders = new Set<string>();
  for (let i = 0; i < 20; i++)
    orders.add((await getEmojiGuide(4)).emojis.map((item) => item.emoji.uri).join(","));
  assert.ok(orders.size > 1);
});

test("ずかんの件数は既定30・上限60", () => {
  assert.equal(parseGuideLimit(undefined), 30);
  assert.equal(parseGuideLimit("12"), 12);
  for (const bad of ["0", "61", "abc", "1.5"]) assert.throws(() => parseGuideLimit(bad), /1-60/);
});

test("ワーカーは allow で読み取り済みの絵文字にだけ、検索の根拠を添えて1件ずつ解説を書く", { skip: !testUrl }, async () => {
  const fresh = await emoji("fresh", { indexedAt: "2026-12-01T00:00:00Z" });
  const replaced = await emoji("replaced", { explanation: { cid: "old-cid" } });
  await emoji("done", { explanation: {} });
  await emoji("uncaptioned", { searchTextCid: null });
  await emoji("pending", { moderationVersion: null });
  await emoji("labeled", { moderationLabels: ["sexual"] });
  await emoji("adult", { adultOnly: true });
  const hidden = await emoji("hidden");
  await client`insert into nagi.operator_actions (target_type, target_key) values ('emoji', ${hidden})`;

  assert.equal(await explainPendingEmojis(), 1);
  assert.equal(await explainPendingEmojis(), 1);
  assert.equal(await explainPendingEmojis(), 0);
  const rows = await client`select uri, explanation_sources, explanation_searches
    from nagi.emojis where explanation_cid = cid and explanation_long_ja = ${GOOD.long.ja} and explanation_short_ja = ${GOOD.short.ja} order by uri`;
  assert.deepEqual(rows.map((row) => row.uri).sort(), [fresh, replaced].sort());
  // 検索に出すのは絵文字の言葉だけ。根拠の URL を残し、検索の回数を数える。
  assert.deepEqual(webQueries, ["うれしい 元ネタ", "うれしい 元ネタ"]);
  for (const row of rows) {
    assert.equal(row.explanation_searches, 1);
    assert.equal(row.explanation_sources.webSearches, 1);
    assert.equal(row.explanation_sources.evidence[0].domain, "dic.nicovideo.jp");
  }
  // 読み取り（search_text）を材料に渡す。
  assert.ok(ollamaPrompts.some((prompt) => /画像の文字: うれしい/.test(prompt)));
});

test("検索に失敗したら保存せず、使った回数だけは数え、累計の上限で止まる", { skip: !testUrl }, async () => {
  const target = await emoji("target");
  searchReply = "fail";
  assert.equal(await explainPendingEmojis(), 0);
  const [failed] = await client`select explanation_long_ja, explanation_searches from nagi.emojis where uri = ${target}`;
  assert.equal(failed.explanation_long_ja, null);
  assert.equal(failed.explanation_searches, 1);

  // 累計の上限に届いていたら検索しない。
  searchReply = "ok";
  process.env.NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES = "2";
  webQueries = [];
  try {
    assert.equal(await explainPendingEmojis(), 0);
    assert.deepEqual(webQueries, []);
  } finally {
    delete process.env.NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES;
  }

  // 絵文字ごとの上限（6回）に届いたものは拾わない。
  await client`update nagi.emojis set explanation_searches = 5 where uri = ${target}`;
  assert.equal(await explainPendingEmojis(), 0);
  assert.deepEqual(webQueries, []);
});

test("性別・容姿などに関わる解説は公開せず確認待ちにし、同じ画像では作り直さない", { skip: !testUrl }, async () => {
  const uri = await emoji("trap");
  writeReply = HELD;
  assert.equal(await explainPendingEmojis(), 0);
  const [row] = await client`select explanation_short_ja, explanation_long_ja, explanation_cid, explanation_review, explanation_searches
    from nagi.emojis where uri = ${uri}`;
  // 長い版だけが当たっても、短い版も出さない。
  assert.equal(row.explanation_short_ja, null);
  assert.equal(row.explanation_long_ja, null);
  assert.equal(row.explanation_cid, null);
  assert.equal(row.explanation_review.status, "pending");
  assert.equal(row.explanation_review.cid, "cid");
  assert.deepEqual(row.explanation_review.long, HELD.long);
  assert.deepEqual(row.explanation_review.short, HELD.short);
  assert.match(row.explanation_review.reasons.join("\n"), /解説（日本語）に性別・性的指向に関わる語「女の子のように見える男の子」/);
  assert.equal(row.explanation_searches, 1);
  // API・ずかんには出ない。
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  assert.equal((await getEmojiGuide(10)).emojis.find((item) => item.emoji.uri === uri)?.explanation, undefined);
  // 確認待ちのあいだは拾わず、検索も使わない。
  webQueries = [];
  writeReply = GOOD;
  assert.equal(await explainPendingEmojis(), 0);
  assert.deepEqual(webQueries, []);
  // 運営の一覧に、理由付きで出る。
  const [held] = await review.listHeldExplanations();
  assert.equal(held.uri, uri);
  assert.equal(held.stale, false);
  assert.ok(held.reasons.length > 0);
});

test("確認待ちの承認で公開し、却下では解説なしのまま作り直さない", { skip: !testUrl }, async () => {
  writeReply = HELD;
  const approved = await emoji("approve-me");
  await explainPendingEmojis();
  const rejected = await emoji("reject-me", { indexedAt: "2026-09-01T00:00:00Z" });
  await explainPendingEmojis();
  writeReply = GOOD;

  assert.equal(await review.approveHeldExplanation(approved), "done");
  assert.deepEqual((await getEmojiExplanations([approved])).explanations, [
    { uri: approved, ...HELD },
  ]);
  const [sources] = await client`select explanation_sources from nagi.emojis where uri = ${approved}`;
  assert.equal(sources.explanation_sources.webSearches, 1);

  assert.equal(await review.rejectHeldExplanation(rejected), "done");
  webQueries = [];
  assert.equal(await explainPendingEmojis(), 0);
  assert.deepEqual(webQueries, []);
  assert.deepEqual((await getEmojiExplanations([rejected])).explanations, []);
  // 決めたものは確認待ちの一覧から消え、--all では残る。
  assert.deepEqual(await review.listHeldExplanations(), []);
  const all = await review.listHeldExplanations(["pending", "rejected", "regenerate", "approved"]);
  assert.deepEqual(all.map((item) => item.status).sort(), ["approved", "rejected"]);
  // 二度は決められない。
  assert.equal(await review.approveHeldExplanation(rejected), "not-pending");
  assert.equal(await review.rejectHeldExplanation("at://did:plc:none/blue.moji.collection.item/x"), "not-found");
});

test("作り直しを選んだら、絵文字ごとの上限を足してもう一度書く", { skip: !testUrl }, async () => {
  const uri = await emoji("regen");
  writeReply = HELD;
  await explainPendingEmojis();
  // 絵文字ごとの上限（6回）に近くても、作り直しの分は使える。
  await client`update nagi.emojis set explanation_searches = 5 where uri = ${uri}`;
  assert.equal(await review.regenerateHeldExplanation(uri), "done");
  writeReply = GOOD;
  webQueries = [];
  assert.equal(await explainPendingEmojis(), 1);
  assert.equal(webQueries.length, 1);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [{ uri, ...GOOD }]);
});

test("画像が差し替わったら、確認待ちでも新しい画像として書き直し、古い解説は承認できない", { skip: !testUrl }, async () => {
  const uri = await emoji("replaced-image");
  writeReply = HELD;
  await explainPendingEmojis();
  await client`update nagi.emojis set cid = 'cid-2', search_text_cid = 'cid-2' where uri = ${uri}`;
  const [held] = await review.listHeldExplanations();
  assert.equal(held.stale, true);
  assert.equal(await review.approveHeldExplanation(uri), "stale");
  writeReply = GOOD;
  assert.equal(await explainPendingEmojis(), 1);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [{ uri, ...GOOD }]);
});
