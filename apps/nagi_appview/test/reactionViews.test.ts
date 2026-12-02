import assert from "node:assert/strict";
import test from "node:test";
import type { EmojiView } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  groupReactionViews,
  type ReactionViewRow,
} from "../src/queries/reactionViews.js";

const row = (
  did: string,
  overrides: Partial<ReactionViewRow> = {},
): ReactionViewRow => ({
  subjectUri: "at://did:example:bot/com.suibari.nagi.news/news-1",
  emoji: "🎉",
  emojiKey: "🎉",
  emojiUri: null,
  subjectDid: "did:example:author",
  did,
  uri: `at://${did}/com.suibari.nagi.reaction/reaction`,
  handle: null,
  displayName: null,
  avatarCid: null,
  ...overrides,
});

test("hides reactor identities from third parties while retaining viewer removal state", () => {
  const viewerDid = "did:example:viewer";
  const rows = [
    ...Array.from({ length: 5 }, (_, index) => row(`did:example:${index}`)),
    row(viewerDid),
  ];
  const reaction = groupReactionViews(rows, viewerDid)
    .get(rows[0].subjectUri)
    ?.at(0);

  assert.deepEqual(reaction?.reactors, []);
  assert.equal(reaction?.hasMoreReactors, true);
  assert.equal(reaction?.reactedByMe, true);
  assert.equal(reaction?.viewerReactionUri, rows[5].uri);
});

test("shows capped reactor identities only to the receiving post author", () => {
  const viewerDid = "did:example:author";
  const rows = Array.from({ length: 6 }, (_, index) =>
    row(`did:example:${index}`),
  );
  const reaction = groupReactionViews(rows, viewerDid)
    .get(rows[0].subjectUri)
    ?.at(0);

  assert.equal(reaction?.reactors.length, 5);
  assert.equal(reaction?.hasMoreReactors, true);
  assert.equal(reaction?.reactedByMe, undefined);
});

test("does not expose reactor identities for anonymous or non-post subjects", () => {
  for (const viewerDid of [undefined, "did:example:viewer"]) {
    const reaction = groupReactionViews([
      row("did:example:reactor", { subjectDid: null }),
    ], viewerDid)
      .values()
      .next().value?.[0];

    assert.deepEqual(reaction?.reactors, []);
    assert.equal(reaction?.hasMoreReactors, true);
  }
});

test("marks a third party viewer's lone reaction without inventing anonymous others", () => {
  const viewerDid = "did:example:viewer";
  const reaction = groupReactionViews([row(viewerDid)], viewerDid)
    .values()
    .next().value?.[0];

  assert.deepEqual(reaction?.reactors, []);
  assert.equal(reaction?.hasMoreReactors, undefined);
  assert.equal(reaction?.reactedByMe, true);
});

test("keeps custom emoji and subjects in separate groups", () => {
  const bluemoji: EmojiView = {
    uri: "at://did:example:emoji/blue.moji.collection.item/party",
    cid: "bafyemoji",
    did: "did:example:emoji",
    name: "party",
    url: "/api/blob/did%3Aexample%3Aemoji/bafyimage",
    mediaType: "image/png",
  };
  const otherSubject = "at://did:example:bot/com.suibari.nagi.news/news-2";
  const grouped = groupReactionViews([
    row("did:example:a", {
      emoji: "party",
      emojiKey: bluemoji.uri,
      emojiUri: bluemoji.uri,
      bluemoji,
    }),
    row("did:example:b", { subjectUri: otherSubject }),
  ]);

  assert.equal(grouped.size, 2);
  assert.deepEqual(grouped.values().next().value?.[0].bluemoji, bluemoji);
  assert.equal(grouped.get(otherSubject)?.[0].emoji, "🎉");
});

test("drops a custom reaction when its emoji is unavailable", () => {
  const emojiUri = "at://did:example:deleted/blue.moji.collection.item/party";
  const reaction = groupReactionViews([
    row("did:example:reactor", {
      emoji: ":party:",
      emojiKey: emojiUri,
      emojiUri,
    }),
  ])
    .values()
    .next().value?.[0];

  assert.equal(reaction, undefined);
});

test("keeps reactors anonymous on zenkatsu and cardGet subjects", () => {
  /*
   * ゼンカツの提出とドローの控えは投稿テーブルに無いので、subjectDid は解決されない。
   * 提出した本人が見ても送信者は出ないまま（ニュースと同じ匿名側）で、
   * 自分が押したかどうかだけが返る。クライアントも showReactors={false} で合わせる。
   */
  const owner = "did:example:owner";
  const subjectUri = `at://${owner}/com.suibari.nagi.zenkatsu/2026-09-19`;
  const reaction = groupReactionViews(
    [
      row("did:example:reactor", { subjectUri, subjectDid: null }),
      row(owner, { subjectUri, subjectDid: null }),
    ],
    owner,
  ).get(subjectUri)?.[0];

  assert.deepEqual(reaction?.reactors, []);
  assert.equal(reaction?.hasMoreReactors, true);
  assert.equal(reaction?.reactedByMe, true);
});

test("drops muted reactors from the receiving author's view (API-15)", () => {
  const author = "did:example:author";
  const muted = "did:example:muted";
  const rows = [
    row(muted),
    row("did:example:friend"),
    row(muted, { emoji: "👀", emojiKey: "👀" }),
  ];
  const reactions = groupReactionViews(rows, author, [muted]).get(
    rows[0].subjectUri,
  );

  assert.equal(reactions?.length, 1);
  assert.equal(reactions?.[0].emoji, "🎉");
  assert.deepEqual(
    reactions?.[0].reactors.map((actor) => actor.did),
    ["did:example:friend"],
  );
  assert.equal(reactions?.[0].hasMoreReactors, undefined);
});

test("keeps muted reactors' emoji on someone else's post (API-15)", () => {
  const viewer = "did:example:viewer";
  const muted = "did:example:muted";
  const rows = [row(muted)];
  const reaction = groupReactionViews(rows, viewer, [muted])
    .get(rows[0].subjectUri)
    ?.at(0);

  assert.equal(reaction?.emoji, "🎉");
  assert.equal(reaction?.hasMoreReactors, true);
});
