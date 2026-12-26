import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBlueskyPushPayload,
  buildHomeDigestPushPayload,
  buildPushPayload,
  cardSubjectPushBody,
  postPushBody,
  pushText,
  type PushNotificationType,
} from "../src/services/pushPayload.js";

const ja = (input: Parameters<typeof postPushBody>[0]) => pushText(postPushBody(input), "ja");

test("buildPushPayload applies the notification presentation policy", () => {
  const cases: Array<{
    type: PushNotificationType;
    actionText?: string;
    contentText?: string;
    title: string;
    body: string;
  }> = [
    {
      type: "reply",
      contentText: "新しい返信です",
      title: "凪さんが返信しました",
      body: "新しい返信です",
    },
    {
      type: "mention",
      contentText: "@you お知らせです",
      title: "凪さんがあなたをメンションしました",
      body: "@you お知らせです",
    },
    {
      type: "reaction",
      actionText: "🌊",
      contentText: "リアクションされた投稿",
      title: "凪さんが🌊でリアクションしました",
      body: "リアクションされた投稿",
    },
    {
      type: "diary",
      contentText: "今日の日記",
      title: "botたんが日記を書きました",
      body: "今日の日記",
    },
    {
      type: "analysis",
      contentText: "端末通知には出さないタグライン",
      title: "botたんがあなたの名刺を更新しました",
      body: "",
    },
    {
      type: "mood",
      title: "あなたの気持ちが感情グラフに載りました",
      body: "ポストから読み取った気持ちを、アクティビティで振り返れます",
    },
    {
      type: "chronicle",
      title: "botたんがあなたの年表を更新しました",
      body: "",
    },
    {
      type: "gift",
      actionText: "三日坊主のリベンジャー",
      title: "あなたの『三日坊主のリベンジャー』が凪さんに届きました",
      body: "",
    },
  ];

  for (const [index, expected] of cases.entries()) {
    const payload = buildPushPayload({
      type: expected.type,
      notificationId: `notification-${index}`,
      actorName: "凪",
      actionText: expected.actionText,
      contentText: expected.contentText,
    });
    assert.equal(payload.title, expected.title);
    assert.equal(payload.body, expected.body);
    assert.equal(payload.tag, `${expected.type}-notification-${index}`);
    assert.equal(payload.url, "/notifications");
  }
});

test("アドカレの通知はカレンダーを開く", () => {
  const payload = buildPushPayload({
    type: "advent",
    notificationId: "advent-1",
    actorName: "botたん",
    actionText: "3",
  });
  assert.equal(payload.title, "botたんからクリスマスカードが届きました");
  assert.equal(payload.body, "あなたのポストがアドベントカレンダー 3 日目のカードになりました");
  assert.equal(payload.tag, "advent-advent-1");
  assert.equal(payload.url, "/advent");
});

test("reaction title supports Bluemoji aliases and a missing emoji fallback", () => {
  assert.equal(
    buildPushPayload({
      type: "reaction",
      notificationId: "bluemoji",
      actorName: "凪",
      actionText: ":nagi_wave:",
      contentText: "対象投稿",
    }).title,
    "凪さんが:nagi_wave:でリアクションしました",
  );
  assert.equal(
    buildPushPayload({
      type: "reaction",
      notificationId: "fallback",
      actorName: "凪",
    }).title,
    "凪さんがリアクションしました",
  );
});

test("notification tags remain unique for notifications of the same type", () => {
  const first = buildPushPayload({
    type: "reply",
    notificationId: "first",
    actorName: "凪",
  });
  const second = buildPushPayload({
    type: "reply",
    notificationId: "second",
    actorName: "凪",
  });
  assert.notEqual(first.tag, second.tag);
});

test("postPushBody hides CW text and describes attachment-only posts", () => {
  assert.equal(ja({ text: "見せない本文", contentWarning: true }), "Content Warning付き投稿");
  assert.equal(ja({ text: "", hasImages: true }), "画像付きの投稿");
  assert.equal(ja({ text: "", hasQuote: true }), "引用付きの投稿");
  assert.equal(ja({ text: "" }), "");
});

test("postPushBody normalizes whitespace and truncates long text", () => {
  assert.equal(ja({ text: "  波\n  の音  " }), "波 の音");
  const long = "波".repeat(81);
  assert.equal(ja({ text: long }), `${"波".repeat(80)}…`);
});

test("emoji generation push names the requested text", () => {
  const done = buildPushPayload({ type: "emoji", notificationId: "n1", actorName: "botたん", actionText: "それな" });
  assert.equal(done.title, "「それな」の絵文字ができました");
  assert.equal(done.body, "候補から選んで登録できます");
  const failed = buildPushPayload({
    type: "emoji",
    notificationId: "n2",
    actorName: "botたん",
    actionText: "それな",
    contentText: "failed",
  });
  assert.equal(failed.title, "「それな」の絵文字を作れませんでした");
  assert.equal(failed.tag, "emoji-n2");
});

test("英語の購読には英語の文面を作る（NOTIFY-12）", () => {
  const reply = buildPushPayload({
    type: "reply",
    notificationId: "en-1",
    actorName: "Nagi",
    contentText: "hello",
    locale: "en",
  });
  assert.equal(reply.title, "Nagi replied");
  assert.equal(reply.body, "hello");
  assert.equal(reply.tag, "reply-en-1");

  const advent = buildPushPayload({
    type: "advent",
    notificationId: "en-2",
    actorName: "Bot-tan",
    actionText: "3",
    locale: "en",
  });
  assert.equal(advent.title, "A Christmas card from Bot-tan has arrived");
  assert.equal(advent.body, "Your post became the card for day 3 of the Advent Calendar");

  const gift = buildPushPayload({
    type: "gift",
    notificationId: "en-3",
    actorName: "Nagi",
    actionText: { ja: "三日坊主のリベンジャー", en: "Three-Day Avenger" },
    locale: "en",
  });
  assert.equal(gift.title, 'Your "Three-Day Avenger" reached Nagi');

  const types: PushNotificationType[] = [
    "reply", "reaction", "mention", "diary", "analysis", "gift", "emoji", "chronicle", "mood", "advent",
  ];
  for (const type of types) {
    const payload = buildPushPayload({ type, notificationId: type, actorName: "Nagi", locale: "en" });
    assert.doesNotMatch(payload.title + payload.body, /[\u3040-\u30ff\u4e00-\u9fff]/, type);
  }
});

test("言語を持たない旧購読は日本語のまま", () => {
  const payload = buildPushPayload({ type: "diary", notificationId: "n", actorName: "botたん" });
  assert.equal(payload.title, "botたんが日記を書きました");
});

test("添付だけの投稿とカードの本文も購読の言語で出す", () => {
  assert.equal(pushText(postPushBody({ text: "", hasImages: true }), "en"), "Post with images");
  assert.equal(pushText(postPushBody({ text: "x", contentWarning: true }), "en"), "Post with a content warning");
  assert.equal(pushText(postPushBody({ text: "本文" }), "en"), "本文");
  const zenkatsu = cardSubjectPushBody({
    kind: "zenkatsu",
    theme: { ja: "朝ごはん", en: "Breakfast" },
    cardNames: [
      { ja: "パン", en: "Bread" },
      { ja: "牛乳", en: "Milk" },
    ],
  });
  assert.equal(pushText(zenkatsu, "ja"), "「朝ごはん」に パン・牛乳");
  assert.equal(pushText(zenkatsu, "en"), 'Bread, Milk for "Breakfast"');
  const got = cardSubjectPushBody({ kind: "cardGet", cardName: { ja: "パン", en: "Bread" } });
  assert.equal(pushText(got, "ja"), "パン をゲット");
  assert.equal(pushText(got, "en"), "Got Bread");
});

test("Bluesky の通知も購読の言語で出す", () => {
  const base = { recordUri: "at://x/app.bsky.feed.post/1", recipientDid: "did:plc:r", actorName: "Nagi" };
  assert.equal(
    buildBlueskyPushPayload({ ...base, type: "blueskyLike", body: "", locale: "en" }).title,
    "Nagi liked your post on Bluesky",
  );
  assert.equal(
    buildBlueskyPushPayload({ ...base, type: "blueskyLike", body: "" }).title,
    "NagiさんがBlueskyでいいねしました",
  );
});

test("おるすばんbotたんの Push は機能名と固定の1文だけで、要約ごとに tag が変わる", () => {
  const ja = buildHomeDigestPushPayload("d1", "ja");
  assert.deepEqual(ja, {
    title: "おるすばんbotたん",
    body: "ホームの新しい投稿をまとめました",
    type: "homeDigest",
    tag: "homeDigest-d1",
    url: "/",
  });
  assert.equal(buildHomeDigestPushPayload("d1", "en").title, "Bot-tan");
  assert.notEqual(buildHomeDigestPushPayload("d2").tag, ja.tag);
});
