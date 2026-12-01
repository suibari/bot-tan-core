import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての DB 専用。アプリの DB に対してフィクスチャを流さない。
const testUrl = process.env.NAGI_WELCOME_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_welcome_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_welcome_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { isNagiFirstPost } = await import("../src/nagiWelcome.js");

const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  const { schema = "public", name, columns } = getTableConfig(database.nagiPosts);
  await client.unsafe(`create schema if not exists ${quote(schema)}`);
  await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
  await client.unsafe(
    `create table ${quote(schema)}.${quote(name)} (${columns
      .map(
        (column) =>
          `${quote(column.name)} ${"enum" in column ? "text" : column.getSQLType()}${column.primary ? " primary key" : ""}`,
      )
      .join(", ")})`,
  );
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.posts`;
});
after(() => client.end());

const did = "did:plc:alice";
const uriOf = (rkey: string) => `at://${did}/com.suibari.nagi.post/${rkey}`;
async function post(rkey: string, createdAt: string, extra: { deletedAt?: string } = {}) {
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_created_at, indexed_at, deleted_at,
     moderation_labels, self_labels, moderation_version, kossori, record_json)
    values (${uriOf(rkey)}, 'cid', ${rkey}, ${did}, 'text', ${createdAt}, now(),
      ${extra.deletedAt ?? null}, '{}', '{}', 'legacy', false, '{}')`;
}
const job = (rkey: string, createdAt: string) => ({
  sourceUri: uriOf(rkey),
  authorDid: did,
  createdAt: new Date(createdAt),
  recordJson: { createdAt },
});

test("先に書いた投稿が無ければ初投稿。2件目が先に索引されていても1件目は初投稿のまま", { skip: !testUrl }, async () => {
  assert.equal(await isNagiFirstPost(job("a", "2026-12-01T00:00:00.000Z")), true);
  await post("a", "2026-12-01T00:00:00.000Z");
  await post("b", "2026-12-01T00:01:00.000Z");
  assert.equal(await isNagiFirstPost(job("a", "2026-12-01T00:00:00.000Z")), true);
  assert.equal(await isNagiFirstPost(job("b", "2026-12-01T00:01:00.000Z")), false);
});

test("消した投稿も過去の投稿として数える", { skip: !testUrl }, async () => {
  await post("a", "2026-12-01T00:00:00.000Z", { deletedAt: "2026-12-01T00:00:30.000Z" });
  assert.equal(await isNagiFirstPost(job("b", "2026-12-01T00:01:00.000Z")), false);
});
