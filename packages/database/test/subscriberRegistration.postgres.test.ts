import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての DB 専用（diaryJobs.postgres.test.ts と同じ DB。同時には流さないこと）。
const testUrl = process.env.NAGI_MOOD_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_mood_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_mood_test";
}

const { client, registerSubscriberIfAbsent } = await import("../src/index.js");

const DID = "did:plc:qcwhrvzx6wmi5hz775uyi6fh";

before(async () => {
  if (!testUrl) return;
  // did / discord_id の unique 制約が要るので、本番と同じ形で作り直す。
  await client.unsafe(`create schema if not exists affirmative_bot`);
  await client.unsafe(`drop table if exists affirmative_bot.subscribers`);
  await client.unsafe(`
    create table affirmative_bot.subscribers (
      id serial primary key,
      discord_id text unique,
      did text unique not null,
      status text default 'active' not null,
      created_at timestamp default now() not null,
      updated_at timestamp default now() not null
    )
  `);
});

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate affirmative_bot.subscribers`;
});

after(async () => {
  await client.end();
});

test("新しい DID は discord_id なし・active で入る", { skip: !testUrl }, async () => {
  const result = await registerSubscriberIfAbsent(DID);
  assert.deepEqual(result, { created: true, subscriber: { did: DID, discordId: null, status: "active" } });
  const rows = await client`select did, discord_id, status from affirmative_bot.subscribers`;
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ did: DID, discord_id: null, status: "active" }]);
});

test("既存の行は書き換えず、いまの status と discord_id を返す", { skip: !testUrl }, async () => {
  await client`
    insert into affirmative_bot.subscribers (did, discord_id, status, updated_at)
    values (${DID}, '1234', 'inactive', '2026-01-01 00:00:00')
  `;
  const result = await registerSubscriberIfAbsent(DID);
  assert.deepEqual(result, { created: false, subscriber: { did: DID, discordId: "1234", status: "inactive" } });
  const [row] = await client`
    select discord_id, status, updated_at::text as updated_at from affirmative_bot.subscribers
  `;
  assert.deepEqual({ ...row }, { discord_id: "1234", status: "inactive", updated_at: "2026-01-01 00:00:00" });
});

test("2回流しても1行のまま（冪等）", { skip: !testUrl }, async () => {
  assert.equal((await registerSubscriberIfAbsent(DID)).created, true);
  assert.equal((await registerSubscriberIfAbsent(DID)).created, false);
  const [{ count }] = await client`select count(*)::int as count from affirmative_bot.subscribers`;
  assert.equal(count, 1);
});
