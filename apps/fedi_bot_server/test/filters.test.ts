import assert from "node:assert/strict";
import test from "node:test";
import { decideFollowBack, hasNoBotTag, isAddressedToBot, isTooOld, replyVisibilityFor, routeNote } from "../src/filters.js";
import { BOT_ID, note, user } from "./helpers.js";

test("#nobot / #nobots を書いた人を見分ける", () => {
  assert.equal(hasNoBotTag("絵を描いています #nobot"), true);
  assert.equal(hasNoBotTag("#NoBots お願いします"), true);
  assert.equal(hasNoBotTag("#nobotanical"), false);
  assert.equal(hasNoBotTag("mail#nobot"), false);
  assert.equal(hasNoBotTag(null), false);
});

test("フォロー返しは bot・凍結・#nobot を除く", () => {
  assert.deepEqual(decideFollowBack(user()), { followBack: true });
  assert.deepEqual(decideFollowBack(user({ isBot: true })), { followBack: false, reason: "bot" });
  assert.deepEqual(decideFollowBack(user({ isSuspended: true })), { followBack: false, reason: "suspended" });
  assert.deepEqual(decideFollowBack(user({ description: "#nobot" })), { followBack: false, reason: "nobot" });
});

test("普通の投稿は定型文リプライの対象", () => {
  assert.deepEqual(routeNote(note(), BOT_ID), { kind: "top-level", calledBot: false });
  assert.deepEqual(routeNote(note({ visibility: "home" }), BOT_ID), { kind: "top-level", calledBot: false });
  assert.deepEqual(routeNote(note({ mentions: [BOT_ID] }), BOT_ID), { kind: "top-level", calledBot: true });
});

test("フォロワー限定・ダイレクトの投稿も対象にする（返信の範囲で守る）", () => {
  assert.deepEqual(routeNote(note({ visibility: "followers" }), BOT_ID), { kind: "top-level", calledBot: false });
  assert.deepEqual(
    routeNote(note({ visibility: "specified", visibleUserIds: [BOT_ID], mentions: [BOT_ID] }), BOT_ID),
    { kind: "top-level", calledBot: true },
  );
});

test("返信は元の投稿より広げない。ただし最大でも home", () => {
  assert.deepEqual(replyVisibilityFor({ visibility: "public", userId: "alice" }), { visibility: "home" });
  assert.deepEqual(replyVisibilityFor({ visibility: "home", userId: "alice" }), { visibility: "home" });
  // botたんのフォロワー限定は投稿者のフォロワーとは別の人に見えるので、本人だけのダイレクトにする
  assert.deepEqual(replyVisibilityFor({ visibility: "followers", userId: "alice" }), {
    visibility: "specified",
    visibleUserIds: ["alice"],
  });
  assert.deepEqual(replyVisibilityFor({ visibility: "specified", userId: "alice" }), {
    visibility: "specified",
    visibleUserIds: ["alice"],
  });
});

test("botたん宛てのノートを見分ける", () => {
  assert.equal(isAddressedToBot({ mentions: [BOT_ID] }, BOT_ID), true);
  assert.equal(isAddressedToBot({ reply: { userId: BOT_ID } }, BOT_ID), true);
  assert.equal(isAddressedToBot({ visibleUserIds: [BOT_ID] }, BOT_ID), true);
  assert.equal(isAddressedToBot({ mentions: ["bob"], reply: null }, BOT_ID), false);
});

test("CW・bot・NG語・空・本文なしリノート・自分のノートには返さない", () => {
  assert.equal(routeNote(note({ cw: "ネタバレ" }), BOT_ID).kind, "skip");
  assert.equal(routeNote(note({ cw: "" }), BOT_ID).kind, "skip");
  assert.equal(routeNote(note({ user: { ...note().user, isBot: true } }), BOT_ID).kind, "skip");
  assert.deepEqual(routeNote(note({ text: "I hate mondays" }), BOT_ID), { kind: "skip", reason: "ng-word" });
  assert.deepEqual(routeNote(note({ text: "  " }), BOT_ID), { kind: "skip", reason: "empty" });
  assert.deepEqual(routeNote(note({ text: null, renoteId: "r1" }), BOT_ID), { kind: "skip", reason: "renote" });
  assert.deepEqual(routeNote(note({ userId: BOT_ID }), BOT_ID), { kind: "skip", reason: "own-note" });
});

test("引用リノート（本文あり）は普通の投稿として扱う", () => {
  assert.equal(routeNote(note({ renoteId: "r1" }), BOT_ID).kind, "top-level");
});

test("他人への返信・他人だけへのメンションには割り込まない", () => {
  assert.deepEqual(
    routeNote(note({ replyId: "p1", reply: { userId: "bob" } }), BOT_ID),
    { kind: "skip", reason: "reply-to-other" },
  );
  assert.deepEqual(routeNote(note({ mentions: ["bob"] }), BOT_ID), { kind: "skip", reason: "mentions-other" });
  assert.deepEqual(
    routeNote(note({ replyId: "p1", reply: { userId: BOT_ID } }), BOT_ID),
    { kind: "reply-to-bot" },
  );
});

test("10分より古いノートは古い扱い", () => {
  const now = new Date("2026-11-22T00:11:00.000Z");
  assert.equal(isTooOld(note(), now, 10 * 60 * 1000), true);
  assert.equal(isTooOld(note({ createdAt: "2026-11-22T00:05:00.000Z" }), now, 10 * 60 * 1000), false);
  assert.equal(isTooOld(note({ createdAt: "broken" }), now, 10 * 60 * 1000), true);
});
