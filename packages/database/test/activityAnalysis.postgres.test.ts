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

const database = await import("../src/index.js");
const { client, db, nagiPosts } = database;
const { and, eq } = await import("drizzle-orm");

before(async () => {
  if (!testUrl) return;
  await client`create schema if not exists nagi`;
  await client`drop table if exists nagi.activity_analysis_pauses`;
  // 本番と同じ制約（1人1つの開いた期間・範囲の CHECK）で作る。
  await client`create table nagi.activity_analysis_pauses (
    did text not null,
    started_at timestamptz not null,
    ended_at timestamptz,
    primary key (did, started_at),
    constraint nagi_activity_analysis_pauses_range check (ended_at is null or ended_at >= started_at)
  )`;
  await client`create unique index nagi_activity_analysis_pauses_open_idx
    on nagi.activity_analysis_pauses (did) where ended_at is null`;
  await client`drop table if exists nagi.posts`;
  await client`create table nagi.posts (
    uri text primary key, did text not null, record_created_at timestamptz not null
  )`;
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.activity_analysis_pauses, nagi.posts`;
});
after(() => client.end());

const alice = "did:plc:alice";
const bob = "did:plc:bob";
const periods = async (did: string) =>
  (
    await client`select started_at, ended_at from nagi.activity_analysis_pauses
      where did = ${did} order by started_at`
  ).map((row) => ({
    started_at: new Date(row.started_at),
    ended_at: row.ended_at === null ? null : new Date(row.ended_at),
  }));

test("止める・再開するは、すでにその状態なら何もしない", { skip: !testUrl }, async () => {
  assert.equal(await database.isActivityAnalysisPaused(alice), false);
  assert.equal(await database.setActivityAnalysisEnabled(alice, true), false);
  assert.equal(await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-01T00:00:00Z")), true);
  assert.equal(await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-02T00:00:00Z")), false);
  assert.equal(await database.isActivityAnalysisPaused(alice), true);
  assert.equal(await database.setActivityAnalysisEnabled(alice, true, new Date("2026-12-03T00:00:00Z")), true);
  assert.equal(await database.isActivityAnalysisPaused(alice), false);
  assert.deepEqual(await periods(alice), [
    { started_at: new Date("2026-12-01T00:00:00Z"), ended_at: new Date("2026-12-03T00:00:00Z") },
  ]);
});

test("同時に止めても、開いた期間は1つだけ", { skip: !testUrl }, async () => {
  const now = new Date("2026-12-01T00:00:00Z");
  const results = await Promise.all([
    database.setActivityAnalysisEnabled(alice, false, now),
    database.setActivityAnalysisEnabled(alice, false, new Date(now.getTime() + 1)),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await periods(alice)).length, 1);
});

test("時計が戻っても、再開の時刻は止めた時刻より前にならない", { skip: !testUrl }, async () => {
  await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-02T00:00:00Z"));
  await database.setActivityAnalysisEnabled(alice, true, new Date("2026-12-01T00:00:00Z"));
  const [period] = await periods(alice);
  assert.deepEqual(period.ended_at, period.started_at);
});

test("止めている人だけを集合で返す", { skip: !testUrl }, async () => {
  await database.setActivityAnalysisEnabled(alice, false);
  await database.setActivityAnalysisEnabled(bob, false);
  await database.setActivityAnalysisEnabled(bob, true);
  assert.deepEqual([...(await database.pausedActivityAnalysisDids([alice, bob, alice]))], [alice]);
  assert.deepEqual([...(await database.pausedActivityAnalysisDids([]))], []);
});

test("止めていた期間の投稿だけを外す（開始を含み、再開の時刻は含まない）。実ドライバを通す", { skip: !testUrl }, async () => {
  await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-01T09:00:00Z"));
  await database.setActivityAnalysisEnabled(alice, true, new Date("2026-12-01T18:00:00Z"));
  await database.setActivityAnalysisEnabled(alice, false, new Date("2026-12-02T09:00:00Z"));
  const posts = [
    ["a1", alice, "2026-12-01T08:59:59Z"],
    ["a2", alice, "2026-12-01T09:00:00Z"],
    ["a3", alice, "2026-12-01T17:59:59Z"],
    ["a4", alice, "2026-12-01T18:00:00Z"],
    ["a5", alice, "2026-12-02T12:00:00Z"],
    ["b1", bob, "2026-12-01T12:00:00Z"],
  ] as const;
  for (const [uri, did, at] of posts)
    await client`insert into nagi.posts (uri, did, record_created_at) values (${uri}, ${did}, ${at})`;
  const condition = database.outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt);
  const query = db.select({ uri: nagiPosts.uri }).from(nagiPosts).where(condition).orderBy(nagiPosts.uri);
  // Date を raw のパラメータに残さない（AGENTS.md「Database timestamp parameters」）。
  assert.ok(query.toSQL().params.every((param) => !(param instanceof Date)));
  assert.deepEqual((await query).map((row) => row.uri), ["a1", "a4", "b1"]);

  const active = await db
    .select({ uri: nagiPosts.uri })
    .from(nagiPosts)
    .where(and(eq(nagiPosts.uri, "b1"), database.activityAnalysisActiveNow(nagiPosts.did)));
  assert.equal(active.length, 1);
  const paused = await db
    .select({ uri: nagiPosts.uri })
    .from(nagiPosts)
    .where(and(eq(nagiPosts.uri, "a1"), database.activityAnalysisActiveNow(nagiPosts.did)));
  assert.equal(paused.length, 0);
});

const at = (base: string, ms: number) => new Date(new Date(base).getTime() + ms);
const posted = async (did: string) => {
  const condition = database.outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt);
  return (
    await db.select({ uri: nagiPosts.uri }).from(nagiPosts).where(and(eq(nagiPosts.did, did), condition)).orderBy(nagiPosts.uri)
  ).map((row) => row.uri);
};

test("OFF→ON を短い間隔で繰り返しても、期間の行は1つのまま（台帳259）", { skip: !testUrl }, async () => {
  const base = "2026-12-01T09:00:00Z";
  for (let i = 0; i < 100; i++) {
    assert.equal(await database.setActivityAnalysisEnabled(alice, false, at(base, i * 2_000)), true);
    assert.equal(await database.setActivityAnalysisEnabled(alice, true, at(base, i * 2_000 + 1_000)), true);
  }
  assert.deepEqual(await periods(alice), [{ started_at: new Date(base), ended_at: at(base, 199_000) }]);
  assert.equal(await database.isActivityAnalysisPaused(alice), false);
});

test("再開してから間を置いて止め直したら、別の期間になる（あいだの投稿は材料に戻る）", { skip: !testUrl }, async () => {
  const window = database.ACTIVITY_ANALYSIS_PAUSE_MERGE_MS;
  const base = "2026-12-01T09:00:00Z";
  await database.setActivityAnalysisEnabled(alice, false, new Date(base));
  await database.setActivityAnalysisEnabled(alice, true, at(base, 60_000));
  // 再開からちょうど窓の長さ（境界は含む）なら開き直す。
  await database.setActivityAnalysisEnabled(alice, false, at(base, 60_000 + window));
  await database.setActivityAnalysisEnabled(alice, true, at(base, 120_000 + window));
  assert.equal((await periods(alice)).length, 1);
  // 窓を過ぎてから止めると、新しい期間を足す。
  await database.setActivityAnalysisEnabled(alice, false, at(base, 120_000 + 2 * window + 1));
  assert.deepEqual(await periods(alice), [
    { started_at: new Date(base), ended_at: at(base, 120_000 + window) },
    { started_at: at(base, 120_000 + 2 * window + 1), ended_at: null },
  ]);
  await client`insert into nagi.posts (uri, did, record_created_at)
    values ('gap', ${alice}, ${at(base, 120_000 + window + 1).toISOString()})`;
  assert.deepEqual(await posted(alice), ["gap"]);
});

test("期間の行は上限までで、超えたら古い期間をまとめる。止めていた期間の投稿は外したまま", { skip: !testUrl }, async () => {
  const max = database.ACTIVITY_ANALYSIS_PAUSE_MAX_PERIODS;
  const hour = 3_600_000;
  const base = "2026-12-01T00:00:00Z";
  const rounds = max + 10;
  for (let i = 0; i < rounds; i++) {
    // 止めて1時間後に再開、さらに1時間後にまた止める（窓より長いので、まとめなければ毎回1行増える）。
    await database.setActivityAnalysisEnabled(alice, false, at(base, i * 2 * hour));
    await database.setActivityAnalysisEnabled(alice, true, at(base, (i * 2 + 1) * hour));
    await client`insert into nagi.posts (uri, did, record_created_at) values
      (${`paused-${String(i).padStart(3, "0")}`}, ${alice}, ${at(base, i * 2 * hour + hour / 2).toISOString()}),
      (${`resumed-${String(i).padStart(3, "0")}`}, ${alice}, ${at(base, (i * 2 + 1) * hour + hour / 2).toISOString()})`;
  }
  await database.setActivityAnalysisEnabled(alice, false, at(base, rounds * 2 * hour));
  const rows = await periods(alice);
  assert.equal(rows.length, max);
  assert.equal(rows.at(-1)?.ended_at, null, "止めている期間はまとめない");
  const kept = await posted(alice);
  // 止めていた期間の投稿は1件も材料に戻らない。
  assert.ok(kept.every((uri) => uri.startsWith("resumed-")));
  // 最近の再開していた時間の投稿は、そのまま材料になる。
  assert.ok(kept.includes(`resumed-${String(rounds - 1).padStart(3, "0")}`));
  // ほかの人の期間には触らない。
  assert.deepEqual(await periods(bob), []);
});

test("日記の面: 止めている人は Nagi にせず、日記モードなら Bluesky", () => {
  const decide = database.decideDiarySurface;
  assert.equal(decide({ hasNagiPosts: true, blueskyDiary: false }), "nagi");
  assert.equal(decide({ hasNagiPosts: true, blueskyDiary: true, activityAnalysisPaused: true }), "bsky");
  assert.equal(decide({ hasNagiPosts: true, blueskyDiary: false, activityAnalysisPaused: true }), "none");
  assert.equal(decide({ hasNagiPosts: false, blueskyDiary: true, activityAnalysisPaused: false }), "bsky");
});
