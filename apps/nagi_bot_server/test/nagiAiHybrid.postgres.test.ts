import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての DB 専用。アプリの DB に対してフィクスチャを流さない。
// Drizzle と postgres.js の実ドライバを通す（timestamp を sql テンプレートへ直接入れていないことの確認を兼ねる）。
const testUrl = process.env.NAGI_AI_HYBRID_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_ai_hybrid_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_ai_hybrid_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:bot";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const {
  loadNagiHybridBlockers,
  markNagiHybridGeminiFailed,
  measureNagiReplyCongestion,
  recordNagiHybridEvent,
  reserveNagiHybridGemini,
} = await import("../src/nagiAiHybrid.js");

const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const tables = [
  database.nagiBotReplyJobs,
  database.nagiPosts,
  database.nagiAgeAssurance,
  database.nagiRegistrations,
  database.followers,
  database.nagiAiHybridEvents,
];

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of tables) {
    const { schema = "public", name, columns } = getTableConfig(table as any);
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
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.bot_reply_jobs, nagi.posts, nagi.age_assurance, nagi.registrations, affirmative_bot.followers, nagi.ai_hybrid_events`;
});
after(() => client.end());

const now = new Date("2027-02-01T00:00:00Z");
const did = "did:plc:alice";
const uriOf = (rkey: string) => `at://${did}/com.suibari.nagi.post/${rkey}`;

async function replyJob(rkey: string, state: string, nextAttemptAt: string, lease: string | null = null) {
  await client`insert into nagi.bot_reply_jobs
    (source_uri, source_cid, author_did, record_json, state, attempts, next_attempt_at, lease_expires_at, created_at, updated_at)
    values (${uriOf(rkey)}, 'cid', ${did}, '{}', ${state}, 0, ${nextAttemptAt}, ${lease}, ${nextAttemptAt}, ${nextAttemptAt})`;
}

async function post(rkey: string, kossori = false) {
  await client`insert into nagi.posts (uri, cid, rkey, did, text, kossori, record_created_at, indexed_at)
    values (${uriOf(rkey)}, 'cid', ${rkey}, ${did}, 'text', ${kossori}, now(), now())`;
}

test("キューの長さは自分以外の今すぐ処理できる件数。待ちは処理できる状態になってからの秒数", { skip: !testUrl }, async () => {
  await replyJob("self", "pending", "2027-01-31T23:57:00Z");
  await replyJob("due", "pending", "2027-01-31T23:59:00Z");
  await replyJob("future", "pending", "2027-02-01T00:05:00Z");
  await replyJob("stale", "processing", "2027-01-31T23:00:00Z", "2027-01-31T23:30:00Z");
  await replyJob("leased", "processing", "2027-01-31T23:00:00Z", "2027-02-01T00:10:00Z");
  await replyJob("done", "posted", "2027-01-31T23:00:00Z");

  const congestion = await measureNagiReplyCongestion(
    { sourceUri: uriOf("self"), nextAttemptAt: new Date("2027-01-31T23:57:00Z") },
    now,
  );
  assert.deepEqual(congestion, { queueLength: 2, waitSeconds: 180 });
});

test("送れない理由：公開の Nagi 投稿で、成人と申告済みなら空", { skip: !testUrl }, async () => {
  await post("public");
  await client`insert into nagi.age_assurance (did, birth_date, source, assured_at) values (${did}, '1990-01-01', 'self', now())`;
  await client`insert into nagi.registrations (did, registered_at, terms_version) values (${did}, now(), '2027-01-01')`;
  const job = { sourceUri: uriOf("public"), authorDid: did, recordJson: { text: "x" } };

  assert.deepEqual(await loadNagiHybridBlockers(job, { requiredTermsVersion: null }, now), []);
  assert.deepEqual(await loadNagiHybridBlockers(job, { requiredTermsVersion: "2027-01-01" }, now), []);
  assert.deepEqual(
    await loadNagiHybridBlockers(job, { requiredTermsVersion: "2027-03-01" }, now),
    ["terms_not_accepted"],
  );
  // Bluesky 側で18歳未満の印がある人は未成年
  await client`insert into affirmative_bot.followers (did, is_u18, created_at, updated_at) values (${did}, 1, now(), now())`;
  assert.deepEqual(await loadNagiHybridBlockers(job, { requiredTermsVersion: null }, now), ["minor"]);
});

test("送れない理由：こっそり・ルートがこっそり・未取り込み・他のコレクションは非公開、未申告は年齢未確認", { skip: !testUrl }, async () => {
  await post("secret", true);
  await post("reply");
  const blockers = (sourceUri: string, recordJson: unknown = {}) =>
    loadNagiHybridBlockers({ sourceUri, authorDid: did, recordJson }, { requiredTermsVersion: null }, now);

  assert.deepEqual(await blockers(uriOf("secret")), ["private_post", "age_unverified"]);
  assert.deepEqual(
    await blockers(uriOf("reply"), { reply: { root: { uri: uriOf("secret") } } }),
    ["private_post", "age_unverified"],
  );
  assert.deepEqual(await blockers(uriOf("missing")), ["private_post", "age_unverified"]);
  assert.deepEqual(
    await blockers(`at://${did}/com.suibari.trilinesat.diary/3abc`),
    ["private_post", "age_unverified"],
  );
  await client`insert into nagi.age_assurance (did, birth_date, source, assured_at) values (${did}, '2012-05-05', 'self', now())`;
  assert.deepEqual(await blockers(uriOf("reply")), ["minor"]);
});

test("1日の上限：直近24時間に送った回数（失敗も含む）で数え、超えたらローカルとして記録する", { skip: !testUrl }, async () => {
  const input = {
    mode: "auto",
    reasons: ["queue"] as const,
    blockers: [] as const,
    congestion: { queueLength: 11, waitSeconds: 3 },
    sourceUri: uriOf("a"),
  };
  // 24時間より前の送信は数えない
  await recordNagiHybridEvent({ ...input, outcome: "gemini" }, new Date("2027-01-30T23:00:00Z"));
  // observe の記録は数えない
  await recordNagiHybridEvent({ ...input, outcome: "observed" }, now);

  const first = await reserveNagiHybridGemini(input, 2, now);
  assert.equal(typeof first, "number");
  await markNagiHybridGeminiFailed(first!, new Error("503 unavailable"));
  const second = await reserveNagiHybridGemini(input, 2, now);
  assert.equal(typeof second, "number");
  assert.equal(await reserveNagiHybridGemini(input, 2, now), undefined);

  const rows = await client`select outcome, reasons, queue_length, error from nagi.ai_hybrid_events order by id`;
  assert.deepEqual(
    rows.map((row) => row.outcome),
    ["gemini", "observed", "gemini_failed", "gemini", "local_daily_limit"],
  );
  assert.deepEqual(rows[2].reasons, ["queue"]);
  assert.equal(rows[2].queue_length, 11);
  assert.match(rows[2].error, /503 unavailable/);
});

test("30日より古い記録は書き込みのついでに消す", { skip: !testUrl }, async () => {
  const input = {
    mode: "observe",
    outcome: "observed" as const,
    reasons: ["wait"] as const,
    blockers: [] as const,
    congestion: { queueLength: 0, waitSeconds: 130 },
    sourceUri: uriOf("a"),
  };
  await recordNagiHybridEvent(input, new Date("2026-12-01T00:00:00Z"));
  await recordNagiHybridEvent(input, now);
  const [{ n }] = await client`select count(*)::int as n from nagi.ai_hybrid_events`;
  assert.equal(n, 1);
});
