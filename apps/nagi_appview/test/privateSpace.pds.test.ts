import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

/**
 * 本物の PDS（@atproto/pds 0.6.0 の Spaces）を相手に、移行から取り込み・通知までを通す。
 *
 * 使い捨ての DB と、ローカルの PLC + PDS が要る。PDS は @atproto/dev-env の
 * TestNetworkNoAppView を SSRF ガードを外して立てる（docs/atproto-spaces-migration.md 8章）。
 *   NAGI_PRIVATE_SPACE_TEST_DATABASE_URL=postgres://.../nagi_private_space_test
 *   NAGI_SPACE_TEST_PDS_URL=http://localhost:xxxx
 *   NAGI_SPACE_TEST_PLC_URL=http://localhost:yyyy
 */
const testUrl = process.env.NAGI_PRIVATE_SPACE_TEST_DATABASE_URL;
const pdsUrl = process.env.NAGI_SPACE_TEST_PDS_URL;
const plcUrl = process.env.NAGI_SPACE_TEST_PLC_URL;
const enabled = Boolean(testUrl && pdsUrl && plcUrl);
const skip = enabled ? false : "NAGI_PRIVATE_SPACE_TEST_DATABASE_URL / NAGI_SPACE_TEST_PDS_URL / NAGI_SPACE_TEST_PLC_URL が未設定";
if (testUrl) assert.equal(new URL(testUrl).pathname, "/nagi_private_space_test");

// 通知の受け口。config.publicUrl は import 時に読まれるので、先にポートを決めておく。
const notifyServer = http.createServer();
notifyServer.listen(0, "127.0.0.1");
await once(notifyServer, "listening");
const notifyPort = (notifyServer.address() as AddressInfo).port;

process.env.DATABASE_URL = testUrl ?? "postgres://user:pass@localhost:5432/nagi_private_space_test";
process.env.NODE_ENV = "development";
process.env.NAGI_BOT_DID ??= "did:plc:testbot";
process.env.NAGI_PRIVATE_SPACE_ENABLED = "true";
process.env.NAGI_PRIVATE_SPACE_ALLOW_INSECURE = "true";
process.env.NAGI_APPVIEW_PUBLIC_URL = `http://localhost:${notifyPort}`;
if (plcUrl) process.env.NAGI_PLC_URL = plcUrl;

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { NAGI_PRIVATE, nagiPrivateSpaceUri } = await import("@bsky-affirmative-bot/nagi-lexicon");
const storage = await import("../src/privateSpace/storage.js");
const sync = await import("../src/privateSpace/sync.js");
const { muteRkey } = await import("../src/privateSpace/rkeys.js");

notifyServer.on("request", async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  try {
    if (req.url?.startsWith("/xrpc/com.atproto.space.confirmRegistration")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(await sync.confirmSpaceRegistration(body)));
      return;
    }
    if (req.url?.startsWith("/xrpc/com.atproto.space.notifySpaceUpdate")) {
      await sync.handleSpaceNotice(body);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  } catch {
    res.statusCode = 400;
    res.end();
  }
});

async function pds(
  method: string,
  opts: { auth?: string; query?: Record<string, string>; body?: unknown } = {},
) {
  const url = new URL(`/xrpc/${method}`, pdsUrl);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method: opts.body !== undefined ? "POST" : "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${res.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

let seq = 0;
async function account() {
  const name = `spc${Date.now().toString(36)}${seq++}`;
  const created = await pds("com.atproto.server.createAccount", {
    body: { email: `${name}@test.com`, handle: `${name}.test`, password: "hunter2" },
  });
  return { did: created.did as string, jwt: created.accessJwt as string };
}

const delegation = async (user: { did: string; jwt: string }) =>
  (await pds("com.atproto.space.getDelegationToken", {
    auth: user.jwt,
    query: { space: nagiPrivateSpaceUri(user.did) },
  })).token as string;

const quote = (id: string) => `"${id.replaceAll('"', '""')}"`;

before(async () => {
  if (!enabled) return;
  await client`create schema if not exists nagi`;
  await client`drop table if exists nagi.private_spaces`;
  await client.unsafe(
    readFileSync(new URL("../../../packages/database/drizzle/legacy/0108_nagi_private_spaces.sql", import.meta.url), "utf8"),
  );
  for (const table of [
    database.nagiMutes,
    database.nagiPrivateListMembers,
    database.nagiBookmarkFolders,
    database.nagiBookmarks,
    database.nagiBookmarkPreferences,
    database.nagiDrafts,
    database.nagiLanguagePreferences,
    database.nagiModerationPreferences,
    database.nagiNotificationPreferences,
    database.nagiDiaryDayPreferences,
    database.nagiEmojiFavorites,
    database.nagiTagFavorites,
    database.nagiFeedTabs,
  ]) {
    const { name, columns } = getTableConfig(table);
    await client.unsafe(`drop table if exists nagi.${quote(name)} cascade`);
    await client.unsafe(
      `create table nagi.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enumValues" in c && c.enumValues ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
  await client`alter table nagi.bookmark_folders alter column id set default gen_random_uuid()`;
  await client`alter table nagi.bookmarks alter column id set default gen_random_uuid()`;
});
after(async () => {
  notifyServer.close();
  await client.end();
});

const FOLDER = "0b6b5f3e-6c7a-4d1e-9f00-1a2b3c4d5e6f";

test("AppView の行を space へ移し、照合して切り替え、以後は space から取り込む", { skip }, async () => {
  const user = await account();
  const did = user.did;
  const space = nagiPrivateSpaceUri(did);
  const now = new Date("2026-12-01T00:00:00.000Z");
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at) values (${did}, 'actor', 'did:plc:noisy', ${now.toISOString()})`;
  await client`insert into nagi.tag_favorites (did, tags, updated_at) values (${did}, ${JSON.stringify(["日記"])}::jsonb, ${now.toISOString()})`;
  await client`insert into nagi.bookmark_folders (id, owner_did, name, is_default, created_at, updated_at) values (${FOLDER}, ${did}, 'ブックマーク', true, ${now.toISOString()}, ${now.toISOString()})`;
  await client`insert into nagi.bookmarks (owner_did, folder_id, subject_uri, subject_type, created_at) values (${did}, ${FOLDER}, 'at://did:plc:alice/com.suibari.nagi.post/3abc', 'post', ${now.toISOString()})`;

  // クライアントの役: 移行を始め、space を作り、書き出した行を書く。
  await storage.beginPrivateSpaceMigration(did, space);
  await pds("com.atproto.space.createSpace", {
    auth: user.jwt,
    body: { spaceType: "com.suibari.nagi.private", skey: "self", policy: { $type: "com.atproto.personalspace.policy" } },
  });
  const { records } = await storage.exportPrivateData(did);
  assert.equal(records.length, 4);
  await pds("com.atproto.space.applyWrites", {
    auth: user.jwt,
    body: {
      space,
      repo: did,
      writes: records.map((r) => ({ $type: "com.atproto.space.applyWrites#create", ...r })),
    },
  });

  const completed = await sync.completePrivateSpaceMigration(did, await delegation(user));
  assert.equal(completed.mismatched, 0);
  assert.equal(completed.storage, "space");

  // space だけに書く（クライアントの通常の書き込み）→ 受け渡しで取り込む。
  await pds("com.atproto.space.applyWrites", {
    auth: user.jwt,
    body: {
      space,
      repo: did,
      writes: [
        {
          $type: "com.atproto.space.applyWrites#create",
          collection: NAGI_PRIVATE.mute,
          rkey: muteRkey("tag", "spoiler"),
          value: { $type: NAGI_PRIVATE.mute, subjectType: "tag", subject: "spoiler", createdAt: now.toISOString() },
        },
        { $type: "com.atproto.space.applyWrites#delete", collection: NAGI_PRIVATE.tagFavorites, rkey: "self" },
      ],
    },
  });
  // 移行の仕上げで取った credential が生きているので、通知で先に取り込まれていることもある。
  const synced = await sync.syncPrivateSpace(did, await delegation(user));
  assert.ok(["synced", "unchanged"].includes(synced.outcome), synced.outcome);
  const mutes = await client`select subject_type, subject from nagi.mutes where muter_did = ${did} order by subject`;
  assert.deepEqual(mutes.map((m) => `${m.subject_type}:${m.subject}`), ["actor:did:plc:noisy", "tag:spoiler"]);
  const [{ count: tagRows }] = await client`select count(*)::int as count from nagi.tag_favorites where did = ${did}`;
  assert.equal(tagRows, 0);
  const bookmarks = await client`select folder_id from nagi.bookmarks where owner_did = ${did}`;
  assert.deepEqual(bookmarks.map((b) => b.folder_id), [FOLDER]);

  // 変わっていなければ getRepo を省く。
  assert.equal((await sync.syncPrivateSpace(did, await delegation(user))).outcome, "unchanged");

  // 通知: credential が有効なあいだに書けば、受け渡し無しで取り込まれる。
  await pds("com.atproto.space.deleteRecord", {
    auth: user.jwt,
    body: { space, repo: did, collection: NAGI_PRIVATE.mute, rkey: muteRkey("actor", "did:plc:noisy") },
  });
  let remaining: string[] = [];
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    remaining = (await client`select subject from nagi.mutes where muter_did = ${did}`).map((m) => m.subject);
    if (remaining.length === 1) break;
  }
  assert.deepEqual(remaining, ["spoiler"]);
});

test("space の内容が AppView と食い違えば、移行中のまま件数を返す", { skip }, async () => {
  const user = await account();
  const did = user.did;
  const space = nagiPrivateSpaceUri(did);
  await client`insert into nagi.mutes (muter_did, subject_type, subject, created_at) values (${did}, 'actor', 'did:plc:a', now()), (${did}, 'actor', 'did:plc:b', now())`;
  await storage.beginPrivateSpaceMigration(did, space);
  await pds("com.atproto.space.createSpace", {
    auth: user.jwt,
    body: { spaceType: "com.suibari.nagi.private", skey: "self", policy: { $type: "com.atproto.personalspace.policy" } },
  });
  const { records } = await storage.exportPrivateData(did);
  // 1件だけ書いて途中で止まった想定。
  await pds("com.atproto.space.applyWrites", {
    auth: user.jwt,
    body: { space, repo: did, writes: [{ $type: "com.atproto.space.applyWrites#create", ...records[0] }] },
  });
  const result = await sync.completePrivateSpaceMigration(did, await delegation(user));
  assert.equal(result.mismatched, 1);
  assert.equal(result.storage, "migrating");
});

test("delegation token は1回限りで、使い回すと 400 になる", { skip }, async () => {
  const user = await account();
  const did = user.did;
  await storage.beginPrivateSpaceMigration(did, nagiPrivateSpaceUri(did));
  await pds("com.atproto.space.createSpace", {
    auth: user.jwt,
    body: { spaceType: "com.suibari.nagi.private", skey: "self", policy: { $type: "com.atproto.personalspace.policy" } },
  });
  const token = await delegation(user);
  await sync.syncPrivateSpace(did, token);
  await assert.rejects(sync.syncPrivateSpace(did, token), (error: { status?: number }) => error.status === 400);
});
