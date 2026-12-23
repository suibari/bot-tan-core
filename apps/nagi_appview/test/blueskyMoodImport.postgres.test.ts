import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_BLUESKY_MOOD_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_bluesky_mood_test
const testUrl = process.env.NAGI_BLUESKY_MOOD_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_bluesky_mood_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_bluesky_mood_test";
}
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
process.env.NAGI_BLUESKY_MOOD_IMPORT_QUEUE_LIMIT = "2";

const database = await import("@bsky-affirmative-bot/database");
const { client, db, nagiBlueskyMoodImports, nagiBlueskyPostMoods } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { eq, is } = await import("drizzle-orm");
const { POST_MOOD_VERSION } = await import("@bsky-affirmative-bot/shared-configs");
const service = await import("../src/services/blueskyMoodImport.js");
const { ApiError } = await import("../src/middleware/errors.js");
const { getDiaries } = await import("../src/queries/diaries.js");
const { putFeatureSwitches } = await import("../src/services/featureSwitches.js");

const skip = testUrl ? false : "NAGI_BLUESKY_MOOD_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const ME = "did:plc:me";
const NOW = new Date("2026-12-09T03:00:00Z");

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
  // upsert の衝突先と、既定値に頼る列だけ本番と揃える。
  await client`alter table nagi.bluesky_mood_imports add primary key (did)`;
  await client`alter table nagi.bluesky_post_moods add primary key (post_uri)`;
  await client`alter table nagi.bluesky_post_moods alter column expressive set default false`;
  await client`alter table nagi.registrations add primary key (did)`;
});
after(() => client.end());
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.bluesky_mood_imports, nagi.bluesky_post_moods, nagi.registrations, nagi.posts,
    nagi.activity_analysis_pauses`;
});

async function register(did: string) {
  await client`insert into nagi.registrations (did, registered_at) values (${did}, now())`;
}

function posts(count: number, did = ME) {
  return Array.from({ length: count }, (_, i) => ({
    uri: `at://${did}/app.bsky.feed.post/p${i}`,
    createdAt: new Date(NOW.getTime() - (i + 1) * 3_600_000),
    text: `投稿${i}`,
  }));
}

const fixedNow = () => NOW;

test("Date を raw パラメータに残さない（期限切れ・完了判定のクエリ）", () => {
  const query = db
    .update(nagiBlueskyMoodImports)
    .set({ state: "done", finishedAt: NOW, updatedAt: NOW })
    .where(eq(nagiBlueskyMoodImports.did, ME))
    .toSQL();
  assert.ok(query.params.every((param) => typeof param !== "object" || param === null));
});

test("開始→取得→採点→完了。本文は採点後に残さず、点は getDiaries の blueskyMoods で返る", { skip }, async () => {
  await register(ME);
  const started = await service.startBlueskyMoodImport(ME, NOW);
  assert.equal(started.state, "queued");
  assert.equal(started.queuePosition, 0);

  // 2回目の開始は何もしない（状態を返すだけ）。
  assert.equal((await service.startBlueskyMoodImport(ME, NOW)).state, "queued");

  const scored: string[] = [];
  const deps = {
    now: fixedNow,
    fetchPosts: async () => posts(6),
    score: async (text: string) => {
      scored.push(text);
      const i = Number(text.replace("投稿", ""));
      if (i === 5) return null; // 採点不能
      return i % 2 ? { valence: -3, expressive: true } : { valence: 0, expressive: false };
    },
  };
  await service.runBlueskyMoodImportTick(deps);
  assert.equal(scored.length, 6);
  // 新しい投稿から採点する。
  assert.equal(scored[0], "投稿0");

  const status = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(status.state, "done");
  assert.equal(status.postCount, 6);
  assert.equal(status.scoredCount, 6);
  assert.equal(status.moodCount, 2); // 投稿1と投稿3（投稿5は採点不能）
  assert.ok(status.windowStart && status.windowEnd);

  const rows = await db.select().from(nagiBlueskyPostMoods);
  assert.ok(rows.every((row) => row.pendingText === null), "採点後に本文を残さない");
  assert.ok(rows.every((row) => row.version === POST_MOOD_VERSION));

  const diaries = await getDiaries({
    actor: ME,
    from: "2026-12-01",
    to: "2026-12-31",
    limit: 10,
    moods: true,
    blueskyMoods: true,
    viewerDid: ME,
  });
  assert.equal(diaries.moods?.length, 0);
  assert.equal(diaries.blueskyMoods?.length, 2);
  assert.ok(diaries.blueskyMoods?.every((mood) => mood.source === "bluesky" && mood.valence === -3));
  assert.ok(!("text" in (diaries.blueskyMoods?.[0] ?? {})), "本文の抜粋は返さない");
  // Bluesky の点しか無い日にも窓を添える。
  assert.deepEqual(
    diaries.moodDayWindows?.map((window) => window.date),
    [...new Set(diaries.blueskyMoods!.map((mood) => mood.date))],
  );
  // 旧クライアント（blueskyMoods を付けない）には混ぜない。
  const legacy = await getDiaries({
    actor: ME,
    from: "2026-12-01",
    to: "2026-12-31",
    limit: 10,
    moods: true,
    viewerDid: ME,
  });
  assert.equal(legacy.blueskyMoods, undefined);

  // 完了後の開始は作り直さない。
  assert.equal((await service.startBlueskyMoodImport(ME, NOW)).state, "done");

  // 削除で点は消え、未開始に見える。すぐには開始し直せない。
  const deleted = await service.deleteBlueskyMoodImport(ME, NOW);
  assert.equal(deleted.state, "none");
  assert.equal(deleted.postCount, 0);
  assert.ok(deleted.retryAfter);
  assert.equal((await db.select().from(nagiBlueskyPostMoods)).length, 0);
  // 再開始の間隔は1時間（オーナー決定）。59分後はまだ断り、Retry-After は残りの秒数。
  assert.equal(service.BLUESKY_MOOD_RESTART_COOLDOWN_MS, 60 * 60_000);
  assert.equal(deleted.retryAfter, new Date(NOW.getTime() + 60 * 60_000).toISOString());
  await assert.rejects(service.startBlueskyMoodImport(ME, new Date(NOW.getTime() + 59 * 60_000)), (error) =>
    error instanceof ApiError && error.status === 429 && error.retryAfterSeconds === 60,
  );
  const later = new Date(NOW.getTime() + service.BLUESKY_MOOD_RESTART_COOLDOWN_MS + 1);
  assert.equal((await service.startBlueskyMoodImport(ME, later)).state, "queued");
});

test("投稿が5件未満なら作らない", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  let scoredCount = 0;
  await service.runBlueskyMoodImportTick({
    now: fixedNow,
    fetchPosts: async () => posts(4),
    score: async () => {
      scoredCount += 1;
      return { valence: 2, expressive: true };
    },
  });
  const status = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(status.state, "insufficient");
  assert.equal(status.error, "too_few_posts");
  assert.equal(status.postCount, 0);
  assert.equal(scoredCount, 0);
});

test("採点の途中で取り消すと、採点済みの分も含めて何も残さない", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  const deps = {
    now: fixedNow,
    fetchPosts: async () => posts(30),
    score: async () => ({ valence: 2, expressive: true }),
  };
  await service.fetchNextImport(deps);
  assert.equal(await service.scorePendingBlueskyMoods(deps, 5), 5);
  const mid = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(mid.state, "scoring");
  assert.equal(mid.postCount, 30);
  assert.equal(mid.scoredCount, 5);

  const canceled = await service.cancelBlueskyMoodImport(ME, NOW);
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.postCount, 0);
  // 取り消し後の tick は何も採点しない。
  assert.equal(await service.scorePendingBlueskyMoods(deps), 0);
});

test("取得中に取り消されたら、取得結果を書き込まない", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  await service.fetchNextImport({
    now: fixedNow,
    fetchPosts: async () => {
      await service.cancelBlueskyMoodImport(ME, NOW);
      return posts(10);
    },
    score: async () => null,
  });
  assert.equal((await service.getBlueskyMoodImport(ME, NOW)).state, "canceled");
  assert.equal((await db.select().from(nagiBlueskyPostMoods)).length, 0);
});

test("Ollama の失敗は保存せずに打ち切り、次の tick で続きから採点する", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  let calls = 0;
  const deps = {
    now: fixedNow,
    fetchPosts: async () => posts(6),
    score: async () => {
      calls += 1;
      if (calls === 3) throw new Error("ECONNREFUSED");
      return { valence: 1, expressive: true };
    },
  };
  await service.runBlueskyMoodImportTick(deps);
  const mid = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(mid.state, "scoring");
  assert.equal(mid.scoredCount, 2);
  await service.runBlueskyMoodImportTick(deps);
  assert.equal((await service.getBlueskyMoodImport(ME, NOW)).state, "done");
});

test("取得の失敗は再試行し、400 は再試行せずに failed にする", { skip }, async () => {
  const { BlueskyFetchError } = await import("../src/services/blueskyAuthorPosts.js");
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  const failing = (permanent: boolean) => ({
    now: fixedNow,
    fetchPosts: async (): Promise<never> => {
      throw new BlueskyFetchError("x", permanent);
    },
    score: async () => null,
  });
  await service.fetchNextImport(failing(false));
  const [row] = await db.select().from(nagiBlueskyMoodImports);
  assert.equal(row?.state, "queued");
  assert.equal(row?.attempts, 1);
  assert.ok(row?.nextAttemptAt && row.nextAttemptAt > NOW);
  // 待ち時間の間は取りに行かない。
  assert.equal(await service.fetchNextImport(failing(false)), false);

  await db
    .update(nagiBlueskyMoodImports)
    .set({ nextAttemptAt: null })
    .where(eq(nagiBlueskyMoodImports.did, ME));
  await service.fetchNextImport(failing(true));
  const status = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(status.state, "failed");
  assert.equal(status.error, "actor_unavailable");
});

test("利用登録の無い人は始められず、待ちが上限なら断る", { skip }, async () => {
  await assert.rejects(service.startBlueskyMoodImport(ME, NOW), (error) =>
    error instanceof ApiError && error.status === 403,
  );
  for (const did of ["did:plc:a", "did:plc:b", ME]) await register(did);
  await service.startBlueskyMoodImport("did:plc:a", NOW);
  const b = await service.startBlueskyMoodImport("did:plc:b", new Date(NOW.getTime() + 1));
  assert.equal(b.queuePosition, 1);
  await assert.rejects(service.startBlueskyMoodImport(ME, NOW), (error) =>
    error instanceof ApiError && error.status === 429 && error.error === "queue_full",
  );
});

// アクティビティ解析（#407）。止めているあいだは始めない。途中なら残さず止め、完了した分は残す。
test("アクティビティ解析を止めると、途中の取り込みは何も残さず止まり、止めている間は始められない", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  const deps = {
    now: fixedNow,
    fetchPosts: async () => posts(30),
    score: async () => ({ valence: 2, expressive: true }),
  };
  await service.fetchNextImport(deps);
  assert.equal(await service.scorePendingBlueskyMoods(deps, 5), 5);

  await putFeatureSwitches(ME, { activityAnalysis: false }, NOW);
  const stopped = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(stopped.state, "canceled");
  assert.equal(stopped.postCount, 0);
  assert.equal(await service.scorePendingBlueskyMoods(deps), 0);

  const later = new Date(NOW.getTime() + 2 * 3_600_000);
  await assert.rejects(service.startBlueskyMoodImport(ME, later), (error) =>
    error instanceof ApiError && error.status === 409 && error.error === "activity_analysis_paused",
  );
  await putFeatureSwitches(ME, { activityAnalysis: true }, later);
  assert.equal((await service.startBlueskyMoodImport(ME, later)).state, "queued");
});

test("完了した取り込みは、アクティビティ解析を止めても残す", { skip }, async () => {
  await register(ME);
  await service.startBlueskyMoodImport(ME, NOW);
  const deps = {
    now: fixedNow,
    fetchPosts: async () => posts(6),
    score: async () => ({ valence: 2, expressive: true }),
  };
  await service.runBlueskyMoodImportTick(deps);
  assert.equal((await service.getBlueskyMoodImport(ME, NOW)).state, "done");

  await putFeatureSwitches(ME, { activityAnalysis: false }, NOW);
  const kept = await service.getBlueskyMoodImport(ME, NOW);
  assert.equal(kept.state, "done");
  assert.equal(kept.scoredCount, 6);
});
