import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_REPORT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_report_test
const testUrl = process.env.NAGI_REPORT_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_report_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_report_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const { createReport, getReactionSenders } = await import("../src/queries/reports.js");

const skip = testUrl ? false : "NAGI_REPORT_TEST_DATABASE_URL が未設定";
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
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.posts, nagi.reactions, nagi.mutes, nagi.operator_actions`;
});
after(() => client.end());

const me = "did:plc:me";
const post = `at://${me}/com.suibari.nagi.post/p`;

async function seedPost() {
  await client`insert into nagi.posts (uri, cid, rkey, did, text, moderation_labels, self_labels,
      kossori, record_created_at, indexed_at, quote_valid, appview_only, edited)
    values (${post}, 'cid', 'p', ${me}, 't', '{}', '{}', false, now(), now(), false, false, false)`;
}
async function react(did: string, emoji: string, minute: number) {
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.reaction/${emoji}${minute}`}, 'cid', ${did}, ${post},
      ${emoji}, ${emoji}, now(), ${new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString()})`;
}

test("所有者には6人以上・ミュートした相手も含めて全員を新しい順で返す（API-16）", { skip }, async () => {
  await seedPost();
  for (let i = 0; i < 7; i++) await react(`did:plc:u${i}`, "🎉", i);
  await react("did:plc:u0", "👀", 10);
  await react(me, "🎉", 11);
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at)
    values (${me}, 'actor', 'did:plc:u3', now())`;

  const { senders } = await getReactionSenders(me, post);
  assert.deepEqual(
    senders.map((s) => s.actor.did),
    ["did:plc:u0", "did:plc:u6", "did:plc:u5", "did:plc:u4", "did:plc:u3", "did:plc:u2", "did:plc:u1"],
  );
  assert.deepEqual(senders[0].reactions.map((r) => r.emoji), ["👀", "🎉"]);
});

test("所有者以外には NotFound を返す", { skip }, async () => {
  await seedPost();
  await react("did:plc:u0", "🎉", 0);
  await assert.rejects(getReactionSenders("did:plc:other", post), { status: 404 });
});

test("運営が非表示にした送り手は通報候補に出さない", { skip }, async () => {
  await seedPost();
  await react("did:plc:u0", "🎉", 0);
  await react("did:plc:u1", "🎉", 1);
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor, created_at)
    values ('reaction', ${`did:plc:u0 ${post}`}, 'hide', 'moderator fixture', now())`;
  const { senders } = await getReactionSenders(me, post);
  assert.deepEqual(senders.map((sender) => sender.actor.did), ["did:plc:u1"]);
  await assert.rejects(
    createReport(me, { subject: { uri: post, reactor: "did:plc:u0" }, reason: "spam" }),
    { status: 404 },
  );
});
