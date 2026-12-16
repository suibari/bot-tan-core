import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { parseAnnouncementsClosed, parseAnnouncementUris } = await import(
  "../src/queries/announcements.js"
);
const { fetchPushable, pickPushable, selectDevices } = await import(
  "../src/services/announcementPush.js"
);
const { buildAnnouncementPushPayload } = await import("../src/services/pushPayload.js");

const uri = (rkey: string) => `at://did:plc:operator/com.suibari.nagi.announcement/${rkey}`;

test("閉じたお知らせは id の形と件数だけを見る", () => {
  assert.deepEqual(parseAnnouncementsClosed(undefined), []);
  assert.deepEqual(parseAnnouncementsClosed(["2026-12-a", "2026-12-a", "b"]), ["2026-12-a", "b"]);
  for (const bad of ["a", [1], ["A"], ["a b"], ["-a"], ["a".repeat(65)], Array(51).fill("a")])
    assert.throws(() => parseAnnouncementsClosed(bad), /Invalid announcementsClosed/);
});

test("リアクションを引けるのは、お知らせの URI だけ", () => {
  assert.deepEqual(parseAnnouncementUris(uri("a")), [uri("a")]);
  assert.deepEqual(parseAnnouncementUris([uri("a"), uri("b"), uri("a")]), [uri("a"), uri("b")]);
  for (const bad of [
    undefined,
    [],
    "at://did:plc:operator/com.suibari.nagi.post/a",
    [uri("a"), "x"],
    { a: uri("a") },
    Array.from({ length: 51 }, (_, i) => uri(`a${i}`)),
  ])
    assert.throws(() => parseAnnouncementUris(bad), /Invalid announcement uris/);
});

const item = {
  id: "2026-12-a",
  importance: "important",
  publishedAt: "2026-12-16T00:00:00+09:00",
  expiresAt: "2026-12-30T00:00:00+09:00",
  title: { ja: "題", en: "Title" },
  body: { ja: "本文", en: "Body" },
};
const now = new Date("2026-12-17T00:00:00+09:00");

test("Push できるのは、公開期間中の重要なお知らせだけ", () => {
  const pick = (over: object, at = now) =>
    pickPushable({ announcements: [{ ...item, ...over }] }, item.id, at);
  assert.equal(pick({}).id, item.id);
  assert.throws(() => pick({ importance: "normal" }), /重要なお知らせ/);
  assert.throws(() => pick({ id: "other" }), /公開されていません/);
  assert.throws(() => pick({}, new Date("2026-12-15T00:00:00+09:00")), /公開期間/);
  assert.throws(() => pick({}, new Date(item.expiresAt)), /公開期間/);
  assert.throws(() => pick({ expiresAt: "x" }), /公開期間/);
  assert.throws(() => pick({ title: { ja: "題" } }), /題か本文/);
  assert.throws(() => pickPushable("<html>", item.id, now), /形が不正/);
});

test("Push の本文では記号を外す", () => {
  const body = { ja: "**大事**\n\n- [設定](/settings)", en: "**Note**" };
  assert.deepEqual(pickPushable({ announcements: [{ ...item, body }] }, item.id, now).body, {
    ja: "大事\n\n・設定",
    en: "Note",
  });
});

test("公開中のデータを読めなければ送らない", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  await assert.rejects(fetchPushable("https://nagi.example", item.id), /404/);
});

test("同じ端末は1通にまとめ、設定で止めた人には送らない", async () => {
  const sub = (recipientDid: string, endpoint: string) => ({
    recipientDid,
    endpoint,
    p256dh: "p",
    auth: "a",
    locale: undefined,
  });
  const asked: string[] = [];
  const devices = await selectDevices(
    [
      sub("did:plc:off", "shared"),
      sub("did:plc:on", "shared"),
      sub("did:plc:on", "phone"),
      sub("did:plc:off", "tablet"),
      sub("did:plc:on2", "phone"),
    ],
    async (did) => {
      asked.push(did);
      return did !== "did:plc:off";
    },
  );
  assert.deepEqual(
    devices.map((d) => [d.endpoint, d.recipientDid]),
    [
      ["shared", "did:plc:on"],
      ["phone", "did:plc:on"],
    ],
  );
  assert.deepEqual(asked, ["did:plc:off", "did:plc:on"], "設定は1人1回だけ読む");
});

test("お知らせの Push は購読の言語で作り、宛先を付けない", () => {
  const announcement = { ...item, importance: "important" as const };
  assert.deepEqual(buildAnnouncementPushPayload(announcement, "en"), {
    title: "Title",
    body: "Body",
    type: "announcement",
    tag: "announcement-2026-12-a",
    url: "/settings/announcements#2026-12-a",
  });
  assert.equal(buildAnnouncementPushPayload(announcement).title, "題");
});
