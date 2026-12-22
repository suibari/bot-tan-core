import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import webpush from "web-push";

// 使い捨ての専用 DB でだけ走らせる。
//   NAGI_ANNOUNCEMENT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_announcement_test
const testUrl = process.env.NAGI_ANNOUNCEMENT_TEST_DATABASE_URL;
if (testUrl) assert.equal(new URL(testUrl).pathname, "/nagi_announcement_test");
process.env.DATABASE_URL =
  testUrl ?? "postgres://user:pass@localhost:5432/nagi_announcement_test";
process.env.NAGI_BOT_DID = "did:plc:bot";
const keys = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;
// 送信は webpush のモックで受ける。許可しないと、鍵があっても Push ごと無効になる。
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "true";

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { getAnnouncementsClosed, putAnnouncementsClosed, getAnnouncementReactions } = await import(
  "../src/queries/announcements.js"
);
const { pushAnnouncement } = await import("../src/services/announcementPush.js");

const skip = testUrl ? false : "NAGI_ANNOUNCEMENT_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';

before(async () => {
  if (!testUrl) return;
  await client`create schema if not exists nagi`;
  for (const table of [
    database.nagiActors,
    database.nagiProfiles,
    database.nagiPosts,
    database.nagiZenkatsuSubmissions,
    database.nagiEmojis,
    database.nagiReactions,
    database.nagiOperatorActions,
    database.nagiNotificationPreferences,
    database.nagiPushSubscriptions,
  ]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c || c.getSQLType().startsWith("vector") ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
  await client`drop table if exists nagi.announcement_closures, nagi.announcement_pushes`;
  const migration = readFileSync(
    new URL("../../../packages/database/drizzle/legacy/0121_announcements.sql", import.meta.url),
    "utf8",
  );
  for (const statement of migration.split("--> statement-breakpoint"))
    await client.unsafe(statement);
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.announcement_closures, nagi.announcement_pushes, nagi.reactions,
    nagi.push_subscriptions, nagi.notification_preferences`;
});
after(() => client.end());

test("閉じた記録は足すだけで、人ごとに分かれ、古い順に上限で捨てる", { skip }, async () => {
  await putAnnouncementsClosed("did:plc:a", ["one", "two"]);
  await putAnnouncementsClosed("did:plc:a", ["two", "three"]);
  await putAnnouncementsClosed("did:plc:b", ["one"]);
  assert.deepEqual((await getAnnouncementsClosed("did:plc:a")).sort(), ["one", "three", "two"]);
  assert.deepEqual(await getAnnouncementsClosed("did:plc:b"), ["one"]);

  await client`update nagi.announcement_closures set closed_at = now() - interval '1 day' where did = 'did:plc:a'`;
  for (let batch = 0; batch < 4; batch++)
    await putAnnouncementsClosed(
      "did:plc:a",
      Array.from({ length: 50 }, (_, i) => `n${batch}-${i}`),
    );
  const closed = await getAnnouncementsClosed("did:plc:a");
  assert.equal(closed.length, 200);
  assert.ok(!closed.includes("one"));
  const [{ count }] =
    await client`select count(*)::int as count from nagi.announcement_closures where did = 'did:plc:a'`;
  assert.equal(count, 200);
  assert.deepEqual(await getAnnouncementsClosed("did:plc:b"), ["one"]);
});

test("リアクションは自分の分だけ分かり、レコードを置いた botたんにも送り手を返さない", { skip }, async () => {
  const uri = "at://did:plc:bot/com.suibari.nagi.announcement/a";
  for (const did of ["did:plc:a", "did:plc:b"])
    await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
      values (${`at://${did}/com.suibari.nagi.reaction/1`}, 'cid', ${did}, ${uri}, '🎉', '🎉', now(), now())`;
  const other = uri.replace(/a$/, "b");
  const mine = await getAnnouncementReactions([uri, other], "did:plc:a");
  assert.deepEqual(mine, {
    items: [
      {
        uri,
        reactions: [
          {
            emoji: "🎉",
            reactors: [],
            hasMoreReactors: true,
            reactedByMe: true,
            viewerReactionUri: "at://did:plc:a/com.suibari.nagi.reaction/1",
          },
        ],
      },
      { uri: other, reactions: [] },
    ],
  });
  const owner = await getAnnouncementReactions([uri], "did:plc:bot");
  assert.deepEqual(owner.items[0]!.reactions, [
    { emoji: "🎉", reactors: [], hasMoreReactors: true },
  ]);
});

const announcement = {
  id: "a",
  importance: "important" as const,
  publishedAt: "2026-12-16T00:00:00Z",
  expiresAt: "2026-12-30T00:00:00Z",
  title: { ja: "題", en: "Title" },
  body: { ja: "本文", en: "Body" },
};

test("全員への Push は1回だけで、試し送りと確認は台帳に残さない", { skip }, async (t) => {
  const sent: { endpoint: string; title: string }[] = [];
  t.mock.method(webpush, "sendNotification", async (sub: any, payload: any) => {
    sent.push({ endpoint: sub.endpoint, title: JSON.parse(payload).title });
    if (sub.endpoint === "gone") throw Object.assign(new Error("gone"), { statusCode: 410 });
  });
  for (const [did, endpoint, locale] of [
    ["did:plc:a", "shared", "ja"],
    ["did:plc:b", "shared", "ja"],
    ["did:plc:b", "phone", "en"],
    ["did:plc:off", "tablet", "ja"],
    ["did:plc:c", "gone", null],
  ] as const)
    await client`insert into nagi.push_subscriptions (endpoint, recipient_did, p256dh, auth, locale)
      values (${endpoint}, ${did}, 'p', 'a', ${locale})`;
  await client`insert into nagi.notification_preferences (did, preferences, updated_at)
    values ('did:plc:off', '{"announcement":{"list":false,"push":false}}'::jsonb, now())`;

  assert.equal((await pushAnnouncement(announcement, { mode: "dry-run" })).devices, 3);
  assert.equal(sent.length, 0);

  await pushAnnouncement(announcement, { mode: "test", onlyDid: "did:plc:b" });
  assert.deepEqual(sent.splice(0).map((s) => s.endpoint).sort(), ["phone", "shared"]);

  assert.deepEqual(await pushAnnouncement(announcement, { mode: "send" }), {
    devices: 3,
    accepted: 2,
    expired: 1,
    failed: 0,
  });
  assert.deepEqual(
    sent.splice(0).sort((a, b) => a.endpoint.localeCompare(b.endpoint)),
    [
      { endpoint: "gone", title: "題" },
      { endpoint: "phone", title: "Title" },
      { endpoint: "shared", title: "題" },
    ],
  );
  await assert.rejects(pushAnnouncement(announcement, { mode: "send" }), /送信済み/);
  assert.equal(sent.length, 0);
  const [row] = await client`select finished_at from nagi.announcement_pushes where announcement_id = 'a'`;
  assert.ok(row!.finished_at);
});
