import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_GET_PROFILES_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_get_profiles_test
const testUrl = process.env.NAGI_GET_PROFILES_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_get_profiles_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL =
    "postgres://user:pass@localhost:5432/nagi_get_profiles_test";
}
process.env.NAGI_BOT_DID = "did:plc:getprofilesbot";

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const { GET_PROFILES_LIMIT, getProfiles, parseProfileActors } = await import(
  "../src/queries/actors.js"
);
const { createPublicApp } = await import("../src/app.js");
const { ApiError } = await import("../src/middleware/errors.js");

const skip = testUrl ? false : "NAGI_GET_PROFILES_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const BOT = "did:plc:getprofilesbot";
const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const CAROL = "did:plc:carol";
const DAVE = "did:plc:dave";
const EVE = "did:plc:eve";
const STRANGER = "did:plc:stranger";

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
  const actor = (did: string, handle: string, status = "active") =>
    client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
      values (${did}, ${handle}, 'https://pds.test', ${status}, now())`;
  const profile = (did: string, displayName: string, avatarCid: string | null) =>
    client`insert into nagi.profiles (did, display_name, description, avatar_cid, created_at, indexed_at)
      values (${did}, ${displayName}, '自己紹介は返さない', ${avatarCid}, now(), now())`;
  const register = (did: string) =>
    client`insert into nagi.registrations (did, registered_at, terms_version)
      values (${did}, now(), 'test')`;

  // alice: 登録済み・プロフィールあり
  await actor(ALICE, "alice.test");
  await profile(ALICE, "アリス", "bafyalice");
  await register(ALICE);
  // bob: 登録済み・プロフィール未設定
  await actor(BOB, "bob.test");
  await register(BOB);
  // carol: 登録済みだが handle 未解決（actors の行がまだ無い）
  await register(CAROL);
  // dave: PDS に profile を書いただけで登録が無い
  await actor(DAVE, "dave.test");
  await profile(DAVE, "デイブ", "bafydave");
  // eve: 登録済みだがアカウント停止
  await actor(EVE, "eve.test", "takendown");
  await profile(EVE, "イヴ", null);
  await register(EVE);
  // botたん: 登録の行は無い
  await actor(BOT, "bot.test");
  await profile(BOT, "botたん", "bafybot");
});
after(() => client.end());

const invalid = (fn: () => unknown, message: RegExp) =>
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 400);
    assert.equal(error.error, "invalid_request");
    assert.match(error.message, message);
    return true;
  });

test("actors は1件なら文字列でも受け、重複をまとめる", () => {
  assert.deepEqual(parseProfileActors(ALICE), [ALICE]);
  assert.deepEqual(parseProfileActors([ALICE, BOB, ALICE]), [ALICE, BOB]);
  assert.deepEqual(parseProfileActors(["did:web:example.com"]), ["did:web:example.com"]);
});

test("actors が無い・101件以上・DID でない値を含むときは全体を 400 にする", () => {
  invalid(() => parseProfileActors(undefined), /required/);
  invalid(() => parseProfileActors([]), /required/);
  const letters = "abcdefghijk";
  const many = Array.from(
    { length: GET_PROFILES_LIMIT + 1 },
    (_, i) => `did:plc:x${letters[Math.floor(i / 10)]}${letters[i % 10]}`,
  );
  assert.equal(parseProfileActors(many.slice(0, GET_PROFILES_LIMIT)).length, GET_PROFILES_LIMIT);
  invalid(() => parseProfileActors(many), /at most 100/);
  for (const bad of ["alice.test", "@alice.test", "did:plc:UPPER", "did:key:z6Mk", "", "did:plc:"])
    invalid(() => parseProfileActors([ALICE, bad]), /DIDs/);
  invalid(() => parseProfileActors([{ did: ALICE }]), /DIDs/);
});

test("登録のある人だけを渡した順で返し、公開の基本項目以外は含めない", { skip }, async () => {
  const { profiles } = await getProfiles([STRANGER, BOB, DAVE, ALICE, CAROL, EVE]);
  assert.deepEqual(profiles, [
    { did: BOB, handle: "bob.test" },
    {
      did: ALICE,
      handle: "alice.test",
      displayName: "アリス",
      avatar: `/api/blob/${encodeURIComponent(ALICE)}/bafyalice`,
    },
    { did: CAROL, handle: CAROL },
  ]);
});

test("botたんは登録の行が無くても Nagi の利用者として返す", { skip }, async () => {
  const { profiles } = await getProfiles([BOT]);
  assert.deepEqual(profiles, [
    {
      did: BOT,
      handle: "bot.test",
      displayName: "botたん",
      avatar: `/api/blob/${encodeURIComponent(BOT)}/bafybot`,
    },
  ]);
});

test("XRPC は actors を繰り返しのクエリで受け、不正な入力は 400 で返す", { skip }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.getProfiles`;
    const ok = await fetch(`${base}?actors=${ALICE}&actors=${DAVE}&actors=${BOB}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "public, max-age=60");
    assert.deepEqual(
      (await ok.json()).profiles.map((p: { did: string }) => p.did),
      [ALICE, BOB],
    );

    const single = await fetch(`${base}?actors=${encodeURIComponent(ALICE)}`);
    assert.equal(single.status, 200);
    assert.equal((await single.json()).profiles.length, 1);

    const bad = await fetch(`${base}?actors=alice.test`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "invalid_request");

    const missing = await fetch(base);
    assert.equal(missing.status, 400);

    const tooMany = new URLSearchParams();
    for (let i = 0; i <= GET_PROFILES_LIMIT; i++) tooMany.append("actors", ALICE);
    const over = await fetch(`${base}?${tooMany}`);
    assert.equal(over.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
