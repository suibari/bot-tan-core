import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPostThread,
  decideNagiReplyJob,
  isPossibleNagiDrawingRequest,
  replyFreqAllows,
  mentionedDids,
  mentionsDid,
} from "../src/postTargeting.js";

const BOT = "did:plc:bot";
const USER = "did:plc:user";
const OTHER = "did:plc:other";
/** 返信確率が未設定（100%）。 */
const ALWAYS = { sourceUri: "at://did:plc:user/app.suibari.nagi.post/rkey", freq: 100 };
const ref = (did: string) => ({ uri: `at://${did}/app.bsky.feed.post/rkey` });
const mention = (did: string) => ({
  features: [{ $type: "app.bsky.richtext.facet#mention", did }],
});

test("全Mention Facetを出現順に走査する", () => {
  const record = { facets: [mention(OTHER), mention(BOT)] };
  assert.deepEqual(mentionedDids(record), [OTHER, BOT]);
  assert.equal(mentionsDid(record, BOT), true);
});

test("トップレベル・本人ルート・botルートを分類する", () => {
  assert.equal(classifyPostThread({}, USER, BOT, true), "top-level");
  assert.equal(
    classifyPostThread({ reply: { root: ref(USER), parent: ref(BOT) } }, USER, BOT, true),
    "self-thread",
  );
  assert.equal(
    classifyPostThread({ reply: { root: ref(BOT), parent: ref(BOT) } }, USER, BOT, true),
    "bot-thread",
  );
});

test("botルート内の第三者返信と第三者ルートを安全側で分離する", () => {
  assert.equal(
    classifyPostThread({ reply: { root: ref(BOT), parent: ref(OTHER) } }, USER, BOT, true),
    "bot-thread-third-party",
  );
  assert.equal(
    classifyPostThread({ reply: { root: ref(OTHER), parent: ref(BOT) } }, USER, BOT, true),
    "third-party-thread",
  );
  assert.equal(
    classifyPostThread({ reply: { root: {}, parent: {} } }, USER, BOT, true),
    "third-party-thread",
  );
});

test("Nagi返信ジョブ: トップレベル投稿は積み、bot宛ではない", () => {
  assert.deepEqual(decideNagiReplyJob({}, USER, BOT, true, ALWAYS), {
    enqueue: true,
    toBot: false,
  });
});

test("Nagi返信ジョブ: bot自身・サイレント・宛先違いは積まない", () => {
  assert.deepEqual(decideNagiReplyJob({}, BOT, BOT, true, ALWAYS), {
    enqueue: false,
    reason: "own-post",
  });
  assert.deepEqual(
    decideNagiReplyJob({ botSilent: true } as any, USER, BOT, true, ALWAYS),
    { enqueue: false, reason: "bot-silent" },
  );
  assert.deepEqual(
    decideNagiReplyJob({ replyGate: "nobody" } as any, USER, BOT, true, ALWAYS),
    { enqueue: false, reason: "bot-silent" },
  );
  assert.deepEqual(decideNagiReplyJob({ replyGate: "bot" } as any, USER, BOT, true, ALWAYS), {
    enqueue: true,
    toBot: false,
  });
  assert.deepEqual(
    decideNagiReplyJob({ reply: { root: ref(USER), parent: ref(OTHER) } }, USER, BOT, true, ALWAYS),
    { enqueue: false, reason: "not-addressed" },
  );
});

test("Nagi返信ジョブ: 利用登録の無い人の投稿には、bot宛でも積まない", () => {
  assert.deepEqual(decideNagiReplyJob({}, USER, BOT, false, ALWAYS), {
    enqueue: false,
    reason: "unregistered",
  });
  assert.deepEqual(
    decideNagiReplyJob({ reply: { root: ref(BOT), parent: ref(BOT) } }, USER, BOT, false, ALWAYS),
    { enqueue: false, reason: "unregistered" },
  );
  // botたん自身は登録の有無より先に own-post で止める。
  assert.deepEqual(decideNagiReplyJob({}, BOT, BOT, false, ALWAYS), {
    enqueue: false,
    reason: "own-post",
  });
});

test("Nagi返信ジョブ: bot宛の返信は積み、第三者スレッドへの割り込みは積まない", () => {
  assert.deepEqual(
    decideNagiReplyJob({ reply: { root: ref(BOT), parent: ref(BOT) } }, USER, BOT, true, ALWAYS),
    { enqueue: true, toBot: true },
  );
  assert.deepEqual(
    decideNagiReplyJob(
      { reply: { root: ref(OTHER), parent: ref(OTHER) }, facets: [mention(BOT)] },
      USER,
      BOT,
      true,
      ALWAYS,
    ),
    { enqueue: false, reason: "third-party-thread" },
  );
});

const freqOf = (freq: unknown, sourceUri = ALWAYS.sourceUri) => ({ sourceUri, freq });
const uris = Array.from({ length: 2000 }, (_, i) => `at://${USER}/app.suibari.nagi.post/${i}`);

test("返信確率: 0%なら常に見送り、100%なら常に返信", () => {
  for (const uri of uris) {
    assert.equal(replyFreqAllows(uri, 0), false);
    assert.equal(replyFreqAllows(uri, 100), true);
  }
});

test("返信確率: 未設定・範囲外・数でない値は既定の100に寄せる", () => {
  for (const value of [null, undefined, "", 101, 150, -1, -50, "abc", Number.NaN])
    for (const uri of uris.slice(0, 200)) assert.equal(replyFreqAllows(uri, value), true, `${value}`);
});

test("返信確率: 同じ URI なら常に同じ結果になる", () => {
  for (const uri of uris.slice(0, 200)) {
    const first = replyFreqAllows(uri, 50);
    for (let i = 0; i < 5; i++) assert.equal(replyFreqAllows(uri, 50), first);
  }
});

test("返信確率: 多数の URI で50%がおおよそ半分に収まる", () => {
  for (const freq of [10, 50, 90]) {
    const allowed = uris.filter((uri) => replyFreqAllows(uri, freq)).length;
    const ratio = (allowed / uris.length) * 100;
    assert.ok(Math.abs(ratio - freq) < 5, `freq=${freq} ratio=${ratio}`);
  }
});

test("Nagi返信ジョブ: 確率が外れたトップレベル投稿は reason freq で積まない", () => {
  assert.deepEqual(decideNagiReplyJob({}, USER, BOT, true, freqOf(0)), {
    enqueue: false,
    reason: "freq",
  });
  // 判定は replyFreqAllows と一致する（3か所の積み手で同じ結論になる）。
  for (const uri of uris.slice(0, 200))
    assert.equal(
      decideNagiReplyJob({}, USER, BOT, true, freqOf(50, uri)).enqueue,
      replyFreqAllows(uri, 50),
    );
});

test("Nagi返信ジョブ: botたん宛の返信（会話）は確率に関係なく積む", () => {
  assert.deepEqual(
    decideNagiReplyJob({ reply: { root: ref(BOT), parent: ref(BOT) } }, USER, BOT, true, freqOf(0)),
    { enqueue: true, toBot: true },
  );
});

test("Nagi返信ジョブ: お絵描きの依頼かもしれない投稿は確率で落とさず積む（判定はワーカー）", () => {
  for (const text of ["猫の絵を描いて", "draw a cat", "イラストかいて"])
    assert.deepEqual(decideNagiReplyJob({ text }, USER, BOT, true, freqOf(0)), {
      enqueue: true,
      toBot: false,
    });
  assert.deepEqual(decideNagiReplyJob({ text: "今日はいい天気" }, USER, BOT, true, freqOf(0)), {
    enqueue: false,
    reason: "freq",
  });
});

test("お絵描きの依頼かもしれない投稿の判定", () => {
  assert.equal(isPossibleNagiDrawingRequest({ text: "猫の絵を描いて" }), true);
  assert.equal(isPossibleNagiDrawingRequest({ text: "おはよう" }), false);
  assert.equal(isPossibleNagiDrawingRequest({}), false);
});
