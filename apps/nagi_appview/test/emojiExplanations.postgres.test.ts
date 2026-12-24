import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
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
process.env.OPENAI_API_KEY ??= "test-key";
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "true";
process.env.NAGI_MODERATION_DISCORD_WEBHOOK_URL = "https://discord.example/webhook";
process.env.DISCORD_BOT_INTERNAL_PORT = "3905";
// 公開 API の応答ヘッダーを確かめるため createPublicApp を読み込むと必要になる。
process.env.NAGI_BOT_DID ??= "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { markAuthorActive, markAuthorInactive } = await import("./emojiAuthorActivity.js");
const { getEmojiExplanations, getEmojiGuide, parseGuideLimits, emojiUsage, loadEmojiUsage, rankEmojiUsage,
  EMOJI_USAGE_REFRESH_MS } = await import("../src/services/emojiExplanations.js");
const { EMOJI_REJECTED_LABEL, getEmoji, searchEmojis } = await import("../src/services/emoji.js");
const { explainPendingEmojis } = await import("../src/ingest/emojiExplainWorker.js");
const review = await import("../src/services/emojiExplanationReview.js");
const explanationReports = await import("../src/services/emojiExplanationReports.js");
const reports = await import("../src/queries/reports.js");
const actions = await import("../src/services/emojiExplanationActions.js");
const { explanationVersion } = await import("../src/services/emojiExplanationVersion.js");
const { config } = await import("../src/config.js");
const { createPublicApp } = await import("../src/app.js");

type Text = { ja: string; en: string };
type Versions = { short: Text; long: Text };
/** 書く段の答え（部品）と、元ネタの文が無いときに組み立てられる解説。 */
type Written = { meaning: Text; usage: Text; comment: Text };
const assembled = ({ meaning, usage, comment }: Written): Versions => ({
  short: { ja: `${meaning.ja}${usage.ja}`, en: `${meaning.en} ${usage.en}` },
  long: { ja: `${meaning.ja}${usage.ja}${comment.ja}`, en: `${meaning.en} ${usage.en} ${comment.en}` },
});
const GOOD_PARTS: Written = {
  meaning: { ja: "喜びを表す言葉だよ。", en: "It is a word of joy." },
  usage: {
    ja: "うれしい気持ちを伝えたいときに使ってね。",
    en: '"Ureshii" means "happy." Use it when something makes you smile.',
  },
  comment: { ja: "わたしもいっしょに喜んじゃう！", en: "I'm so happy with you!" },
};
const GOOD = assembled(GOOD_PARTS);
/** Ollama と検索 gateway の呼び出しを記録し、決まった答えを返す。 */
let ollamaPrompts: string[] = [];
let webQueries: string[] = [];
/** discord_bot へ送った通知。 */
let notices: { content: string; embed: any; subject: any }[] = [];
let searchReply: "ok" | "fail" = "ok";
/** この回数を超えた Web 検索を 429 で断る。 */
let quotaAfter: number | undefined;
/** 検索語ごとの検索結果と、元ネタの特定の答え（既定は「うれしい」の辞典と、元ネタなし）。 */
let webResults: Record<string, { title: string; url: string; content: string }[]> = {};
let originReply: Record<string, unknown> = {};
/** 書く段の答え。既定は普通の部品。fail は Ollama の失敗。 */
let writeReply: Written | "fail" = GOOD_PARTS;
/**
 * :trap_card: で実際に書かれた、確認に回すべき解説（この試験の元ネタは「なし」なので、由来の言い方は外した）。
 */
const HELD_PARTS: Written = {
  meaning: { ja: "罠のことだよ。", en: "It means a trap." },
  usage: {
    ja: "海外の掲示板で使われるネットスラングで、人をからかうときに使うよ。",
    en: "This is internet slang from anime forums, used to tease someone.",
  },
  comment: {
    ja: "女の子のように見える男の子のことを指すときに使うんだ。",
    en: "It is used to describe a boy who looks like a girl.",
  },
};
const HELD = assembled(HELD_PARTS);
const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
  const url = new URL(String(input));
  if (url.pathname === "/moderation/notices") {
    const form = init.body as FormData;
    const payload = JSON.parse(String(form.get("payload_json")));
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    notices.push({
      content: payload.content,
      embed: payload.embeds[0],
      subject: JSON.parse(String(form.get("explanation_subject"))),
    });
    return new Response(null, { status: 204 });
  }
  if (url.origin === "http://gateway.test") {
    assert.equal(new Headers(init.headers).get("X-Search-Source"), "emoji-explain");
    if (url.pathname.startsWith("/wikipedia/")) return Response.json({ query: { search: [] } });
    webQueries.push(url.searchParams.get("q") ?? "");
    // 既定の順（tavily → exa）ではなく、比較で間違いの無かった Exa を先に頼む。
    assert.equal(url.searchParams.get("engines"), "exa,tavily");
    if (searchReply === "fail") return new Response("down", { status: 502 });
    if (quotaAfter !== undefined && webQueries.length > quotaAfter) return new Response("quota", { status: 429 });
    return Response.json({
      results: webResults[url.searchParams.get("q") ?? ""] ?? [
        { title: "うれしい", url: "https://dic.nicovideo.jp/a/ureshii", content: "うれしいは喜びを表す言葉。" },
      ],
    });
  }
  assert.equal(String(input), "http://ollama.test/api/chat");
  const body = JSON.parse(String(init.body));
  ollamaPrompts.push(body.messages.at(-1).content);
  const fields = Object.keys(body.format?.properties ?? {});
  if (fields.includes("usage_ja") && writeReply === "fail") return new Response("down", { status: 500 });
  const { meaning, usage, comment } = writeReply === "fail" ? GOOD_PARTS : writeReply;
  const content = fields.includes("phrase")
    ? { phrase: "うれしい", kana: "うれしい" }
    : fields.includes("has_origin")
      ? { has_origin: false, candidates: [], origin_ja: "", origin_en: "", kind_ja: "", kind_en: "",
          works: [], people: [], evidence: [], ...originReply }
      : { characters: [], meaning_ja: meaning.ja, meaning_en: meaning.en,
          usage_ja: usage.ja, usage_en: usage.en, comment_ja: comment.ja, comment_en: comment.en };
  return Response.json({ message: { content: JSON.stringify(content) } });
});

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [
    database.nagiEmojis,
    database.nagiOperatorActions,
    database.nagiReactions,
    // 解説を返す条件に作者のアカウント状態が入り（#384）、取り下げで公開の履歴に印を付ける。
    database.nagiActors,
    // 解説を含む応答（getEmojiCard）は作者の表示名を nagi.profiles から読む（#381）。
    // 以前は同じ DB を使う emojiCard.postgres.test.ts が残した表に頼っていて、
    // CI のシャード分割（#401）で別のジョブに分かれてから落ちていた。
    database.nagiProfiles,
    database.nagiEmojiExplanationHistory,
    // ずかんの一覧（listedEmoji、#426）は作者の活動（投稿・リアクション）を見る。
    database.nagiPosts,
  ]) {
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
  // 複合主キーと既定値が要るので、この表はマイグレーションの SQL で作る。
  await client.unsafe(`drop table if exists nagi.emoji_explanation_reports`);
  for (const file of ["0124_nagi_emoji_explanation_reports.sql", "0125_nagi_emoji_explanation_report_hint.sql"]) {
    const migration = readFileSync(
      new URL(`../../../packages/database/drizzle/${file}`, import.meta.url),
      "utf8",
    );
    for (const statement of migration.split("--> statement-breakpoint")) await client.unsafe(statement);
  }
});
beforeEach(async () => {
  // 使われ方の集計はプロセスに持つので、試験ごとに捨てる。
  emojiUsage.reset();
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.operator_actions, nagi.reactions, nagi.posts, nagi.emoji_explanation_reports, nagi.actors, nagi.profiles, nagi.emoji_explanation_history`;
  reports.resetReportRateLimit();
  ollamaPrompts = [];
  webQueries = [];
  notices = [];
  searchReply = "ok";
  writeReply = GOOD_PARTS;
  quotaAfter = undefined;
  webResults = {};
  originReply = {};
});
after(async () => {
  fetchMock.mock.restore();
  await client.end();
});

/** 埋め込みの次元の、中身の無いベクトル。 */
const ZERO_VECTOR = `[${Array.from({ length: Number(getTableConfig(database.nagiEmojis).columns.find((column) => column.name === "embedding")!.getSQLType().match(/\d+/)![0]) }, () => 0).join(",")}]`;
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
    createdAt?: string;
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
      ${opts.createdAt ?? "2026-10-01T00:00:00Z"}, ${opts.indexedAt ?? "2026-10-01T00:00:00Z"},
      ${"うれしい\n笑顔の猫\n喜び"}, ${opts.searchTextCid === undefined ? "cid" : opts.searchTextCid},
      ${opts.explanation ? `${name}の短い解説` : null}, ${opts.explanation ? `${name} short` : null},
      ${opts.explanation ? `${name}の解説` : null}, ${opts.explanation ? `${name} explanation` : null},
      ${opts.explanation ? (opts.explanation.cid ?? "cid") : null})`;
  await markAuthorActive(client, did);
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

/** fetch はこのファイルで差し替えているので、AppView へは node:http で問い合わせる。 */
function httpGet(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>(
    (resolve, reject) => {
      request(url, { headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      })
        .on("error", reject)
        .end();
    },
  );
}

test("解説を含む応答は毎回確かめさせ、解説が変わればすぐ新しい解説を返す（nagi_client #480）", { skip: !testUrl }, async () => {
  const uri = await emoji("revised", { explanation: {} });
  const server = createPublicApp().listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi`;
    const paths = [
      `getEmojiExplanations?uris=${encodeURIComponent(uri)}`,
      `getEmojiCard?uri=${encodeURIComponent(uri)}`,
      `getEmojiGuide?recentLimit=1&popularLimit=1`,
    ];
    const first = [];
    for (const path of paths) {
      const res = await httpGet(`${base}.${path}`);
      assert.equal(res.status, 200, path);
      // max-age で持たせると、解説が直ってもブラウザが最大5分古い解説を使い続けた。
      assert.equal(res.headers["cache-control"], "no-cache", path);
      assert.ok(res.headers.etag, path);
      assert.match(res.body, /revisedの短い解説/, path);
      first.push(res);
    }

    // 変わっていなければ 304 で、本文を送り直さない。
    const unchanged = await httpGet(`${base}.${paths[0]}`, { "if-none-match": String(first[0]!.headers.etag) });
    assert.equal(unchanged.status, 304);

    await client`update nagi.emojis set explanation_short_ja = '直した短い解説', explanation_long_ja = '直した解説'
      where uri = ${uri}`;
    for (const [i, path] of paths.entries()) {
      const res = await httpGet(`${base}.${path}`, { "if-none-match": String(first[i]!.headers.etag) });
      assert.equal(res.status, 200, path);
      assert.match(res.body, /直した短い解説/, path);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("解説の照会は Bluemoji の URI を1〜50件だけ受け付ける", { skip: !testUrl }, async () => {
  await assert.rejects(getEmojiExplanations([]), /1-50/);
  await assert.rejects(
    getEmojiExplanations(Array.from({ length: 51 }, (_, i) => `at://did:plc:a/blue.moji.collection.item/${i}`)),
    /1-50/,
  );
  await assert.rejects(getEmojiExplanations(["at://did:plc:a/app.bsky.feed.post/1"]), /Invalid/);
});

/** 何人かが、その絵文字でリアクションしたことにする。daysAgo は何日前に付けたか。 */
async function react(emojiUri: string, users: number, daysAgo = 1) {
  const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  for (let i = 0; i < users; i++)
    await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_uri, emoji_key, created_at, indexed_at)
      values (${`at://did:plc:r${i}/com.suibari.nagi.reaction/${++seq}`}, 'cid', ${`did:plc:r${i}`},
        ${`at://did:plc:author/com.suibari.nagi.post/${seq}`}, ':x:', ${emojiUri}, ${emojiUri}, ${at}, ${at})`;
}

test("ずかんの新着は allow だけを新しい順に、解説のある絵文字を先に選ぶ（#481）", { skip: !testUrl }, async () => {
  const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T00:00:00Z`;
  const old = await emoji("old", { explanation: {}, createdAt: day(1), indexedAt: day(1) });
  const plainNew = await emoji("plainnew", { createdAt: day(10), indexedAt: day(10) });
  const explainedA = await emoji("exa", { explanation: {}, createdAt: day(8), indexedAt: day(8) });
  const explainedB = await emoji("exb", { explanation: {}, createdAt: day(9), indexedAt: day(9) });
  // createdAt を未来にしても、取り込んだ時刻より新しくは扱わない。
  const future = await emoji("future", { explanation: {}, createdAt: "2030-01-01T00:00:00Z", indexedAt: day(2) });
  await emoji("pending", { moderationVersion: null, explanation: {}, createdAt: day(11), indexedAt: day(11) });
  await emoji("labeled", { moderationLabels: ["sexual"], explanation: {}, createdAt: day(11), indexedAt: day(11) });

  const two = await getEmojiGuide({ recent: 2, popular: 30 });
  assert.deepEqual(two.recent.map((item) => item.emoji.uri), [explainedB, explainedA]);
  // 解説のある絵文字が足りなければ、解説の無い絵文字で埋め、並びは新しい順のまま。
  const all = await getEmojiGuide({ recent: 6, popular: 30 });
  assert.deepEqual(all.recent.map((item) => item.emoji.uri), [plainNew, explainedB, explainedA, future, old]);
  assert.equal(all.recent[0]?.explanation, undefined);
  for (const item of all.recent) {
    assert.deepEqual(Object.keys(item).sort(), item.explanation ? ["emoji", "explanation"] : ["emoji"]);
    assert.equal("count" in item.emoji, false);
  }
});

test("ずかんのよく使われている絵文字は、直近に使った人の多い順に選んで無作為に並べ、回数を持たない（#481）", { skip: !testUrl }, async () => {
  const popular = [];
  for (let i = 0; i < 4; i++) {
    const uri = await emoji(`pop${i}`, { explanation: {} });
    await react(uri, 5 - i);
    popular.push(uri);
  }
  const rare = await emoji("rare");
  await react(rare, 1);
  const stale = await emoji("stale");
  await react(stale, 9, 200);
  const unused = await emoji("unused", { explanation: {} });
  const labeled = await emoji("labeled", { moderationLabels: ["sexual"] });
  await react(labeled, 9);
  const hidden = await emoji("hidden");
  await react(hidden, 9);
  await client`insert into nagi.operator_actions (target_type, target_key) values ('emoji', ${hidden})`;

  const top = await getEmojiGuide({ recent: 1, popular: 3 });
  // 新着に出した絵文字はよく使われている側に重ねない。
  const recentUri = top.recent[0]!.emoji.uri;
  const expected = [...popular, rare].filter((uri) => uri !== recentUri).slice(0, 3);
  assert.deepEqual(top.popular.map((item) => item.emoji.uri).sort(), expected.sort());
  const all = await getEmojiGuide({ recent: 1, popular: 30 });
  const uris = all.popular.map((item) => item.emoji.uri);
  // 90日より前だけに使われた・使われていない・判定や全体非表示で外れた絵文字は入れない。
  for (const excluded of [stale, unused, labeled, hidden]) assert.equal(uris.includes(excluded), false);
  for (const item of all.popular) {
    assert.deepEqual(Object.keys(item).sort(), item.explanation ? ["emoji", "explanation"] : ["emoji"]);
    assert.equal("count" in item.emoji, false);
  }
  // 並びは順位にしない（何度か引けば並びが変わる）。
  const orders = new Set<string>();
  for (let i = 0; i < 20; i++)
    orders.add((await getEmojiGuide({ recent: 1, popular: 30 })).popular.map((item) => item.emoji.uri).join(","));
  assert.ok(orders.size > 1);
});

test("集計は直近90日の絵文字ごとに使った人の数と回数を数え、絵文字でないリアクションは数えない", { skip: !testUrl }, async () => {
  const a = await emoji("a");
  const b = await emoji("b");
  await react(a, 3);
  await react(a, 2); // 同じ人がもう一度（別の投稿へ）付けた分は回数だけ増える。
  await react(b, 1);
  await react(b, 4, 120);
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_uri, emoji_key, created_at, indexed_at)
    values ('at://did:plc:u/com.suibari.nagi.reaction/unicode', 'cid', 'did:plc:u', 'at://did:plc:author/com.suibari.nagi.post/1',
      '👍', null, '👍', now(), now())`;
  const usage = await loadEmojiUsage();
  assert.deepEqual(
    usage.sort((x, y) => x.uri.localeCompare(y.uri)),
    [{ uri: a, users: 3, uses: 5 }, { uri: b, users: 1, uses: 1 }].sort((x, y) => x.uri.localeCompare(y.uri)),
  );
});

test("集計は持ち回し、期限内は数え直さず、期限後は前の結果で返してから裏で数え直す（#481）", { skip: !testUrl }, async () => {
  const t0 = Date.now();
  await emoji("newest", { createdAt: "2030-01-01T00:00:00Z", indexedAt: new Date(t0).toISOString() });
  const first = await emoji("first");
  await react(first, 2);
  assert.deepEqual((await getEmojiGuide({ recent: 1, popular: 30 }, t0)).popular.map((item) => item.emoji.uri), [first]);

  const later = await emoji("later");
  await react(later, 5);
  // 期限内は前の集計のまま（表示のたびには数えない）。
  const within = await getEmojiGuide({ recent: 1, popular: 30 }, t0 + EMOJI_USAGE_REFRESH_MS - 1);
  assert.deepEqual(within.popular.map((item) => item.emoji.uri), [first]);
  // 期限を過ぎた最初の呼び出しは、待たせずに前の集計で返す。
  const stale = await getEmojiGuide({ recent: 1, popular: 30 }, t0 + EMOJI_USAGE_REFRESH_MS);
  assert.deepEqual(stale.popular.map((item) => item.emoji.uri), [first]);
  await emojiUsage.settled();
  const fresh = await getEmojiGuide({ recent: 1, popular: 30 }, t0 + EMOJI_USAGE_REFRESH_MS + 1);
  assert.deepEqual(fresh.popular.map((item) => item.emoji.uri).sort(), [first, later].sort());
});

test("集計を持っていても、判定や全体非表示で外れた絵文字はすぐに出なくなる（#481）", { skip: !testUrl }, async () => {
  const t0 = Date.now();
  const kept = await emoji("kept");
  const hidden = await emoji("hidden");
  const relabeled = await emoji("relabeled");
  const byAuthor = await emoji("byauthor", { did: "did:plc:hiddenauthor" });
  for (const uri of [kept, hidden, relabeled, byAuthor]) await react(uri, 2);
  const before = await getEmojiGuide({ recent: 1, popular: 30 }, t0);
  assert.equal(before.recent.length + before.popular.length, 4);

  await client`insert into nagi.operator_actions (target_type, target_key) values
    ('emoji', ${hidden}), ('emoji_author', 'did:plc:hiddenauthor')`;
  await client`update nagi.emojis set moderation_labels = ${["sexual"]} where uri = ${relabeled}`;
  const after = await getEmojiGuide({ recent: 1, popular: 30 }, t0 + 1);
  assert.deepEqual([...after.recent, ...after.popular].map((item) => item.emoji.uri), [kept]);
});

test("よく使われている側は、出せない絵文字が上位に並んでいても件数まで埋める", { skip: !testUrl }, async () => {
  // 一度に確かめる候補（200件）より多い、出せない絵文字を上位に置く。
  for (let i = 0; i < 205; i++) await react(await emoji(`labeled${i}`, { moderationLabels: ["sexual"] }), 3);
  const visible = [];
  for (let i = 0; i < 3; i++) {
    const uri = await emoji(`visible${i}`);
    await react(uri, 1);
    visible.push(uri);
  }
  const guide = await getEmojiGuide({ recent: 1, popular: 2 });
  const recentUri = guide.recent[0]!.emoji.uri;
  assert.equal(guide.popular.length, 2);
  for (const item of guide.popular) {
    assert.ok(visible.includes(item.emoji.uri));
    assert.notEqual(item.emoji.uri, recentUri);
  }
});

test("よく使われている側は100件・120件まで、使った人の多い順に選んで返す（#481）", { skip: !testUrl }, async () => {
  await emoji("newest", { createdAt: "2030-01-01T00:00:00Z", indexedAt: "2030-01-01T00:00:00Z" });
  // 上位120件（3人・2人）と、その下の10件（1人）。境目が 100件・120件になるように人数を分ける。
  const tiers = [[100, 3], [20, 2], [10, 1]] as const;
  const uris: string[] = [];
  for (const [count, users] of tiers)
    for (let i = 0; i < count; i++) {
      const uri = await emoji(`tier${users}x${i}`);
      await react(uri, users);
      uris.push(uri);
    }
  for (const limit of [100, 120]) {
    const guide = await getEmojiGuide({ recent: 1, popular: limit });
    const got = guide.popular.map((item) => item.emoji.uri);
    assert.equal(got.length, limit);
    assert.deepEqual([...got].sort(), uris.slice(0, limit).sort());
  }
  // 既定の件数は変えない。
  assert.equal((await getEmojiGuide()).popular.length, 30);
});

test("リアクションが1件も無ければ、よく使われている側は空", { skip: !testUrl }, async () => {
  await emoji("lonely", { explanation: {} });
  const guide = await getEmojiGuide();
  assert.equal(guide.recent.length, 1);
  assert.deepEqual(guide.popular, []);
});

test("順位付けは使った人の数、同じなら回数の多い順で、それも同じなら無作為にし、新着を除く", () => {
  const usage = [
    { uri: "c", users: 1, uses: 9 },
    { uri: "a", users: 5, uses: 1 },
    { uri: "t1", users: 2, uses: 2 },
    { uri: "t2", users: 2, uses: 2 },
    { uri: "t3", users: 2, uses: 2 },
    { uri: "b", users: 2, uses: 3 },
    { uri: "recent", users: 9, uses: 9 },
  ];
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const ranked = rankEmojiUsage(usage, new Set(["recent"]));
    assert.deepEqual([ranked[0], ranked[1], ranked[5]], ["a", "b", "c"]);
    assert.deepEqual(ranked.slice(2, 5).sort(), ["t1", "t2", "t3"]);
    seen.add(ranked.slice(2, 5).join(","));
  }
  // 同点の並びは毎回変わる（境目で同点のどれが選ばれるかを固定しない）。
  assert.ok(seen.size > 1);
  // 持っている集計そのものは並べ替えない。
  assert.deepEqual(usage.map((item) => item.uri), ["c", "a", "t1", "t2", "t3", "b", "recent"]);
});

test("ずかんの件数は新着が既定6・上限12、よく使われている絵文字が既定30・上限120（超えたら丸めず 400）", () => {
  assert.deepEqual(parseGuideLimits({}), { recent: 6, popular: 30 });
  assert.deepEqual(parseGuideLimits({ recentLimit: "4", popularLimit: "40" }), { recent: 4, popular: 40 });
  for (const bad of ["0", "13", "abc", "1.5"]) assert.throws(() => parseGuideLimits({ recentLimit: bad }), /recentLimit must be 1-12/);
  for (const ok of [61, 100, 120]) assert.equal(parseGuideLimits({ popularLimit: String(ok) }).popular, ok);
  for (const bad of ["0", "121", "abc", "1.5"])
    assert.throws(
      () => parseGuideLimits({ popularLimit: bad }),
      (error: { status?: number; message?: string }) =>
        error.status === 400 && error.message === "popularLimit must be 1-120",
    );
  // lexicon に書いた範囲・既定値と、サーバーの検証を揃える。
  const { popularLimit } = JSON.parse(
    readFileSync(new URL("../../../packages/nagi-lexicon/lexicons/com/suibari/nagi/getEmojiGuide.json", import.meta.url), "utf8"),
  ).defs.main.parameters.properties;
  assert.deepEqual(popularLimit, { type: "integer", minimum: 1, maximum: 120, default: 30 });
});

test("ワーカーは allow で読み取り済みの絵文字にだけ、検索の根拠を添えて1件ずつ解説を書く", { skip: !testUrl }, async () => {
  const fresh = await emoji("fresh", { indexedAt: "2026-12-01T00:00:00Z" });
  const replaced = await emoji("replaced", { explanation: { cid: "old-cid" } });
  const done = await emoji("done", { explanation: {} });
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
  // 公開済みの解説は、新しい書き方になっても作り直さない。
  assert.equal((await getEmojiExplanations([done])).explanations[0].long.ja, "doneの解説");
  // 読み取り（search_text）を材料に渡す。
  assert.ok(ollamaPrompts.some((prompt) => /画像の文字: うれしい/.test(prompt)));
});

test("db のワーカーは、公開したい解説と公開の列の両方に書く（#385）", { skip: !testUrl }, async () => {
  const uri = await emoji("dbmode");
  assert.equal(await explainPendingEmojis(), 1);
  const [row] = await client`select desired_short_ja, desired_long_en, desired_cid, desired_written_at,
    explanation_short_ja, explanation_cid from nagi.emojis where uri = ${uri}`;
  assert.equal(row!.desired_short_ja, GOOD.short.ja);
  assert.equal(row!.desired_long_en, GOOD.long.en);
  assert.equal(row!.desired_cid, "cid");
  assert.ok(row!.desired_written_at);
  assert.equal(row!.explanation_short_ja, GOOD.short.ja);
  assert.equal(row!.explanation_cid, "cid");
});

test("pds のワーカーは公開したい解説にだけ書き、取り込みを待つあいだに同じ絵文字を拾い直さない（#385）", { skip: !testUrl }, async (t) => {
  config.emojiExplanationSource = "pds";
  t.after(() => {
    config.emojiExplanationSource = "db";
  });
  const uri = await emoji("pdsmode");
  assert.equal(await explainPendingEmojis(), 1);
  const [row] = await client`select desired_short_ja, desired_cid, explanation_short_ja, explanation_cid
    from nagi.emojis where uri = ${uri}`;
  assert.deepEqual({ ...row }, {
    desired_short_ja: GOOD.short.ja,
    desired_cid: "cid",
    explanation_short_ja: null,
    explanation_cid: null,
  });
  // 取り込まれるまでは返さない。
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  const prompts = ollamaPrompts.length;
  assert.equal(await explainPendingEmojis(), 0);
  assert.equal(ollamaPrompts.length, prompts);
  // 解説なしの一覧にも出さない（書き終えて公開を待っているだけ）。
  assert.equal((await review.listUnexplainedEmojis()).some((item) => item.uri === uri), false);
});

test("正式名の裏取りに使った追加の Web 検索も回数に数え、2段階の根拠を残す（#480）", { skip: !testUrl }, async () => {
  const uri = await emoji("titled");
  const formal = "星のシリーズ 月の物語";
  webResults = {
    "うれしい 元ネタ": [
      { title: "うれしい", url: "https://dic.nicovideo.jp/a/ureshii", content: "月の物語の台詞「うれしい」。" },
    ],
    [formal]: [{ title: formal, url: "https://dic.pixiv.net/a/tsuki", content: `『${formal}』は、日本の漫画。` }],
  };
  originReply = { has_origin: true, origin_ja: "月の物語の台詞", kind_ja: "漫画の台詞", works: [{ ja: formal }] };
  assert.equal(await explainPendingEmojis(), 1);
  assert.deepEqual(webQueries, ["うれしい 元ネタ", formal]);
  const [row] = await client`select explanation_long_ja, explanation_sources, explanation_searches from nagi.emojis where uri = ${uri}`;
  assert.equal(row.explanation_long_ja, `${GOOD.short.ja}『${formal}』のセリフだよ。${GOOD_PARTS.comment.ja}`);
  assert.equal(row.explanation_searches, 2);
  assert.equal(row.explanation_sources.webSearches, 2);
  assert.deepEqual(row.explanation_sources.origin.works[0].verification, {
    route: "two-stage", short: "月の物語", phraseEvidence: [1], formalEvidence: [2],
  });
  assert.deepEqual(row.explanation_sources.evidence.map((item: any) => item.domain), ["dic.nicovideo.jp", "dic.pixiv.net"]);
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
  writeReply = HELD_PARTS;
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
  assert.equal((await getEmojiGuide({ recent: 10, popular: 10 })).recent.find((item) => item.emoji.uri === uri)?.explanation, undefined);
  // 確認待ちのあいだは拾わず、検索も使わない。
  webQueries = [];
  writeReply = GOOD_PARTS;
  assert.equal(await explainPendingEmojis(), 0);
  assert.deepEqual(webQueries, []);
  // 運営の一覧に、理由付きで出る。
  const [held] = await review.listHeldExplanations();
  assert.equal(held.uri, uri);
  assert.equal(held.stale, false);
  assert.ok(held.reasons.length > 0);
});

test("確認待ちの承認で公開し、却下では解説なしのまま作り直さない", { skip: !testUrl }, async () => {
  writeReply = HELD_PARTS;
  const approved = await emoji("approve-me");
  await explainPendingEmojis();
  const rejected = await emoji("reject-me", { indexedAt: "2026-09-01T00:00:00Z" });
  await explainPendingEmojis();
  writeReply = GOOD_PARTS;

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
  writeReply = HELD_PARTS;
  await explainPendingEmojis();
  // 絵文字ごとの上限（6回）に近くても、作り直しの分は使える。
  await client`update nagi.emojis set explanation_searches = 5 where uri = ${uri}`;
  assert.equal(await review.regenerateHeldExplanation(uri), "done");
  writeReply = GOOD_PARTS;
  webQueries = [];
  assert.equal(await explainPendingEmojis(), 1);
  assert.equal(webQueries.length, 1);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [{ uri, ...GOOD }]);
});

test("画像が差し替わったら、確認待ちでも新しい画像として書き直し、古い解説は承認できない", { skip: !testUrl }, async () => {
  const uri = await emoji("replaced-image");
  writeReply = HELD_PARTS;
  await explainPendingEmojis();
  await client`update nagi.emojis set cid = 'cid-2', search_text_cid = 'cid-2' where uri = ${uri}`;
  const [held] = await review.listHeldExplanations();
  assert.equal(held.stale, true);
  assert.equal(await review.approveHeldExplanation(uri), "stale");
  writeReply = GOOD_PARTS;
  assert.equal(await explainPendingEmojis(), 1);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [{ uri, ...GOOD }]);
});

test("解説の報告はログインした人の1件に集約し、解説は公開したまま運営の一覧に載せる", { skip: !testUrl }, async () => {
  const uri = await emoji("reported", { explanation: {} });
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "wrongOrigin" });
  // 同じ人が送り直すと、理由だけを置き換える（件数は増えない）。
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "hurtful" });
  await explanationReports.reportEmojiExplanation("did:plc:b", { emoji: uri, reason: "hurtful" });
  const [{ value }] = await client`select count(*)::int as value from nagi.emoji_explanation_reports`;
  assert.equal(value, 2);
  // 報告では消さない。
  assert.equal((await getEmojiExplanations([uri])).explanations.length, 1);
  const [listed] = await explanationReports.listReportedExplanations();
  assert.equal(listed.uri, uri);
  assert.deepEqual(listed.reasons, { hurtful: 2 });

  // そのまま：報告を閉じ、同じ人が送り直しても開き直さない。
  assert.equal(await explanationReports.dismissExplanationReports(uri), "done");
  assert.deepEqual(await explanationReports.listReportedExplanations(), []);
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "other" });
  assert.deepEqual(await explanationReports.listReportedExplanations(), []);
  // まだ送っていない人の報告は新しく載る。
  await explanationReports.reportEmojiExplanation("did:plc:c", { emoji: uri, reason: "other" });
  assert.deepEqual((await explanationReports.listReportedExplanations())[0]?.reasons, { other: 1 });
});

test("解説の無い・判定で外れた絵文字の解説は報告できず、理由は3つだけ", { skip: !testUrl }, async () => {
  const plain = await emoji("plain");
  const labeled = await emoji("labeled", { moderationLabels: ["sexual"], explanation: {} });
  for (const target of [plain, labeled])
    await assert.rejects(
      explanationReports.reportEmojiExplanation("did:plc:a", { emoji: target, reason: "other" }),
      /Explanation not found/,
    );
  const uri = await emoji("ok", { explanation: {} });
  await assert.rejects(
    explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "spam" }),
    /reason is invalid/,
  );
  await assert.rejects(
    explanationReports.reportEmojiExplanation("did:plc:a", { emoji: "at://did:plc:a/app.bsky.feed.post/1", reason: "other" }),
    /Bluemoji URI/,
  );
});

test("報告された解説の取り下げで、解説なしにして却下として残し、作り直しを選べる", { skip: !testUrl }, async () => {
  const uri = await emoji("withdraw", { explanation: {} });
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "hurtful" });
  assert.equal(await explanationReports.withdrawReportedExplanation(uri), "done");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  assert.deepEqual(await explanationReports.listReportedExplanations(), []);
  const [held] = await review.listHeldExplanations(["rejected"]);
  assert.equal(held.uri, uri);
  // 却下の間はワーカーが書き直さない。
  webQueries = [];
  assert.equal(await explainPendingEmojis(), 0);
  assert.equal(await review.regenerateHeldExplanation(uri), "done");
});

test("解説の公開・承認・取り下げでは、埋め込みを残したまま版だけを古くする（#380）", { skip: !testUrl }, async () => {
  const published = await emoji("embed-publish");
  writeReply = HELD_PARTS;
  const approved = await emoji("embed-approve", { indexedAt: "2026-09-01T00:00:00Z" });
  const withdrawn = await emoji("embed-withdraw", { explanation: {} });
  await client.unsafe(`update nagi.emojis set embedding = '${ZERO_VECTOR}', embedding_version = 2`);

  writeReply = GOOD_PARTS;
  assert.equal(await explainPendingEmojis(), 1);
  writeReply = HELD_PARTS;
  await explainPendingEmojis();
  writeReply = GOOD_PARTS;
  // 確認待ちに回しただけでは公開の解説は変わらないので、版はそのまま。
  const [held] = await client`select embedding_version from nagi.emojis where uri = ${approved}`;
  assert.equal(held.embedding_version, 2);
  assert.equal(await review.approveHeldExplanation(approved), "done");
  assert.equal(await explanationReports.withdrawReportedExplanation(withdrawn), "done");

  const rows = await client`select uri, embedding_version, embedding is not null as embedded from nagi.emojis
    where uri in ${client([published, approved, withdrawn])}`;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.embedding_version, null, row.uri);
    // 作り直すまでは前の埋め込みで意味検索に出続ける。
    assert.equal(row.embedded, true, row.uri);
  }
});

test("ヒントは前後の空白を落として空なら無いものとし、500文字を超えたら断る", () => {
  const emojiUri = "at://did:plc:a/blue.moji.collection.item/x";
  const parse = (hint: unknown) =>
    explanationReports.parseExplanationReportInput({ emoji: emojiUri, reason: "wrongOrigin", hint });
  assert.deepEqual(parse(undefined), { emoji: emojiUri, reason: "wrongOrigin" });
  assert.deepEqual(parse("  \n "), { emoji: emojiUri, reason: "wrongOrigin" });
  assert.equal(parse("  水星の魔女 ").hint, "水星の魔女");
  assert.equal(parse(` ${"あ".repeat(500)} `).hint?.length, 500);
  assert.throws(() => parse("あ".repeat(501)), /500 characters or fewer/);
  assert.throws(() => parse(1), /must be a string/);
});

test("記入された元ネタは保存して通知に載せるが、それだけでは作り直さない", { skip: !testUrl }, async () => {
  const uri = await emoji("hinted", { explanation: {} });
  const report = (did: string, hint?: string) =>
    explanationReports.reportEmojiExplanation(did, { emoji: uri, reason: "wrongOrigin", hint });
  await report("did:plc:a");
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].embed.fields, []);
  // 記入なしで報告した人が元ネタを書いて送り直したら、もう一度知らせる。
  await report("did:plc:a", "@everyone ```水星の魔女```");
  assert.equal(notices.length, 2);
  assert.equal(notices[1].embed.fields[0].value, "```\n@everyone ˋˋˋ水星の魔女ˋˋˋ\n```");
  assert.equal(notices[1].subject.k, "published");
  // 別の元ネタに書き直したら、新しい方を採って知らせる。
  await report("did:plc:a", "機動戦士ガンダム 水星の魔女");
  assert.equal(notices.length, 3);
  assert.match(notices[2].embed.fields[0].value, /機動戦士ガンダム 水星の魔女/);
  // 書かずに送り直しても、前の記入は残る。
  await report("did:plc:a");
  // 記入の無い2人目、同じ内容の送り直し、空白だけ違う別の人の記入では知らせない。
  await report("did:plc:b");
  await report("did:plc:a", "機動戦士ガンダム 水星の魔女");
  await report("did:plc:c", "機動戦士ガンダム　水星の魔女 ");
  assert.equal(notices.length, 3);
  // 2人目以降でも、まだ届いていない元ネタなら知らせる。
  await report("did:plc:d", "YOASOBI「祝福」");
  assert.equal(notices.length, 4);
  assert.match(notices[3].embed.fields[0].value, /YOASOBI「祝福」/);
  const [mine] = await client`select hint from nagi.emoji_explanation_reports where reporter_did = 'did:plc:a'`;
  assert.equal(mine.hint, "機動戦士ガンダム 水星の魔女");
  assert.ok((await explanationReports.listReportedExplanations())[0]?.hints.includes("YOASOBI「祝福」"));
  assert.equal((await getEmojiExplanations([uri])).explanations.length, 1);
  assert.equal(await explainPendingEmojis(), 0);
  // 閉じた報告は、元ネタを書いて送り直しても開かず、知らせない。
  await explanationReports.dismissExplanationReports(uri);
  await report("did:plc:b", "別の記入");
  assert.equal(notices.length, 4);
  assert.deepEqual(await explanationReports.listReportedExplanations(), []);
});

const act = (subject: { u: string; c: string; v: string }, action: string, hint?: string, phrase?: string, description?: string) =>
  actions.applyExplanationAction(
    actions.parseExplanationActionInput({
      uri: subject.u, cid: subject.c, version: subject.v, action, actor: "op", hint, phrase, description,
    }),
  );

test("報告の通知のボタンから、ヒント付きで作り直して結果を知らせる", { skip: !testUrl }, async () => {
  const uri = await emoji("regen-hint", { explanation: {} });
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "wrongOrigin", hint: "喜びの歌" });
  const { subject } = notices[0];
  assert.equal(await act(subject, "regenerate", "喜びの歌"), "done");
  // 二度押しは効かない（検索の上限も1回分しか足さない）。
  assert.equal(await act(subject, "regenerate", "喜びの歌"), "already");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  assert.deepEqual(await explanationReports.listReportedExplanations(), []);
  const [queued] = await client`select explanation_review from nagi.emojis where uri = ${uri}`;
  assert.equal(queued.explanation_review.status, "regenerate");
  assert.equal(queued.explanation_review.hint, "喜びの歌");
  assert.equal(queued.explanation_review.extraSearches, 2);

  // 検索に失敗しても、ヒントは DB に残る。
  await client`update nagi.emojis set explanation_searches = 6 where uri = ${uri}`;
  searchReply = "fail";
  assert.equal(await explainPendingEmojis(), 0);
  const [kept] = await client`select explanation_review from nagi.emojis where uri = ${uri}`;
  assert.equal(kept.explanation_review.hint, "喜びの歌");
});

test("作り直しのヒントは運営の書いた元ネタとして必ず本文に入り、公開したら新しい通知が届く", { skip: !testUrl }, async () => {
  const uri = await emoji("regen-ok", { explanation: {} });
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "wrongOrigin" });
  const old = notices[0].subject;
  assert.equal(await act(old, "regenerate", "喜びの歌"), "done");
  assert.equal(await explainPendingEmojis(), 1);
  // ヒント付きでは、1回目に言葉へ触れても2回目まで引く。
  assert.deepEqual(webQueries, ["うれしい 喜びの歌", "うれしい 元ネタ"]);
  // 言葉を決める段には渡さない。
  const told = ollamaPrompts.map((prompt) => prompt.includes("喜びの歌"));
  assert.deepEqual([told.slice(0, -2).some(Boolean), ...told.slice(-2)], [false, true, true]);
  // 検索では裏が取れていないが、本文に入る。
  const [{ short, long }] = (await getEmojiExplanations([uri])).explanations;
  const origin = { ja: "元ネタは、喜びの歌だよ。", en: 'It comes from "喜びの歌".' };
  assert.deepEqual(short, { ja: `${GOOD.short.ja}${origin.ja}`, en: `${GOOD.short.en} ${origin.en}` });
  assert.deepEqual(long, {
    ja: `${short.ja}${GOOD_PARTS.comment.ja}`, en: `${short.en} ${GOOD_PARTS.comment.en}`,
  });
  assert.match(notices[1].content, /作り直して公開しました/);
  assert.match(notices[1].embed.fields[0].value, /喜びの歌/);
  assert.equal(notices[1].subject.v, explanationVersion({ short, long }));
  // 古い通知のボタンは、作り直した後の解説には効かない。
  assert.equal(await act(old, "withdraw"), "already");
  assert.equal((await getEmojiExplanations([uri])).explanations.length, 1);
  // 新しい通知からは取り下げられ、続けて（ヒントなしで）作り直せる。
  assert.equal(await act(notices[1].subject, "withdraw"), "done");
  assert.equal(await act(notices[1].subject, "dismiss"), "already");
  assert.equal(await act(notices[1].subject, "regenerate"), "done");
  const [row] = await client`select explanation_review from nagi.emojis where uri = ${uri}`;
  assert.equal(row.explanation_review.hint, undefined);
  assert.equal(row.explanation_review.extraSearches, 4);
});

test("確認待ちの通知のボタンで、承認・却下・ヒント付きの作り直しができる", { skip: !testUrl }, async () => {
  writeReply = HELD_PARTS;
  const uri = await emoji("held-buttons");
  await explainPendingEmojis();
  const { subject } = notices[0];
  assert.equal(subject.k, "held");
  assert.equal(await act({ ...subject, v: "0000" }, "approve"), "stale");
  assert.equal(await act(subject, "regenerate", "罠カード"), "done");
  // また止まったら、使ったヒントを添えて知らせる。
  await explainPendingEmojis();
  assert.match(notices[1].embed.fields[0].value, /罠カード/);
  assert.equal(await act(notices[1].subject, "reject"), "done");
  assert.equal(await act(notices[1].subject, "approve"), "already");
  assert.equal(await act(notices[1].subject, "regenerate"), "done");
  await explainPendingEmojis();
  assert.equal(await act(notices[2].subject, "approve"), "done");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [{ uri, ...HELD }]);
  assert.equal(await act(notices[2].subject, "approve"), "already");
  // 画像が差し替わった・絵文字が無い。
  await client`update nagi.emojis set cid = 'cid2' where uri = ${uri}`;
  assert.equal(await act(notices[2].subject, "approve"), "stale");
  await client`delete from nagi.emojis where uri = ${uri}`;
  assert.equal(await act(notices[2].subject, "approve"), "not-found");
});

test("正しい言葉だけを添えた作り直しは、検索せずに書き、記録と通知に残る", { skip: !testUrl }, async () => {
  writeReply = HELD_PARTS;
  const uri = await emoji("regen-phrase", { explanation: {} });
  // 利用者の記入（hint）は、正しい言葉として自動では使わない。
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "wrongOrigin", hint: "全肯定" });
  assert.deepEqual(notices[0].embed.fields.map((field: any) => field.name), ["ヒント：報告した人の記入（未確認）"]);
  assert.equal(await act(notices[0].subject, "regenerate", undefined, "全肯定"), "done");
  const phraseOf = async () =>
    (await client`select explanation_review from nagi.emojis where uri = ${uri}`)[0].explanation_review.phrase;
  assert.equal(await phraseOf(), "全肯定");
  await explainPendingEmojis();
  // 元ネタ欄が空なので、「元ネタなし」と同じく検索も元ネタの特定もしない。
  assert.deepEqual(webQueries, []);
  // 止まっても残り、通知の欄から続けて直せる。
  assert.equal(await phraseOf(), "全肯定");
  assert.equal(notices[1].embed.fields[0].name, "正しい言葉：作り直しに使ったもの");
  assert.match(notices[1].embed.fields[0].value, /全肯定/);
  // 確認待ちからも添えられ、公開したら作り直しの通知に載る。書かずに作り直せば引き継がない。
  writeReply = GOOD_PARTS;
  assert.equal(await act(notices[1].subject, "regenerate", undefined, "うれしい"), "done");
  assert.equal(await explainPendingEmojis(), 1);
  assert.deepEqual(webQueries, []);
  assert.match(notices[2].embed.fields[0].value, /うれしい/);
  assert.equal(await act(notices[2].subject, "regenerate"), "done");
  assert.equal(await phraseOf(), undefined);
});

/** 失敗の待ち時間はワーカーのメモリに URI ごとに持つので、URI を変えて待ちが明けたことにする。 */
async function skipBackoff(uri: string) {
  const next = `${uri}x`;
  await client`update nagi.emojis set uri = ${next} where uri = ${uri}`;
  return next;
}
const stateOf = async (uri: string) =>
  (await client`select explanation_searches as searches, explanation_review as review from nagi.emojis where uri = ${uri}`)[0];

test("書けないまま絵文字ごとの上限に達したときだけ、解説なしの通知を1回送る", { skip: !testUrl }, async () => {
  let uri = await emoji("nothing");
  writeReply = "fail";
  // 1回の生成で検索1回。5回目で、もう1回分（2回）が上限の6回に入らなくなる。
  for (let i = 0; i < 4; i++) {
    await explainPendingEmojis();
    assert.deepEqual(await stateOf(uri), { searches: i + 1, review: null });
    assert.equal(notices.length, 0);
    uri = await skipBackoff(uri);
  }
  await explainPendingEmojis();
  assert.equal(notices.length, 1);
  assert.match(notices[0].content, /書けませんでした（解説なし/);
  assert.match(notices[0].content, /--regenerate at:.*--phrase/);
  assert.match(notices[0].embed.description, /Ollama HTTP 500/);
  assert.equal(notices[0].subject.k, "failed");
  const { searches, review: record } = await stateOf(uri);
  assert.equal(searches, 5);
  assert.equal(record.status, "failed");
  // 打ち切った後は拾わず、もう知らせない。確認待ちの一覧にも出ない。
  webQueries = [];
  uri = await skipBackoff(uri);
  await explainPendingEmojis();
  assert.deepEqual(webQueries, []);
  assert.equal(notices.length, 1);
  assert.deepEqual(await review.listHeldExplanations(), []);
  const [listed] = await review.listUnexplainedEmojis();
  assert.equal(listed.state, "failed");
  assert.match(listed.reasons[0], /Ollama HTTP 500/);
});

test("解説なしの通知から言葉と元ネタで作り直し、また書けなければもう一度だけ知らせる", { skip: !testUrl }, async () => {
  const uri = await emoji("retry");
  await client`update nagi.emojis set explanation_searches = 4 where uri = ${uri}`;
  writeReply = "fail";
  await explainPendingEmojis();
  const first = notices[0].subject;
  const hint = "喜びの歌「嬉しい」";
  assert.equal(await act(first, "approve"), "already");
  assert.equal(await act(first, "regenerate", hint, "うれしいね"), "done");
  assert.equal(await act(first, "regenerate", hint), "already");
  assert.equal((await stateOf(uri)).review.extraSearches, 2);

  webQueries = [];
  await explainPendingEmojis();
  assert.deepEqual(webQueries, ["うれしいね 喜びの歌 嬉しい", "うれしいね 元ネタ"]);
  assert.equal(notices.length, 2);
  assert.match(notices[1].content, /作り直しましたが/);
  assert.match(notices[1].embed.fields[0].value, /うれしいね/);
  assert.match(notices[1].embed.fields[1].value, /喜びの歌「嬉しい」/);
  const { review: failedAgain } = await stateOf(uri);
  assert.deepEqual([failedAgain.hint, failedAgain.phrase], [hint, "うれしいね"]);
  // 前の失敗の通知は、新しい失敗には効かない。
  assert.notEqual(notices[1].subject.v, first.v);
  assert.equal(await act(first, "regenerate"), "stale");
  assert.equal(await act(notices[1].subject, "regenerate"), "done");
  writeReply = GOOD_PARTS;
  assert.equal(await explainPendingEmojis(), 1);
  assert.match(notices[2].content, /作り直して公開しました/);
  assert.deepEqual(await review.listUnexplainedEmojis(), []);
  // 表示の対象から外れた・消えた絵文字は作り直さない。
  assert.equal(await review.regenerateUnexplainedEmoji("at://did:plc:none/blue.moji.collection.item/x"), "not-found");
});

test("危険語で確認待ちにしたものは、上限に達していても解説なしとして知らせない", { skip: !testUrl }, async () => {
  const uri = await emoji("held-last");
  await client`update nagi.emojis set explanation_searches = 4 where uri = ${uri}`;
  writeReply = HELD_PARTS;
  await explainPendingEmojis();
  assert.deepEqual(notices.map((notice) => notice.subject.k), ["held"]);
  assert.equal((await stateOf(uri)).review.status, "pending");
  assert.deepEqual(await review.listUnexplainedEmojis(), []);
  assert.equal(await review.regenerateUnexplainedEmoji(uri), "not-pending");
});

test("公開まで済んだ後の失敗と、差し替わった画像の失敗は、解説なしにしない", { skip: !testUrl }, async () => {
  const published = await emoji("published", { explanation: {} });
  const replaced = await emoji("replaced");
  for (const [uri, cid] of [[published, "cid"], [replaced, "old-cid"]] as const) {
    assert.equal(await review.recordExplanationFailure(uri, { cid, searches: 6, reason: "x" }), undefined);
    assert.deepEqual(await stateOf(uri), { searches: 6, review: null });
  }
});

test("既存の解説なしは通知を送らずに一覧へ出し、作り直せる", { skip: !testUrl }, async () => {
  const old = await emoji("old-failure");
  await client`update nagi.emojis set explanation_searches = 5 where uri = ${old}`;
  await emoji("waiting");
  await emoji("uncaptioned", { searchTextCid: null });
  await emoji("explained", { explanation: {} });
  const hidden = await emoji("labeled", { moderationLabels: ["sexual"] });
  await client`update nagi.emojis set explanation_searches = 6 where uri = ${hidden}`;
  assert.deepEqual(
    (await review.listUnexplainedEmojis()).map((item) => [item.name, item.state, item.searches ?? 0]),
    [[":old-failure:", "failed", 5], [":uncaptioned:", "uncaptioned", 0], [":waiting:", "waiting", 0]],
  );
  await explainPendingEmojis();
  assert.equal(await explainPendingEmojis(), 0);
  assert.equal(notices.length, 0);

  assert.equal(await review.regenerateUnexplainedEmoji(old, { hint: "喜びの歌", phrase: "うれしい", description: "笑っている" }), "done");
  const { review: queued } = await stateOf(old);
  assert.deepEqual([queued.hint, queued.phrase, queued.description], ["喜びの歌", "うれしい", "笑っている"]);
  assert.equal(await review.regenerateUnexplainedEmoji(old), "not-pending");
  assert.equal(await review.regenerateUnexplainedEmoji(hidden), "not-found");
  assert.equal(await explainPendingEmojis(), 1);
  // 運営の書いた3つの欄は、部品に書かれていなくても公開した解説に入る。
  const [{ short }] = (await getEmojiExplanations([old])).explanations;
  assert.equal(short.ja, `笑っているよ。${GOOD.short.ja}元ネタは、喜びの歌だよ。`);
  assert.match(short.en, /"うれしい"/);
});

test("累計の上限で止まっている間は、解説なしとして数えず知らせない", { skip: !testUrl }, async () => {
  const uri = await emoji("capped");
  await client`update nagi.emojis set explanation_searches = 4 where uri = ${uri}`;
  process.env.NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES = "5";
  try {
    assert.equal(await explainPendingEmojis(), 0);
    assert.deepEqual(await review.totalSearchBudget(), { used: 4, limit: 5, exhausted: true });
  } finally {
    delete process.env.NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES;
  }
  assert.equal(notices.length, 0);
  assert.deepEqual((await review.listUnexplainedEmojis()).map((item) => item.state), ["waiting"]);
});

test("書く段の材料に、意味の近い絵文字・同じシリーズ・使われ方の段階を、上限まで渡す", { skip: !testUrl }, async () => {
  const { loadEmojiContext } = await import("../src/services/emojiExplanationContext.js");
  const { EMOJI_CONTEXT_LIMITS } = await import("@bsky-affirmative-bot/bot-brain/emoji-explain");
  const embed = (uri: string, near: number) =>
    client.unsafe(
      `update nagi.emojis set embedding = (select array_agg(case i when 1 then 1 when 2 then $1::real else 0 end order by i)
         from generate_series(1, vector_dims($3::vector)) i)::vector where uri = $2`,
      [near, uri, ZERO_VECTOR],
    );
  const target = await emoji("latte-yatta", { indexedAt: "2027-01-01T00:00:00Z" });
  await embed(target, 0);
  // 同じ名前の重複・表示しない絵文字は入れない。近い順に、上限まで。
  for (let i = 0; i < 12; i++) await embed(await emoji(`near${i}`, { explanation: {} }), 0.01 * (i + 1));
  await embed(await emoji("near0", { explanation: {} }), 0.01);
  await embed(await emoji("hiddennear", { moderationLabels: ["sexual"], explanation: {} }), 0);
  for (let i = 0; i < 15; i++) await emoji(`cafe_latte${i}`, { explanation: {} });
  await emoji("unrelated", { explanation: {} });
  await react(target, 7);

  const context = await loadEmojiContext({ uri: target, name: ":latte-yatta:" });
  assert.deepEqual(context.neighbors?.map(({ name }) => name), Array.from({ length: EMOJI_CONTEXT_LIMITS.neighbors }, (_, i) => `:near${i}:`));
  assert.equal(context.neighbors?.[0].note, "うれしい");
  assert.equal(context.series?.length, EMOJI_CONTEXT_LIMITS.series);
  assert.ok(context.series?.every((name) => name.startsWith(":cafe_latte")));
  assert.deepEqual(context.usage, { uses: 7, users: 7 });

  assert.equal(await explainPendingEmojis(), 1);
  const writing = ollamaPrompts.at(-1)!;
  assert.match(writing, /意味の近い絵文字[^\n]*near0（うれしい）/);
  assert.match(writing, /同じシリーズの絵文字: cafe_latte/);
  assert.match(writing, /Nagiでの使われ方[^\n]*ときどき使われている/);
  // 材料は書く段にだけ渡す（元ネタの根拠にしない）。
  for (const prompt of ollamaPrompts.slice(0, -1)) assert.doesNotMatch(prompt, /near0|cafe_latte/);
  assert.match((await getEmojiExplanations([target])).explanations[0].short.ja, /^ラテちゃんの絵文字だよ。/);

  // 接頭辞が短い名前では、関係の無い絵文字が並ぶので探さない。埋め込みが無ければ近い絵文字は空。
  const plain = await emoji("no_way", { explanation: {} });
  await emoji("no_thanks", { explanation: {} });
  assert.deepEqual(await loadEmojiContext({ uri: plain, name: ":no_way:" }), { neighbors: [], series: [], usage: { uses: 0, users: 0 } });
});

test("描写は運営が書いたものだけを持ち、書く段にだけ渡し、通知には中身を載せない", { skip: !testUrl }, async () => {
  const uri = await emoji("described", { explanation: {} });
  await explanationReports.reportEmojiExplanation("did:plc:a", { emoji: uri, reason: "wrongOrigin", hint: "botたんの絵文字" });
  // 報告の記入は、描写にも言葉にも入らない。
  assert.equal(await review.previousDescription(uri, "cid"), undefined);
  assert.deepEqual(notices[0].embed.fields.map((field: any) => field.name), ["ヒント：報告した人の記入（未確認）"]);

  const description = "botたんが喜んでいる。うれしいときに使う";
  assert.equal(await act(notices[0].subject, "regenerate", undefined, undefined, description), "done");
  assert.equal((await stateOf(uri)).review.description, description);
  // 描写は書く段にだけ渡る。書けなかったときも、次の回まで残る。
  // 元ネタ欄が空なので、「元ネタなし」と同じく検索も元ネタの特定もしない。
  ollamaPrompts = [];
  writeReply = "fail";
  await explainPendingEmojis();
  assert.deepEqual(webQueries, []);
  assert.equal((await stateOf(uri)).review.description, description);
  const [phrasePrompt, ...writePrompts] = ollamaPrompts;
  assert.doesNotMatch(phrasePrompt, /botたんが喜んでいる/);
  assert.ok(writePrompts.length > 0 && writePrompts.every((prompt) => prompt.includes(description)));

  const next = await skipBackoff(uri);
  writeReply = {
    ...GOOD_PARTS,
    usage: { ja: "botたんが喜んでいるよ。うれしいことがあったときに使ってね。", en: "Bot-tan is jumping for joy. Use it when you feel happy." },
  };
  assert.equal(await explainPendingEmojis(), 1);
  assert.deepEqual(notices[1].embed.fields, [{ name: "描写・使う場面", value: "描写あり" }]);
  assert.doesNotMatch(notices[1].content, /喜んでいる/);
  // 続けて作り直す・取り下げてから作り直すときの初期値になる。画像が変われば使わない。
  assert.equal(await review.previousDescription(next, "cid"), description);
  assert.equal(await review.previousDescription(next, "other"), undefined);
  assert.equal(await act(notices[1].subject, "withdraw"), "done");
  assert.equal(await review.previousDescription(next, "cid"), description);
  // 空にして送れば、前の描写は使わない。
  assert.equal(await act(notices[1].subject, "regenerate"), "done");
  assert.equal(await review.previousDescription(next, "cid"), undefined);
});

// 枠切れは翌日までワーカーを止める（プロセスに持つ）ので、ワーカーを動かす試験の最後に置く。
test("検索の枠切れ（429）は最終失敗にせず、絵文字ごとの上限も減らさない", { skip: !testUrl }, async (t) => {
  const uri = await emoji("quota");
  await client`update nagi.emojis set explanation_searches = 4 where uri = ${uri}`;
  // 1回目の検索は通り、言葉に触れた結果が無いので2回目を引いて、そこで枠が切れる。
  webResults = { "うれしい 元ネタ": [] };
  quotaAfter = 1;
  await explainPendingEmojis();
  assert.equal(webQueries.length, 2);
  assert.equal(notices.length, 0);
  assert.deepEqual(await stateOf(uri), { searches: 5, review: { extraSearches: 1 } });
  assert.deepEqual((await review.listUnexplainedEmojis()).map((item) => item.state), ["waiting"]);
  // 枠が戻った翌日に書き直す。
  quotaAfter = undefined;
  webResults = {};
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 3_600_000 });
  assert.equal(await explainPendingEmojis(), 1);
});

test("内部 API の入力は、Bluemoji の URI・決まった操作・500文字までのヒントだけ", () => {
  const good = { uri: "at://did:plc:a/blue.moji.collection.item/x", cid: "c", version: "ab", action: "regenerate", actor: "op", hint: " h " };
  assert.equal(actions.parseExplanationActionInput(good).hint, "h");
  assert.equal("phrase" in actions.parseExplanationActionInput({ ...good, phrase: "  " }), false);
  assert.equal(actions.parseExplanationActionInput({ ...good, phrase: " 全\n肯定 " }).phrase, "全 肯定");
  for (const bad of [
    { phrase: "あ".repeat(41) }, { phrase: 1 },
    { uri: "at://did:plc:a/app.bsky.feed.post/1" }, { cid: "" }, { version: undefined }, { action: "delete" },
    { actor: "" }, { hint: "あ".repeat(501) }, { description: "あ".repeat(201) },
  ])
    assert.throws(() => actions.parseExplanationActionInput({ ...good, ...bad }));
});

test("直近に活動の無い作者の絵文字は、ずかんとピッカーの一覧から外し、行と解説は残して再解析しない。活動が戻れば一覧に戻る（#426）", { skip: !testUrl }, async () => {
  const quiet = "did:plc:quiet";
  const uri = await emoji("quiet", { did: quiet, explanation: {} });
  const other = await emoji("other", { explanation: {} });
  // ほかの人がよく使っている絵文字でも、作者の活動で決める。
  await react(uri, 3);
  const listed = async () => ({
    recent: (await getEmojiGuide({ recent: 6, popular: 30 })).recent.map((item) => item.emoji.uri).sort(),
    popular: (await getEmojiGuide({ recent: 0, popular: 30 })).popular.map((item) => item.emoji.uri),
    picker: (await searchEmojis({ limit: 10 })).emojis.map((item) => item.uri).sort(),
    search: (await searchEmojis({ q: "quiet", limit: 10 })).emojis.map((item) => item.uri),
  });
  const shown = { recent: [other, uri].sort(), popular: [uri], picker: [other, uri].sort(), search: [uri] };
  assert.deepEqual(await listed(), shown);

  await markAuthorInactive(client, quiet);
  assert.deepEqual(await listed(), { recent: [other], popular: [], picker: [other], search: [] });
  // 行も解説も消さない。個別の表示（getEmoji・解説の照会）は今までどおり返す。
  assert.equal((await getEmoji(uri)).emoji.uri, uri);
  assert.equal((await getEmojiExplanations([uri])).explanations[0]?.long.ja, "quietの解説");
  const before = await client`select explanation_cid, explanation_long_ja from nagi.emojis where uri = ${uri}`;
  // 一覧から外れても、解説の書き直し（再解析）は起きない。
  const prompts = ollamaPrompts.length;
  assert.equal(await explainPendingEmojis(), 0);
  assert.equal(ollamaPrompts.length, prompts);

  // リアクションをすれば活動が戻り、一覧にそのまま戻る。
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${quiet}/com.suibari.nagi.reaction/back`}, 'cid', ${quiet},
      'at://did:plc:author/com.suibari.nagi.post/back', '👍', '👍', now(), now())`;
  assert.deepEqual(await listed(), shown);
  assert.equal(await explainPendingEmojis(), 0);
  assert.equal(ollamaPrompts.length, prompts);
  assert.deepEqual(
    await client`select explanation_cid, explanation_long_ja from nagi.emojis where uri = ${uri}`,
    before,
  );
});
