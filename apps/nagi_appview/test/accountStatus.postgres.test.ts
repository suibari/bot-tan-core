import assert from "node:assert/strict";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_ACCOUNT_STATUS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_account_status_test
const testUrl = process.env.NAGI_ACCOUNT_STATUS_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_account_status_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL =
    "postgres://user:pass@localhost:5432/nagi_account_status_test";
}
process.env.NAGI_BOT_DID = "did:plc:accountstatusbot";
// 日記の PDS 側の後始末（bot サーバー）は呼べなくても削除は続く。すぐ失敗する宛先にしておく。
process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const { applyAccountState } = await import("../src/ingest/accountStatus.js");
const { buildFeedItems, fetchPostRows, getTimeline } = await import(
  "../src/queries/timeline.js"
);
const { getActorProfile } = await import("../src/queries/profile.js");
const { resolveActorDid } = await import("../src/queries/actors.js");

const skip = testUrl ? false : "NAGI_ACCOUNT_STATUS_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const BOT = "did:plc:accountstatusbot";
const ALICE = "did:plc:alice";
const GONE = "did:plc:gone";
const QUIET = "did:plc:quiet";
const NEWCOMER = "did:plc:newcomer";
const PDS = new URL("https://pds.example.com");
const postUri = (did: string, key: string) => `at://${did}/com.suibari.nagi.post/${key}`;
const wire = (value: unknown) => JSON.parse(JSON.stringify(value));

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
  // 状態の反映は did で upsert する。
  await client`alter table nagi.actors add primary key (did)`;

  const actor = (did: string, handle: string) =>
    client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
      values (${did}, ${handle}, 'https://pds.example.com', 'active', now())`;
  const profile = (did: string, displayName: string) =>
    client`insert into nagi.profiles (did, display_name, description, avatar_cid, moderation_labels, created_at, indexed_at)
      values (${did}, ${displayName}, '自己紹介', 'bafyavatar', '{}', now(), now())`;
  const register = (did: string) =>
    client`insert into nagi.registrations (did, registered_at, terms_version)
      values (${did}, now(), 'test')`;
  const post = (did: string, key: string, text: string, at: string, root?: string) =>
    client`insert into nagi.posts
      (uri, cid, rkey, did, text, record_created_at, indexed_at, moderation_labels, self_labels,
       moderation_version, kossori, appview_only, edited, quote_valid, record_json, reply_root_uri, reply_parent_uri)
      values (${postUri(did, key)}, 'cid', ${key}, ${did}, ${text}, ${at}::timestamptz, ${at}::timestamptz,
        '{}', '{}', 'legacy', false, false, false, false, '{}', ${root ?? null}, ${root ?? null})`;

  for (const [did, handle, name] of [
    [ALICE, "alice.test", "アリス"],
    [GONE, "gone.test", "消えた人"],
    [QUIET, "quiet.test", "おやすみ中"],
  ] as const) {
    await actor(did, handle);
    await profile(did, name);
    await register(did);
  }
  await actor(BOT, "bot.test");
  await profile(BOT, "botたん");
  // アリスのスレッドに、停止する人が最後に返信している。
  await post(ALICE, "root", "アリスの投稿", "2026-12-01T00:00:00Z");
  await post(QUIET, "reply", "停止する人の返信", "2026-12-01T01:00:00Z", postUri(ALICE, "root"));
  await post(QUIET, "own", "停止する人の投稿", "2026-12-01T02:00:00Z");
  await post(GONE, "own", "削除する人の投稿", "2026-12-01T03:00:00Z");
  await post(BOT, "own", "botたんの投稿", "2026-12-01T04:00:00Z");
});
after(() => client.end());

test("停止・凍結は消さずに status を変え、復帰で戻す", { skip }, async () => {
  assert.equal(
    await applyAccountState(QUIET, { kind: "inactive", status: "deactivated", pds: PDS }),
    "inactive",
  );
  let [row] = await client`select status from nagi.actors where did = ${QUIET}`;
  assert.equal(row.status, "deactivated");
  const [{ count }] = await client`select count(*)::int as count from nagi.posts where did = ${QUIET}`;
  assert.equal(count, 2);

  // actors の行がまだ無い人も、状態は残す（handle は解決ワーカーが後で埋める）。
  await applyAccountState(NEWCOMER, { kind: "inactive", status: "takendown", pds: PDS });
  [row] = await client`select handle, pds_url, status from nagi.actors where did = ${NEWCOMER}`;
  assert.deepEqual({ ...row }, { handle: NEWCOMER, pds_url: "https://pds.example.com", status: "takendown" });

  await applyAccountState(NEWCOMER, { kind: "active", pds: PDS });
  [row] = await client`select status from nagi.actors where did = ${NEWCOMER}`;
  assert.equal(row.status, "active");
});

test("停止中の人の投稿は一覧から消え、スレッドは他の人の投稿で残る", { skip }, async () => {
  await applyAccountState(QUIET, { kind: "inactive", status: "deactivated", pds: PDS });
  const flat = await getTimeline({ limit: 20 });
  const uris = flat.items.map((item) => item.uri);
  assert.ok(uris.includes(postUri(ALICE, "root")));
  assert.ok(!uris.includes(postUri(QUIET, "own")));
  assert.ok(!uris.includes(postUri(QUIET, "reply")));

  // 会話グループ: 停止した人の返信が最新でも、アリスのスレッドは消えない。
  const grouped = await getTimeline({ limit: 20, group: true });
  assert.ok(grouped.items.some((item) => item.uri === postUri(ALICE, "root")));

  // プロフィールの投稿一覧も空になる。
  const own = await getTimeline({ limit: 20, actorDid: QUIET });
  assert.deepEqual(own.items, []);
});

test("スレッドの中では停止中の人の投稿を「表示できません」の印にし、名前も出さない", { skip }, async () => {
  await applyAccountState(QUIET, { kind: "inactive", status: "deactivated", pds: PDS });
  const [item] = await buildFeedItems(await fetchPostRows([postUri(QUIET, "reply")]));
  const view = wire(item);
  assert.equal(view.text, "");
  assert.equal(view.deleted, true);
  assert.equal(view.unavailableReason, "account-inactive");
  assert.deepEqual(view.reactions, []);
  assert.deepEqual(view.author, {
    did: QUIET,
    handle: "quiet.test",
    accountStatus: "deactivated",
    isBot: false,
  });
});

test("停止中のプロフィールは 404 にせず「停止中のアカウント」の最小限を返す", { skip }, async () => {
  await applyAccountState(QUIET, { kind: "inactive", status: "suspended", pds: PDS });
  assert.deepEqual(wire(await getActorProfile(QUIET)), {
    did: QUIET,
    handle: "quiet.test",
    accountStatus: "suspended",
    isBot: false,
    postCount: 0,
  });
  // handle での指定はプロフィールだけが停止中の人も引ける。
  assert.equal(await resolveActorDid("quiet.test", { includeInactive: true }), QUIET);
  await assert.rejects(resolveActorDid("quiet.test"), /Actor not found/);
});

test("botたんは状態を変えない", { skip }, async () => {
  assert.equal(
    await applyAccountState(BOT, { kind: "inactive", status: "takendown", pds: PDS }),
    "skipped",
  );
  const [row] = await client`select status from nagi.actors where did = ${BOT}`;
  assert.equal(row.status, "active");
  const flat = await getTimeline({ limit: 20 });
  assert.ok(flat.items.some((item) => item.uri === postUri(BOT, "own")));
});

test("削除が確かめられたら退会と同じく消し、登録者からも外れる", { skip }, async () => {
  const originalError = console.error;
  console.error = () => {}; // bot サーバーへの日記の後始末が失敗するログを黙らせる
  try {
    assert.equal(
      await applyAccountState(GONE, { kind: "deleted", reason: "getRepoStatus: RepoNotFound" }),
      "deleted",
    );
  } finally {
    console.error = originalError;
  }
  const counts = async (table: string) => {
    const [{ count }] = await client.unsafe(
      `select count(*)::int as count from nagi.${table} where did = $1`,
      [GONE],
    );
    return count;
  };
  for (const table of ["registrations", "profiles", "posts", "actors"])
    assert.equal(await counts(table), 0, table);
  // ほかの人（アリス・停止中の人）の登録は残る。
  const [{ count }] = await client`select count(*)::int as count from nagi.registrations`;
  assert.equal(count, 2);
});
