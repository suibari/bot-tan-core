import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_CARD_NEWS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_card_news_test
const testUrl = process.env.NAGI_CARD_NEWS_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_card_news_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_card_news_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const { getCardNews } = await import("../src/queries/cardNews.js");

const skip = testUrl ? false : "NAGI_CARD_NEWS_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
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

async function draw(did: string, rkey: string, minute: number) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${rkey + ".test"}, 'x', 'active', now())`;
  await client`insert into nagi.card_gets (uri, cid, did, card_volume, card_number, draw_date,
      source, rarity, drawn_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.cardGet/${rkey}`}, 'cid', ${did}, 1, 1, '2026-12-01',
      'my_nagi', 'SR', ${new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()}, now())`;
}

test("ミュートした相手のドローを閲覧者のカードニュースに出さない（API-15）", { skip }, async () => {
  await draw("did:plc:friend", "a", 1);
  await draw("did:plc:muted", "b", 2);
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values ('did:plc:viewer', 'actor', 'did:plc:muted', now())`;

  const viewer = await getCardNews({ limit: 10, viewerDid: "did:plc:viewer" });
  assert.deepEqual(viewer.items.map((item) => item.author.did), ["did:plc:friend"]);

  const anonymous = await getCardNews({ limit: 10 });
  assert.deepEqual(
    anonymous.items.map((item) => item.author.did),
    ["did:plc:muted", "did:plc:friend"],
  );
});
