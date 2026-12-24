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
const { markAuthorActive } = await import("./emojiAuthorActivity.js");
const { resetReportRateLimit } = await import("../src/queries/reports.js");
const { getMutesView, setMute } = await import("../src/queries/mutes.js");
const { recordOperatorAction, revertOperatorAction, reactionKey, parseOperatorActionInput } =
  await import("../src/queries/reportActions.js");
const { getReactionViews } = await import("../src/queries/reactions.js");
const { fetchPostRows, hydratePostViews } = await import("../src/queries/timeline.js");
const { searchEmojis, getOperatorHiddenEmojis } = await import("../src/services/emoji.js");
const { getNotifications } = await import("../src/queries/notifications.js");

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
  await client`alter table nagi.mutes alter column created_at set default now()`;
  await client`alter table nagi.operator_actions alter column created_at set default now()`;
  await client`create unique index on nagi.mutes (muter_did, subject_type, subject)`;
  await client`create unique index on nagi.operator_actions (target_type, target_key)`;
});
beforeEach(async () => {
  if (!testUrl) return;
  resetReportRateLimit();
  await client`truncate nagi.posts, nagi.reactions, nagi.mutes, nagi.private_spaces,
    nagi.operator_actions, nagi.emojis, nagi.notifications, nagi.actors, nagi.age_assurance`;
});
after(() => client.end());

const me = "did:plc:me";
const other = "did:plc:other";
const reactor = "did:plc:reactor";
const myPost = `at://${me}/com.suibari.nagi.post/mine`;
const otherPost = `at://${other}/com.suibari.nagi.post/theirs`;

async function post(uri: string, did: string, text: string) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${did.split(":").pop() + ".test"}, 'x', 'active', now()) on conflict do nothing`;
  await client`insert into nagi.posts (uri, cid, rkey, did, text, moderation_labels, moderation_version,
      self_labels, kossori, record_created_at, indexed_at, quote_valid, appview_only, edited)
    values (${uri}, 'cid', ${uri.split("/").pop()!}, ${did}, ${text}, '{}', 'rule', '{}', false, now(), now(),
      false, false, false)`;
}
async function react(did: string, subject: string, emoji = "🎉") {
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.reaction/${emoji}`}, 'cid', ${did}, ${subject}, ${emoji}, ${emoji}, now(), now())`;
}
async function emoji(did: string, name: string) {
  const uri = `at://${did}/blue.moji.collection.item/${name}`;
  const formats = { version: 1, asset: { kind: "blob", value: "bafkrei", mediaType: "image/png" } };
  await client`insert into nagi.emojis (uri, cid, did, name, formats, adult_only, moderation_labels,
      moderation_version, created_at, indexed_at)
    values (${uri}, 'cid', ${did}, ${`:${name}:`}, ${JSON.stringify(formats)}::jsonb, false, '{}', 'rule', now(), now())`;
  return uri;
}
const operator = (targetType: "post" | "reaction" | "emoji" | "emoji_author", targetKey: string, action: "blur" | "hide" | "exclude") =>
  recordOperatorAction({ targetType, targetKey, action, actor: "mod (1)" });

test("投稿をミュートすると一覧に出て、解除できる（MOD-06・API-18）", { skip }, async () => {
  await post(otherPost, other, "気になる投稿");
  await setMute(me, "post", otherPost, true);
  const { contents } = await getMutesView(me);
  assert.deepEqual(contents?.map((i) => [i.subjectType, i.subject]), [["post", otherPost]]);
  assert.equal(contents?.[0].post?.text, "気になる投稿");
  await setMute(me, "post", otherPost, false);
  assert.deepEqual((await getMutesView(me)).contents, []);
});

test("設定には解除用の対象だけ残し、閲覧できない投稿の本文は載せない", { skip }, async () => {
  const privateReply = `at://${reactor}/com.suibari.nagi.post/private-reply`;
  const hiddenPost = `at://${other}/com.suibari.nagi.post/hidden`;
  const deletedPost = `at://${other}/com.suibari.nagi.post/deleted`;
  const pendingPost = `at://${other}/com.suibari.nagi.post/pending`;
  await post(otherPost, other, "private root fixture");
  await post(privateReply, reactor, "private reply fixture");
  await post(hiddenPost, other, "moderated fixture");
  await post(deletedPost, other, "deleted fixture");
  await post(pendingPost, other, "pending fixture");
  await client`update nagi.posts set kossori = true where uri = ${otherPost}`;
  await client`update nagi.posts set reply_root_uri = ${otherPost} where uri = ${privateReply}`;
  await client`update nagi.posts set deleted_at = now() where uri = ${deletedPost}`;
  await client`update nagi.posts set moderation_version = null where uri = ${pendingPost}`;
  await operator("post", hiddenPost, "hide");
  const muted = [otherPost, privateReply, hiddenPost, deletedPost, pendingPost];
  for (const uri of muted) await setMute(me, "post", uri, true);
  const { contents = [] } = await getMutesView(me);
  assert.deepEqual(new Set(contents.map((item) => item.subject)), new Set(muted));
  assert.ok(contents.every((item) => item.post === undefined));
  await setMute(other, "post", otherPost, true);
  assert.equal((await getMutesView(other)).contents?.[0].post?.text, "private root fixture");
});

test("リアクションをミュートすると、自分の投稿の表示と通知から除く", { skip }, async () => {
  await post(myPost, me, "自分の投稿");
  await react(reactor, myPost);
  await react("did:plc:friend", myPost);
  await client`insert into nagi.notifications (id, recipient_did, type, actor_did, subject_uri, reason_uri, created_at, group_key)
    values (gen_random_uuid(), ${me}, 'reaction', ${reactor}, ${myPost}, ${`at://${reactor}/com.suibari.nagi.reaction/🎉`}, now(), gen_random_uuid())`;
  await setMute(me, "reaction", reactionKey(reactor, myPost), true);

  const reactions = (await getReactionViews([myPost], me)).get(myPost);
  assert.deepEqual(reactions?.[0].reactors.map((a) => a.did), ["did:plc:friend"]);
  assert.equal((await getNotifications(me, 10)).items.length, 0);
  const { contents } = await getMutesView(me);
  assert.equal(contents?.[0].reactor?.did, reactor);
  assert.equal(contents?.[0].post?.text, "自分の投稿");
});

test("運営が全体非表示にしたリアクションは送り手にだけ残す（API-19）", { skip }, async () => {
  await post(otherPost, other, "投稿");
  await react(reactor, otherPost);
  await operator("reaction", reactionKey(reactor, otherPost), "hide");

  assert.equal((await getReactionViews([otherPost], other)).get(otherPost), undefined);
  assert.equal((await getReactionViews([otherPost], me)).get(otherPost), undefined);
  const own = (await getReactionViews([otherPost], reactor)).get(otherPost);
  assert.equal(own?.[0].reactedByMe, true);
  assert.equal(own?.[0].viewerReactionHidden, true);

  // 付け直しても隠れたまま（送り手・投稿の組に結び付く）。
  await client`delete from nagi.reactions`;
  await react(reactor, otherPost, "👀");
  assert.equal((await getReactionViews([otherPost], other)).get(otherPost), undefined);

  await revertOperatorAction("reaction", reactionKey(reactor, otherPost));
  assert.equal((await getReactionViews([otherPost], other)).get(otherPost)?.length, 1);
});

test("全体非表示の投稿は他の人には表示対象外、作者には内容と印を返す", { skip }, async () => {
  await post(otherPost, other, "隠される本文");
  await operator("post", otherPost, "hide");
  const rows = await fetchPostRows([otherPost]);
  const [forMe] = await hydratePostViews(rows, me);
  assert.equal(forMe.deleted, true);
  assert.equal(forMe.text, "");
  assert.equal(forMe.unavailableReason, "operator-hidden");
  const [forAuthor] = await hydratePostViews(rows, other);
  assert.equal(forAuthor.text, "隠される本文");
  assert.equal(forAuthor.operatorHidden, true);

  await operator("post", otherPost, "blur");
  const [blurred] = await hydratePostViews(rows, me);
  assert.equal(blurred.text, "隠される本文");
  assert.deepEqual(blurred.moderationLabels, ["operator"]);
});

test("全体非表示の絵文字と作者単位で全体非表示にした人の絵文字は候補に出さない（API-19・API-20）", { skip }, async () => {
  // 両方とも直近に活動している人にして、外れるのが運営の措置のためだと分かるようにする（#426）。
  for (const author of ["did:plc:a", "did:plc:spam"]) await markAuthorActive(client, author);
  const hidden = await emoji("did:plc:a", "neko-hidden");
  await emoji("did:plc:a", "neko-ok");
  await emoji("did:plc:spam", "neko-spam1");
  await emoji("did:plc:spam", "neko-spam2");
  await operator("emoji", hidden, "hide");
  await operator("emoji_author", "did:plc:spam", "exclude");
  assert.deepEqual(
    (await searchEmojis({ q: "neko", limit: 10 })).emojis.map((e) => e.name),
    [":neko-ok:"],
  );
  // 新しく登録した絵文字も外れる。
  await emoji("did:plc:spam", "neko-spam3");
  assert.deepEqual(
    (await searchEmojis({ q: "neko", limit: 10 })).emojis.map((e) => e.name),
    [":neko-ok:"],
  );
});

async function reactWithEmoji(did: string, subject: string, emojiUri: string) {
  const name = emojiUri.split("/").pop()!;
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, emoji_uri, created_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.reaction/${name}`}, 'cid', ${did}, ${subject}, ${`:${name}:`}, ${emojiUri}, ${emojiUri}, now(), now())`;
}

test("作者単位の全体非表示は、その人の絵文字のリアクションに operatorHidden を付ける（API-20）", { skip }, async () => {
  await post(otherPost, other, "投稿");
  const spam = await emoji("did:plc:spam", "okotta");
  const ok = await emoji("did:plc:a", "neko");
  await reactWithEmoji(reactor, otherPost, spam);
  await reactWithEmoji("did:plc:friend", otherPost, ok);
  // 導入前の記録（exclude）も全体非表示として扱う。
  await operator("emoji_author", "did:plc:spam", "exclude");

  const reactions = (await getReactionViews([otherPost], me)).get(otherPost) ?? [];
  const byName = new Map(reactions.map((r) => [r.bluemoji?.name, r.bluemoji?.operatorHidden ?? false]));
  assert.equal(byName.get(":okotta:"), true);
  assert.equal(byName.get(":neko:"), false);

  await revertOperatorAction("emoji_author", "did:plc:spam");
  const reverted = (await getReactionViews([otherPost], me)).get(otherPost) ?? [];
  assert.equal(reverted.some((r) => r.bluemoji?.operatorHidden), false);
});

test("全体非表示の照会は、渡したURIのうち全体非表示のものだけを返す（API-21）", { skip }, async () => {
  const hidden = await emoji("did:plc:a", "hidden");
  const ok = await emoji("did:plc:a", "ok");
  const byAuthor = await emoji("did:plc:spam", "spam1");
  const notAsked = await emoji("did:plc:spam", "spam2");
  await operator("emoji", hidden, "hide");
  await operator("emoji_author", "did:plc:spam", "hide");

  const { uris } = await getOperatorHiddenEmojis([hidden, ok, byAuthor]);
  assert.deepEqual(uris.sort(), [byAuthor, hidden].sort());
  assert.equal(uris.includes(notAsked), false);
  await assert.rejects(() => getOperatorHiddenEmojis([]), /uris/);
  await assert.rejects(() => getOperatorHiddenEmojis(["at://did:plc:a/com.suibari.nagi.post/x"]), /Bluemoji/);
});

test("作者単位の措置は、旧ボタンの exclude を受けても hide として記録する", () => {
  const input = parseOperatorActionInput({
    targetType: "emoji_author",
    targetKey: "did:plc:spam",
    action: "exclude",
    actor: "mod (1)",
  });
  assert.equal(input.action, "hide");
});
