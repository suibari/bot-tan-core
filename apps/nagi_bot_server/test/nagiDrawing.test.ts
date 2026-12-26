import assert from "node:assert/strict";
import test from "node:test";
import { hasDrawingHint } from "@bsky-affirmative-bot/shared-configs";
import {
  createNagiDrawingQueue,
  enqueueNagiDrawingGift,
  giftSourceText,
  giftWriting,
  isNagiDrawingRequestAddressed,
  offerNagiDrawingGiftWithoutReply,
  nagiDrawingGiftText,
  nagiDrawingLang,
  nagiDrawingReplyThread,
  prepareNagiDrawingRequest,
  processNagiDrawingJob,
  type NagiDrawingDeps,
  type NagiDrawingJob,
  type NagiDrawingRequestDeps,
  NAGI_GIFT_MODERATION_CHECKS,
  NAGI_GIFT_MODERATION_RETRY_MS,
} from "../src/nagiDrawing.js";
import { moderationStateOf, type NagiModerationState } from "../src/nagiModerationState.js";

const thread = {
  sourceUri: "at://did:plc:alice/com.suibari.nagi.post/3abc",
  authorDid: "did:plc:alice",
  lang: "ja" as const,
  root: { uri: "at://did:plc:alice/com.suibari.nagi.post/3abc", cid: "bafy-source" },
  parent: { uri: "at://did:plc:alice/com.suibari.nagi.post/3abc", cid: "bafy-source" },
};

const gift = (overrides: Partial<NagiDrawingJob> = {}): NagiDrawingJob =>
  ({ ...thread, kind: "gift", text: "第一志望に合格した！！", ...overrides }) as NagiDrawingJob;

const request = (overrides: Partial<NagiDrawingJob> = {}): NagiDrawingJob =>
  ({ ...thread, kind: "request", subject: "猫", day: "2026-09-14", ...overrides }) as NagiDrawingJob;

const image = { data: Buffer.from("png"), mimeType: "image/png", width: 832, height: 1216 };

function fakeDeps(overrides: Partial<NagiDrawingDeps> = {}) {
  const calls: string[] = [];
  const published: Array<{ text: string; hasImage: boolean }> = [];
  const writings: unknown[] = [];
  const sources: string[] = [];
  const checks: string[] = [];
  const sleeps: number[] = [];
  const deps: NagiDrawingDeps = {
    // 既定は止めていない人。呼ばれた回数は calls に残さない（従来の呼び出し順の検証を変えない）。
    async giftEnabled() {
      return true;
    },
    async hasDrawnToday() {
      calls.push("hasDrawnToday");
      return false;
    },
    async judgeGift() {
      calls.push("judgeGift");
      return { gift: true, mood: "very_happy", scene: "botたんがケーキで一緒に喜んでいる" };
    },
    async claim() {
      calls.push("claim");
      return { status: "claimed", day: "2026-09-14" };
    },
    async release(sourceUri, day) {
      calls.push(`release:${sourceUri}:${day}`);
    },
    async recipientName() {
      return "すいばり";
    },
    async draw(sourceText, writing) {
      calls.push(`draw:${sourceText.split("\n")[0]}`);
      writings.push(writing);
      sources.push(sourceText);
      return image;
    },
    async publish(_thread, content) {
      calls.push("publish");
      published.push({ text: content.text, hasImage: Boolean(content.image) });
    },
    async moderationState() {
      checks.push("visible");
      return "visible";
    },
    async sleep(ms) {
      sleeps.push(ms);
    },
    ...overrides,
  };
  return { deps, calls, published, writings, sources, checks, sleeps };
}

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, { log, warn, error });
  }
};

test("2段階目は会話のルートではなく、起点のユーザー投稿へ直接返信する", () => {
  const root = { uri: "at://did:plc:bot/com.suibari.nagi.post/scheduled", cid: "bafy-root" };
  const source = { uri: thread.sourceUri, cid: "bafy-request" };
  assert.deepEqual(nagiDrawingReplyThread(source, root), { root, parent: source });
});

// ---------------------------------------------------------------------------
// 依頼
// ---------------------------------------------------------------------------

function fakeRequestDeps(overrides: Partial<NagiDrawingRequestDeps> = {}) {
  const calls: string[] = [];
  const enqueued: NagiDrawingJob[] = [];
  const deps: NagiDrawingRequestDeps = {
    available: () => true,
    async judgeRequest() {
      calls.push("judgeRequest");
      return { intent: "request", allowed: true, concern: "none", subject: "猫" };
    },
    async claim() {
      calls.push("claim");
      return { status: "claimed", day: "2026-09-14" };
    },
    enqueue(job) {
      enqueued.push(job);
      return true;
    },
    ...overrides,
  };
  return { deps, calls, enqueued };
}

const input = {
  sourceUri: thread.sourceUri,
  authorDid: thread.authorDid,
  text: "botたん、猫の絵描いて！",
  langs: ["ja"],
};

test("依頼なら枠を取って「描いてみるね」を返し、返信を投稿できたら描画を積む", async () => {
  const { deps, calls, enqueued } = fakeRequestDeps();
  const prepared = await prepareNagiDrawingRequest(input, deps);
  assert.ok(prepared);
  assert.match(prepared.comment, /「猫」、いまから描いてみるね/);
  assert.deepEqual(calls, ["judgeRequest", "claim"]);
  // 返信の cid が決まるまでは積まない（絵をぶら下げる先が無い）。
  assert.equal(enqueued.length, 0);

  prepared.onReplyPosted?.({ root: thread.root, parent: thread.parent });
  assert.deepEqual(enqueued, [request()]);
});

test("絵の話をしていない投稿や描けない状態では判定しない", async () => {
  const noHint = fakeRequestDeps();
  assert.equal(await prepareNagiDrawingRequest({ ...input, text: "今日は晴れ" }, noHint.deps), undefined);
  assert.deepEqual(noHint.calls, []);

  const unavailable = fakeRequestDeps({ available: () => false });
  assert.equal(await prepareNagiDrawingRequest(input, unavailable.deps), undefined);
  assert.deepEqual(unavailable.calls, []);
});

test("依頼でなければ通常の返信へ流す", async () => {
  const { deps, calls } = fakeRequestDeps({ judgeRequest: async () => ({ intent: "none" }) });
  assert.equal(await prepareNagiDrawingRequest(input, deps), undefined);
  assert.equal(calls.includes("claim"), false);
});

test("描けない依頼は枠を取らずに断る", async () => {
  const { deps, calls } = fakeRequestDeps({
    judgeRequest: async () => ({
      intent: "request",
      allowed: false,
      concern: "real_person",
      subject: "有名人",
    }),
  });
  const prepared = await quiet(() => prepareNagiDrawingRequest(input, deps));
  assert.ok(prepared);
  assert.match(prepared.comment, /描けないんだ/);
  assert.equal(prepared.onReplyPosted, undefined);
  assert.equal(calls.includes("claim"), false);
});

test("サービス枠が無ければ理由を返して描かない。機能停止中は通常の返信へ流す", async () => {
  const limited = fakeRequestDeps({ claim: async () => ({ status: "service_limit", day: "2026-09-14" }) });
  const prepared = await prepareNagiDrawingRequest(input, limited.deps);
  assert.ok(prepared);
  assert.match(prepared.comment, /手がくたくた/);
  assert.equal(prepared.onReplyPosted, undefined);

  const disabled = fakeRequestDeps({ claim: async () => ({ status: "disabled", day: "2026-09-14" }) });
  assert.equal(await prepareNagiDrawingRequest(input, disabled.deps), undefined);
});

test("依頼の絵は描いて投稿し、描けなければ枠を返して知らせる", async () => {
  const drawn = fakeDeps();
  assert.equal(await processNagiDrawingJob(request(), drawn.deps), "drawn");
  assert.deepEqual(drawn.calls, ["draw:### 描いてほしいと頼まれた絵", "publish"]);
  // 依頼は、依頼文が頼んだ言葉だけを書く。
  assert.deepEqual(drawn.writings, ["requested"]);
  assert.deepEqual(drawn.published, [{ text: "できたよ！「猫」を描いてみたよ。受け取ってくれたらうれしいな。", hasImage: true }]);

  const failed = fakeDeps({ draw: async () => null });
  assert.equal(await processNagiDrawingJob(request(), failed.deps), "failed");
  assert.ok(failed.calls.includes(`release:${thread.sourceUri}:2026-09-14`));
  assert.equal(failed.published.length, 1);
  assert.equal(failed.published[0].hasImage, false);
  assert.match(failed.published[0].text, /うまく描けなかった/);
});

// ---------------------------------------------------------------------------
// 贈り物
// ---------------------------------------------------------------------------

test("気持ちが大きく動いた投稿には、判定後に枠を取ってその場面を描いて贈る", async () => {
  const { deps, calls, published, writings, sources: drawnSources } = fakeDeps();
  assert.equal(await processNagiDrawingJob(gift(), deps), "drawn");
  assert.deepEqual(calls, ["hasDrawnToday", "judgeGift", "claim", "draw:### botたんが贈る絵の場面", "publish"]);
  assert.equal(published[0].hasImage, true);
  // 相手の名前を宛名にして絵に入れる。何に書くかは場面に合わせてシーン変換が選ぶ。
  assert.deepEqual(writings, [giftWriting("すいばり", "ja")]);
  assert.match(drawnSources.at(-1)!, /### 絵に書く言葉\n「すいばりさんへ」/);
});

test("贈り物の宛名が使えなければ、場面の材料に書く言葉を足さない", () => {
  assert.equal(giftSourceText("場面", undefined), "### botたんが贈る絵の場面\n場面");
});

test("贈り物の宛名は、敬称を重ねず、使えない名前なら文字を入れない", () => {
  const ja = giftWriting("すいばり", "ja");
  assert.ok(ja && typeof ja === "object");
  assert.equal(ja.words, "すいばりさんへ");
  assert.match(ja.sentence, /letter clearly reads "すいばりさんへ"/);
  assert.equal((giftWriting("ぎんちゃん", "ja") as { words: string }).words, "ぎんちゃんへ");
  assert.equal((giftWriting("suibari", "en") as { words: string }).words, "To suibari");
  // 絵文字と引用符は外す。
  assert.equal((giftWriting("🌸「すいばり」🌸", "ja") as { words: string }).words, "すいばりさんへ");
  assert.equal(giftWriting(null, "ja"), undefined);
  assert.equal(giftWriting("🌸🌸", "ja"), undefined);
  assert.equal(giftWriting("とてもとてもながいなまえのひとです", "ja"), undefined);
});

test("元投稿の添付画像を贈り物の場面判定へ渡す", async () => {
  const images = [{ image_url: "https://pds.example/blob", mimeType: "image/png" }];
  let received: unknown;
  const { deps } = fakeDeps({
    async judgeGift(_text, sourceImages) {
      received = sourceImages;
      return { gift: false };
    },
  });
  assert.equal(await processNagiDrawingJob(gift({ images }), deps), "not_moved");
  assert.deepEqual(received, images);
});

test("自動プレゼントは同じ人に1日1回だけで、判定の LLM も再実行しない", async () => {
  const { deps, calls } = fakeDeps({ hasDrawnToday: async () => true });
  assert.equal(await processNagiDrawingJob(gift(), deps), "already_drawn");
  assert.deepEqual(calls, []);
});

test("気持ちが動いていなければ枠を取らず、枠が無ければ描かない", async () => {
  const notMoved = fakeDeps({ judgeGift: async () => ({ gift: false }) });
  assert.equal(await processNagiDrawingJob(gift(), notMoved.deps), "not_moved");
  assert.deepEqual(notMoved.calls, ["hasDrawnToday"]);

  const limited = fakeDeps({ claim: async () => ({ status: "service_limit", day: "2026-09-14" }) });
  assert.equal(await processNagiDrawingJob(gift(), limited.deps), "limited");
  assert.equal(limited.calls.some((call) => call.startsWith("draw")), false);
});

test("贈れなかったときは枠を返すが、頼まれていないので知らせない", async () => {
  const noImage = fakeDeps({ draw: async () => null });
  assert.equal(await processNagiDrawingJob(gift(), noImage.deps), "failed");
  assert.ok(noImage.calls.includes(`release:${thread.sourceUri}:2026-09-14`));
  assert.equal(noImage.published.length, 0);

  const publishFails = fakeDeps({
    publish: async () => {
      throw new Error("PDS down");
    },
  });
  assert.equal(await quiet(() => processNagiDrawingJob(gift(), publishFails.deps)), "failed");
  assert.ok(publishFails.calls.includes(`release:${thread.sourceUri}:2026-09-14`));
});

/** 呼ばれるたびに states を順に返し、尽きたら最後の状態を返し続ける。 */
const moderationSequence = (...states: NagiModerationState[]) => {
  const seen: NagiModerationState[] = [];
  return {
    seen,
    async moderationState() {
      const state = states[Math.min(seen.length, states.length - 1)];
      seen.push(state);
      return state;
    },
  };
};

test("贈り物は投稿直前にモデレーションを確かめ、問題なければ従来どおり贈る", async () => {
  const { deps, calls, published, checks, sleeps } = fakeDeps();
  assert.equal(await processNagiDrawingJob(gift(), deps), "drawn");
  // 描く前に1回（落ちた投稿へ GPU を使わない）、投稿の直前に1回。
  assert.deepEqual(checks, ["visible", "visible"]);
  assert.deepEqual(sleeps, []);
  assert.equal(calls.at(-1), "publish");
  assert.equal(published.length, 1);
});

test("描いている間にモデレーションで落とされた投稿には贈らず、枠を返す", async () => {
  const sequence = moderationSequence("pending", "removed");
  const { deps, calls, published } = fakeDeps({ moderationState: sequence.moderationState });
  assert.equal(await quiet(() => processNagiDrawingJob(gift(), deps)), "removed");
  assert.deepEqual(sequence.seen, ["pending", "removed"]);
  assert.ok(calls.some((call) => call.startsWith("draw:")));
  assert.ok(calls.includes(`release:${thread.sourceUri}:2026-09-14`));
  assert.ok(!calls.includes("publish"));
  assert.equal(published.length, 0);
});

test("既に落とされた投稿は、判定の LLM も描画も回さない", async () => {
  const sequence = moderationSequence("removed");
  const { deps, calls } = fakeDeps({ moderationState: sequence.moderationState });
  assert.equal(await quiet(() => processNagiDrawingJob(gift(), deps)), "removed");
  assert.deepEqual(calls, ["hasDrawnToday"]);
});

test("投稿直前に判定待ちなら短い間隔で確かめ直し、判定が付けば贈る", async () => {
  const sequence = moderationSequence("pending", "pending", "pending", "visible");
  const { deps, published, sleeps } = fakeDeps({ moderationState: sequence.moderationState });
  assert.equal(await processNagiDrawingJob(gift(), deps), "drawn");
  assert.deepEqual(sleeps, [NAGI_GIFT_MODERATION_RETRY_MS, NAGI_GIFT_MODERATION_RETRY_MS]);
  assert.equal(published.length, 1);
});

test("判定待ち（AppView に行が無い）が続けば、再確認の上限で贈り物を見送る", async () => {
  const sequence = moderationSequence("pending");
  const { deps, calls, published, sleeps } = fakeDeps({ moderationState: sequence.moderationState });
  assert.equal(await quiet(() => processNagiDrawingJob(gift(), deps)), "unmoderated");
  // 描く前の1回 + 投稿直前の上限回数。
  assert.equal(sequence.seen.length, 1 + NAGI_GIFT_MODERATION_CHECKS);
  assert.equal(sleeps.length, NAGI_GIFT_MODERATION_CHECKS - 1);
  assert.ok(sleeps.every((ms) => ms === NAGI_GIFT_MODERATION_RETRY_MS));
  assert.ok(calls.includes(`release:${thread.sourceUri}:2026-09-14`));
  assert.equal(published.length, 0);
});

test("依頼の絵は、受付の返事と食い違わないようモデレーションの確認で止めない", async () => {
  const sequence = moderationSequence("pending");
  const { deps, published } = fakeDeps({ moderationState: sequence.moderationState });
  assert.equal(await processNagiDrawingJob(request(), deps), "drawn");
  assert.deepEqual(sequence.seen, []);
  assert.equal(published.length, 1);
});

test("AppView の行が無い・判定待ちは pending、落とされていれば removed", () => {
  assert.equal(moderationStateOf(undefined), "pending");
  assert.equal(moderationStateOf({ deletedAt: null, moderationVersion: null }), "pending");
  assert.equal(moderationStateOf({ deletedAt: new Date(), moderationVersion: "v3" }), "removed");
  assert.equal(moderationStateOf({ deletedAt: new Date(), moderationVersion: null }), "removed");
  assert.equal(moderationStateOf({ deletedAt: null, moderationVersion: "skipped" }), "visible");
  assert.equal(moderationStateOf({ deletedAt: null, moderationVersion: "legacy" }), "visible");
});

test("本文の無い投稿（画像だけ）には贈り物の判定をしない", async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await processNagiDrawingJob(gift({ text: "  " }), deps), "empty");
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------------------
// キュー
// ---------------------------------------------------------------------------

test("キューは直列で処理し、同じ人の贈り物は新しい投稿で置き換える", async () => {
  await quiet(async () => {
    const judged: string[] = [];
    let release!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = fakeDeps({
      async judgeGift(text) {
        judged.push(text);
        if (judged.length === 1) await firstBlocked;
        return { gift: false };
      },
    });
    const queue = createNagiDrawingQueue(deps);

    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:alice", text: "a1" })), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:bob", text: "b1" })), true);
    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:bob", text: "b2" })), true);
    assert.equal(queue.size(), 1);

    release();
    await queue.idle();
    assert.deepEqual(judged, ["a1", "b2"]);
  });
});

test("溢れた贈り物は捨てるが、枠を取った依頼は捨てない", async () => {
  await quiet(async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = fakeDeps({
      async hasDrawnToday() {
        await blocked;
        return true;
      },
    });
    const queue = createNagiDrawingQueue(deps, 1);
    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:a" })), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:b" })), true);
    assert.equal(queue.enqueue(gift({ authorDid: "did:plc:c" })), false);
    assert.equal(queue.enqueue(request({ authorDid: "did:plc:d" })), true);
    assert.equal(queue.size(), 2);
    release();
    await queue.idle();
  });
});

test("本文は投稿の言語に合わせ、贈り物の喜びの側でも祝福の断定をしない", () => {
  assert.equal(nagiDrawingLang(["ja-JP"]), "ja");
  assert.equal(nagiDrawingLang(["en"]), "en");
  assert.equal(nagiDrawingLang(undefined), "en");
  // very_happy は達成とは限らない。未完了のことを祝う事故を起こさない。
  assert.doesNotMatch(nagiDrawingGiftText("very_happy", "ja"), /おめでとう/);
  assert.doesNotMatch(nagiDrawingGiftText("very_happy", "en"), /congrat/i);
});

test("添付画像を依頼判定へ渡し、短い題名ではなく画像の場面を描く", async () => {
  const images = [{ image_url: "https://pds.example/blob", mimeType: "image/png" }];
  const scene = "botたんが海辺で赤い傘を持ち、左を向いて座っている。夕日が右奥に見える。";
  const { deps, enqueued } = fakeRequestDeps({
    async judgeRequest(text, refs) {
      assert.equal(text, "botたん、こういうのを描いて");
      assert.deepEqual(refs, images);
      return { intent: "request", allowed: true, concern: "none", subject: "海辺のbotたん", scene };
    },
  });
  const prepared = await prepareNagiDrawingRequest({ ...input, text: "botたん、こういうのを描いて", images }, deps);
  assert.ok(prepared);
  assert.match(prepared.comment, /「海辺のbotたん」/);
  prepared.onReplyPosted?.({ root: thread.root, parent: thread.parent });
  const drawing = fakeDeps({ async draw(source) {
    assert.equal(source, `### 描いてほしいと頼まれた絵\n${scene}`);
    return image;
  } });
  assert.equal(await processNagiDrawingJob(enqueued[0], drawing.deps), "drawn");
});

test("参考画像が読めないときは枠を取らず再送を案内する", async () => {
  const { deps, calls, enqueued } = fakeRequestDeps({ judgeRequest: async () => ({ intent: "unavailable" }) });
  const prepared = await prepareNagiDrawingRequest(input, deps);
  assert.match(prepared!.comment, /参考画像をうまく読み取れなかった/);
  assert.equal(prepared!.onReplyPosted, undefined);
  assert.equal(calls.includes("claim"), false);
  assert.equal(enqueued.length, 0);
});

test("絵の話をしている投稿だけを LLM の判定へ回す", () => {
  for (const text of ["botたん、猫の絵描いて！", "なにかイラストかいてほしいな", "Bot-tan, draw me a cat"]) {
    assert.equal(hasDrawingHint(text), true, text);
  }
  for (const text of ["botたんおはよう", "DJお願い", "分析して"]) {
    assert.equal(hasDrawingHint(text), false, text);
  }
});

const BOT_DID = "did:plc:bot";
const botMention = { features: [{ $type: "app.bsky.richtext.facet#mention", did: BOT_DID }] };

test("お絵描きの依頼は botたんへのメンションか返信のときだけ扱う", () => {
  // メンション
  assert.equal(isNagiDrawingRequestAddressed({ facets: [botMention] }, BOT_DID), true);
  // botたんへの返信
  const botPost = { uri: `at://${BOT_DID}/com.suibari.nagi.post/1` };
  assert.equal(isNagiDrawingRequestAddressed({ reply: { root: botPost, parent: botPost } }, BOT_DID), true);
  // メンションの無いトップレベル投稿（「猫の絵を描いた」のような披露）は対象外
  assert.equal(isNagiDrawingRequestAddressed({}, BOT_DID), false);
  // 他人へのメンション・他人への返信も対象外
  const other = { uri: "at://did:plc:other/com.suibari.nagi.post/1" };
  assert.equal(
    isNagiDrawingRequestAddressed(
      { facets: [{ features: [{ $type: "app.bsky.richtext.facet#mention", did: "did:plc:other" }] }] },
      BOT_DID,
    ),
    false,
  );
  assert.equal(isNagiDrawingRequestAddressed({ reply: { root: other, parent: other } }, BOT_DID), false);
});

test("返信確率で見送った新規投稿にも贈り物の判定機会を残す", async () => {
  const enqueued: unknown[] = [];
  const images = [{ url: "https://pds.example/blob", mimeType: "image/png" }] as any;
  const ok = await offerNagiDrawingGiftWithoutReply(
    {
      uri: thread.sourceUri,
      cid: "bafy-source",
      authorDid: thread.authorDid,
      record: { text: "第一志望に合格した！！", langs: ["ja"] },
    },
    { enqueue: (input) => (enqueued.push(input), true), imageRefs: async () => images },
  );
  assert.equal(ok, true);
  assert.deepEqual(enqueued, [
    {
      sourceUri: thread.sourceUri,
      authorDid: thread.authorDid,
      text: "第一志望に合格した！！",
      images,
      langs: ["ja"],
      // 絵は起点の投稿への直接リプライ（返信ワーカーからの贈り物と同じ形）。
      root: thread.root,
      parent: thread.parent,
    },
  ]);
});

test("贈り物の判定機会: 画像を読めなくても本文だけで判定に回し、返信と本文なしは回さない", async () => {
  const enqueued: any[] = [];
  const deps = {
    enqueue: (input: any) => (enqueued.push(input), true),
    imageRefs: async () => {
      throw new Error("pds down");
    },
  };
  const post = { uri: thread.sourceUri, cid: "bafy-source", authorDid: thread.authorDid };
  assert.equal(await offerNagiDrawingGiftWithoutReply({ ...post, record: { text: "やった！" } }, deps), true);
  assert.deepEqual(enqueued[0].images, []);
  assert.equal(
    await offerNagiDrawingGiftWithoutReply(
      { ...post, record: { text: "やった！", reply: { root: thread.root, parent: thread.parent } } },
      deps,
    ),
    false,
  );
  assert.equal(await offerNagiDrawingGiftWithoutReply({ ...post, record: {} }, deps), false);
  assert.equal(enqueued.length, 1);
});

// ---------------------------------------------------------------------------
// 贈り物を止めた人（#405）
// ---------------------------------------------------------------------------

test("プレゼントを止めている人の投稿は積まない。描けない状態なら設定も見ない", async () => {
  const enqueued: NagiDrawingJob[] = [];
  const asked: string[] = [];
  const input = { ...thread, text: "第一志望に合格した！！" };
  const deps = (enabled: boolean, available = true) => ({
    available: () => available,
    giftEnabled: async (did: string) => (asked.push(did), enabled),
    enqueue: (job: NagiDrawingJob) => (enqueued.push(job), true),
  });
  assert.equal(await enqueueNagiDrawingGift(input, deps(false)), false);
  assert.deepEqual(enqueued, []);
  assert.deepEqual(asked, [thread.authorDid]);
  assert.equal(await enqueueNagiDrawingGift(input, deps(true, false)), false);
  assert.deepEqual(asked, [thread.authorDid]);
  assert.equal(await enqueueNagiDrawingGift(input, deps(true)), true);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].kind, "gift");
});

test("待っている間に止められた贈り物は、判定の LLM も描画も回さない", async () => {
  const { deps, calls, published } = fakeDeps({ giftEnabled: async () => false });
  assert.equal(await processNagiDrawingJob(gift(), deps), "disabled");
  assert.deepEqual(calls, []);
  assert.equal(published.length, 0);
});

test("描いている間に止められたら、描き上がった絵を投稿せず枠を返す", async () => {
  let enabled = true;
  const { deps, calls, published } = fakeDeps({
    giftEnabled: async () => enabled,
    async draw() {
      calls.push("draw");
      enabled = false; // 描いている間に設定で OFF にした
      return image;
    },
  });
  assert.equal(await quiet(() => processNagiDrawingJob(gift(), deps)), "disabled");
  assert.ok(calls.includes("draw"));
  assert.ok(calls.includes(`release:${thread.sourceUri}:2026-09-14`));
  assert.equal(published.length, 0);
});

test("返信確率 0% でもプレゼントが ON なら従来どおり贈る（設定は贈り物だけを止める）", async () => {
  // 返信確率で見送った投稿の入口（offerNagiDrawingGiftWithoutReply）から積まれた贈り物も、ふつうに描く。
  const { deps, published } = fakeDeps();
  assert.equal(await processNagiDrawingJob(gift(), deps), "drawn");
  assert.equal(published.length, 1);
});

test("依頼のお絵描きは、プレゼントを止めていても描く", async () => {
  const { deps, published } = fakeDeps({
    giftEnabled: async () => {
      throw new Error("依頼では見ない");
    },
  });
  assert.equal(await processNagiDrawingJob(request(), deps), "drawn");
  assert.equal(published.length, 1);
});
