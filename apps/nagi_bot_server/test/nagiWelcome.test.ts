import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { appendNagiWelcome, fallbackNagiWelcomeLine, isWelcomeEmoji, welcomeReferenceTime } = await import(
  "../src/nagiWelcome.js"
);
const { skipReasonForPost } = await import("../src/nagiAutoReaction.js");

test("返信のあとへ空行を挟んでひと言を足す", () => {
  assert.equal(appendNagiWelcome("すてきな写真だね！ \n", "あと、ありがとう！"), "すてきな写真だね！\n\nあと、ありがとう！");
  assert.equal(appendNagiWelcome("", "あと、ありがとう！"), "あと、ありがとう！");
});

test("生成に失敗したときの定型文にも名前を入れる。日本語以外は英語", () => {
  assert.equal(
    fallbackNagiWelcomeLine(" すいばり ", "ja"),
    "あと、すいばり、Nagiに来てくれてありがとう！これからもよろしくね",
  );
  assert.match(fallbackNagiWelcomeLine("Alice", "fr"), /^Also, Alice, thank you for coming to Nagi!/);
  assert.equal(
    fallbackNagiWelcomeLine("", "ja"),
    "あと、Nagiに来てくれてありがとう！これからもよろしくね",
  );
});

test("ようこそ系は名前・画像の文字・alt で見て、連想語の「歓迎」では選ばない", () => {
  const emoji = (name: string, searchText: string | null = null, alt: string | null = null) => ({
    name,
    searchText,
    alt,
  });
  assert.equal(isWelcomeEmoji(emoji(":welcome:")), true);
  assert.equal(isWelcomeEmoji(emoji(":youkoso_2:")), true);
  assert.equal(isWelcomeEmoji(emoji(":kanban:", "ようこそ！\n看板")), true);
  assert.equal(isWelcomeEmoji(emoji(":banner:", null, "Welcome!")), true);
  assert.equal(
    isWelcomeEmoji(emoji(":okaeri:", "おかえり\nおかえりという文字\n帰宅\n歓迎")),
    false,
  );
  assert.equal(isWelcomeEmoji(emoji("welcome")), false);
});

test("基準時刻はレコードの createdAt、読めなければジョブの作成時刻", () => {
  const jobCreatedAt = new Date("2026-12-01T00:00:00.000Z");
  assert.equal(
    welcomeReferenceTime({
      createdAt: jobCreatedAt,
      recordJson: { createdAt: "2026-11-30T12:00:00.000Z" },
    }).toISOString(),
    "2026-11-30T12:00:00.000Z",
  );
  assert.equal(
    welcomeReferenceTime({ createdAt: jobCreatedAt, recordJson: { createdAt: "x" } }),
    jobCreatedAt,
  );
  assert.equal(welcomeReferenceTime({ createdAt: jobCreatedAt, recordJson: null }), jobCreatedAt);
});

test("ようこそのときだけ返信にもリアクションする。こっそりは触らない", () => {
  const post = {
    uri: "at://did:plc:alice/com.suibari.nagi.post/a",
    cid: "bafy",
    did: "did:plc:alice",
    text: "はじめまして",
    recordJson: {},
    embedImages: null,
    deletedAt: null,
    replyParentUri: "at://did:plc:bot/com.suibari.nagi.post/b",
    kossori: false,
  };
  assert.equal(skipReasonForPost(post), "reply");
  assert.equal(skipReasonForPost(post, { welcome: true }), undefined);
  assert.equal(skipReasonForPost({ ...post, kossori: true }, { welcome: true }), "kossori");
});
