import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_NEWS_BY_DAY_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_news_by_day_test
const testUrl = process.env.NAGI_NEWS_BY_DAY_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_news_by_day_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_news_by_day_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
// カテゴリの一致は埋め込みが無いと語彙のみ（searchNews と同じフォールバック）になる。
// 手元の Ollama の有無で結果が変わらないよう、埋め込みは即座に失敗する宛先へ向ける
// （消すだけだと .env の値が読み込まれる）。
process.env.OLLAMA_EMBED_BASE_URL = "http://127.0.0.1:1/v1";

const database = await import("@bsky-affirmative-bot/database");
const { client, db, nagiNews, nagiNewsApprovals } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { and, eq, is } = await import("drizzle-orm");
const {
  adjacentNewsDays,
  getNewsByDay,
  isNewsCategory,
  newsCategoryMatch,
  newsOnDay,
  parseNewsDay,
} = await import("../src/queries/positiveNews.js");

const skip = testUrl ? false : "NAGI_NEWS_BY_DAY_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const BOT = process.env.NAGI_BOT_DID!;

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  await client`create extension if not exists pg_trgm`;
  for (const table of Object.values(database)) {
    if (!is(table, PgTable)) continue;
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)} cascade`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
});
after(() => client.end());

/** bot のニュースを1件。createdAt は ISO 文字列（UTC）で渡す。 */
async function news(
  rkey: string,
  title: string,
  createdAt: string,
  opts: { status?: string; did?: string } = {},
) {
  const did = opts.did ?? BOT;
  const uri = `at://${did}/com.suibari.nagi.news/${rkey}`;
  await client`insert into nagi.news (uri, cid, rkey, did, article_id, url, normalized_url,
      title_ja, moderation_labels, moderation_version, record_created_at, indexed_at)
    values (${uri}, 'cid', ${rkey}, ${did}, ${rkey}, ${`https://example.com/${rkey}`},
      ${`https://example.com/${rkey}`}, ${title}, '{}', 'legacy', ${createdAt}, now())`;
  await client`insert into nagi.news_approvals (news_uri, news_cid, status, bot_comment_ja,
      reviewed_at)
    values (${uri}, 'cid', ${opts.status ?? "approved"}, 'いいね', now())`;
}

test("日付は実在する YYYY-MM-DD だけを受け付ける", () => {
  assert.equal(parseNewsDay("2026-12-09"), "2026-12-09");
  assert.equal(parseNewsDay("2024-02-29"), "2024-02-29");
  for (const value of ["", "2026-12-9", "2026/12/09", "2026-02-30", "2026-13-01", "20261209", "2026-12-09T00:00"]) {
    assert.equal(parseNewsDay(value), null, value);
  }
});

test("カテゴリはタブの id だけを受け付ける", () => {
  assert.ok(isNewsCategory("animals"));
  assert.ok(!isNewsCategory("recommended"));
  assert.ok(!isNewsCategory("動物"));
  assert.ok(!isNewsCategory("toString"));
});

test("日付・カテゴリの条件は Date を raw パラメータに残さない", () => {
  const query = db
    .select(adjacentNewsDays("2026-12-09"))
    .from(nagiNews)
    .innerJoin(nagiNewsApprovals, eq(nagiNewsApprovals.newsUri, nagiNews.uri))
    .where(and(newsOnDay("2026-12-09"), newsCategoryMatch("animals", null)))
    .toSQL();
  assert.match(query.sql, /at time zone 'Asia\/Tokyo'/);
  assert.ok(query.params.every((param) => !(param instanceof Date)));
});

test("JST の暦日で区切り、カテゴリと前後の日を同じ条件で返す", { skip }, async () => {
  // 12/08 23:30 JST（UTC では 12/08 14:30）と 12/09 00:10 JST（UTC では 12/08 15:10）。
  await news("a1", "動物園でパンダの赤ちゃんが誕生", "2026-12-08T14:30:00Z");
  await news("a2", "新作ゲームの発売日が決定", "2026-12-08T15:10:00Z");
  await news("a3", "保護犬と動物病院の取り組み", "2026-12-09T02:00:00Z");
  await news("a4", "動物たちのクリスマス", "2026-12-09T03:00:00Z", { status: "rejected" });
  await news("a5", "水族館に動物の新しい仲間", "2026-12-12T01:00:00Z");
  await news("a6", "冬の旅行先ランキング", "2026-12-10T01:00:00Z");

  const day = await getNewsByDay({ date: "2026-12-09", lang: "ja" });
  assert.equal(day.date, "2026-12-09");
  // 新しい順。却下された a4 は出ない。
  assert.deepEqual(
    day.items.map((item) => item.articleId),
    ["a3", "a2"],
  );
  assert.equal(day.prevDate, "2026-12-08");
  assert.equal(day.nextDate, "2026-12-10");

  const animals = await getNewsByDay({ date: "2026-12-09", lang: "ja", category: "animals" });
  assert.equal(animals.category, "animals");
  assert.deepEqual(animals.items.map((item) => item.articleId), ["a3"]);
  // カテゴリで絞ると、旅行だけの 12/10 を飛ばして次の動物の日へ進む。
  assert.equal(animals.prevDate, "2026-12-08");
  assert.equal(animals.nextDate, "2026-12-12");

  // ニュースの無い日でも前後は引ける。
  const empty = await getNewsByDay({ date: "2026-12-11", lang: "ja", category: "animals" });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.prevDate, "2026-12-09");
  assert.equal(empty.nextDate, "2026-12-12");

  const first = await getNewsByDay({ date: "2026-12-08", lang: "ja" });
  assert.deepEqual(first.items.map((item) => item.articleId), ["a1"]);
  assert.equal(first.prevDate, undefined);
});

test("ミュートした利用者のニュースは日付ページにも前後の日にも数えない", { skip }, async () => {
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:viewer', 'actor', 'did:plc:muted', now())`;
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values ('did:plc:muted', 'muted.test', 'x', 'active', now())`;
  const uri = "at://did:plc:muted/com.suibari.nagi.news/m1";
  await client`insert into nagi.news (uri, cid, rkey, did, article_id, url, normalized_url,
      title_ja, moderation_labels, moderation_version, record_created_at, indexed_at)
    values (${uri}, 'cid', 'm1', 'did:plc:muted', 'm1', 'https://example.com/m1',
      'https://example.com/m1', '利用者のニュース', '{}', 'legacy', '2026-12-20T01:00:00Z', now())`;
  await client`insert into nagi.news_approvals (news_uri, news_cid, status, bot_comment_ja,
      reviewed_at, snapshot_url, snapshot_title_ja, snapshot_created_at)
    values (${uri}, 'cid', 'approved', 'いいね', now(), 'https://example.com/m1',
      '利用者のニュース', '2026-12-20T01:00:00Z')`;

  const anonymous = await getNewsByDay({ date: "2026-12-20", lang: "ja" });
  assert.deepEqual(anonymous.items.map((item) => item.articleId), ["m1"]);

  const viewer = await getNewsByDay({ date: "2026-12-20", lang: "ja", viewerDid: "did:plc:viewer" });
  assert.deepEqual(viewer.items, []);
  const before = await getNewsByDay({ date: "2026-12-12", lang: "ja", viewerDid: "did:plc:viewer" });
  assert.equal(before.nextDate, undefined);
});
