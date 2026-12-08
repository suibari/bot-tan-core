import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPostThread,
  decideNagiReplyJob,
  nagiReplyFreqSkip,
  mentionedDids,
  mentionsDid,
} from "../src/postTargeting.js";

const BOT = "did:plc:bot";
const USER = "did:plc:user";
const OTHER = "did:plc:other";
/** 返信確率が未設定（100%）。 */
const ALWAYS = { sourceUri: "at://did:plc:user/app.suibari.nagi.post/rkey", replyFreq: undefined };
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

const freqOf = (replyFreq: unknown, sourceUri = ALWAYS.sourceUri) => ({ sourceUri, replyFreq });
const uris = Array.from({ length: 400 }, (_, i) => `at://${USER}/app.suibari.nagi.post/${i}`);

test("Nagi返信ジョブ: 返信確率0%なら新規投稿には積まず、理由と確率を返す", () => {
  for (const uri of uris.slice(0, 50))
    assert.deepEqual(decideNagiReplyJob({}, USER, BOT, true, freqOf(0, uri)), {
      enqueue: false,
      reason: "freq",
      userFreq: 0,
    });
});

test("Nagi返信ジョブ: 返信確率100%・未設定は常に積む", () => {
  for (const value of [100, null, undefined])
    for (const uri of uris.slice(0, 50))
      assert.deepEqual(decideNagiReplyJob({}, USER, BOT, true, freqOf(value, uri)), {
        enqueue: true,
        toBot: false,
      });
});

test("Nagi返信ジョブ: 同じ投稿なら何度判定しても同じ結論（積み手2か所で食い違わない）", () => {
  for (const uri of uris.slice(0, 50)) {
    const first = decideNagiReplyJob({}, USER, BOT, true, freqOf(50, uri));
    assert.deepEqual(decideNagiReplyJob({}, USER, BOT, true, freqOf(50, uri)), first);
  }
});

test("Nagi返信ジョブ: 返信確率50%ならおおよそ半分に積む", () => {
  const enqueued = uris.filter(
    (uri) => decideNagiReplyJob({}, USER, BOT, true, freqOf(50, uri)).enqueue,
  ).length;
  assert.ok(enqueued > 150 && enqueued < 250, `enqueued=${enqueued}`);
});

test("Nagi返信ジョブ: botたんへの返信（会話）には返信確率をかけない", () => {
  assert.deepEqual(
    decideNagiReplyJob({ reply: { root: ref(BOT), parent: ref(BOT) } }, USER, BOT, true, freqOf(0)),
    { enqueue: true, toBot: true },
  );
});

test("Nagi返信ジョブ: botたん宛のお絵描き依頼には返信確率をかけない", () => {
  const request = { text: "@bot 猫の絵を描いて", facets: [mention(BOT)] };
  assert.equal(nagiReplyFreqSkip(request, BOT, freqOf(0)), undefined);
  // メンションが無ければ、絵の話でも確率をかける（絵を載せる人に設定が効かなくなるため）。
  assert.equal(nagiReplyFreqSkip({ text: "猫の絵を描いた" }, BOT, freqOf(0)), 0);
  // メンションがあっても依頼らしくなければ確率をかける。
  assert.equal(nagiReplyFreqSkip({ text: "@bot おはよう", facets: [mention(BOT)] }, BOT, freqOf(0)), 0);
});
