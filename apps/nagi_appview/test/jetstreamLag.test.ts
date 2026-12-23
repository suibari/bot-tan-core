import assert from "node:assert/strict";
import test from "node:test";
import { JetstreamLagWatch } from "../src/ingest/jetstreamLag.js";
import { JetstreamStallPolicy } from "../src/ingest/jetstreamStall.js";

const BOT = "did:plc:bot";
const URI = `at://${BOT}/com.suibari.nagi.post/3abc`;
const commit = (cid: string, did = BOT, operation = "create") => ({
  did,
  time_us: 1,
  commit: { collection: "com.suibari.nagi.post", rkey: "3abc", cid, operation },
});

const watch = (clock: { now: number }, maxStrikes = 2) =>
  new JetstreamLagWatch({
    botDid: BOT,
    stallAfterMs: 5 * 60_000,
    maxStrikes,
    now: () => clock.now,
  });

test("届いた書き込みは遅延として残らず、到着までの時間を記録する", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.expect(URI, "cid1");
  clock.now = 2_000;
  lag.observe(commit("cid1"));
  assert.equal(lag.isLagging(), false);
  assert.equal(lag.snapshot().pendingBotWrites, 0);
  assert.equal(lag.snapshot().lastBotWriteLagMs, 2_000);
});

test("期限を過ぎても届かない書き込みを遅延として返す", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.expect(URI, "cid1");
  clock.now = 4 * 60_000;
  assert.deepEqual(lag.overdue(), []);
  assert.equal(lag.isLagging(), false);
  clock.now = 6 * 60_000;
  assert.equal(lag.overdue().length, 1);
  assert.equal(lag.isLagging(), true);
});

test("別の版（cid違い）が届いても目印は消えない", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.expect(URI, "cid2");
  lag.observe(commit("cid1"));
  assert.equal(lag.snapshot().pendingBotWrites, 1);
});

test("取り込み依頼より先に Jetstream が届いていたら待たない", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.observe(commit("cid1"));
  lag.expect(URI, "cid1");
  assert.equal(lag.snapshot().pendingBotWrites, 0);
});

test("他人のイベントは先着として覚えない", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.observe(commit("cid1", "did:plc:other"));
  lag.expect(URI, "cid1");
  assert.equal(lag.snapshot().pendingBotWrites, 1);
});

test("切り替え後は期限を延ばし、届くまで遅延のまま扱う", () => {
  const clock = { now: 0 };
  const lag = watch(clock, 3);
  lag.expect(URI, "cid1");
  clock.now = 6 * 60_000;
  assert.deepEqual(lag.markStalled(), []);
  // 期限は延びたが、まだ届いていないので解消扱いにしない。
  assert.deepEqual(lag.overdue(), []);
  assert.equal(lag.isLagging(), true);
  lag.observe(commit("cid1"));
  assert.equal(lag.isLagging(), false);
});

test("全候補を試しても届かない目印は諦める", () => {
  const clock = { now: 0 };
  const lag = watch(clock, 2);
  lag.expect(URI, "cid1");
  clock.now = 6 * 60_000;
  assert.deepEqual(lag.markStalled(), []);
  clock.now = 12 * 60_000;
  assert.deepEqual(lag.markStalled(), [URI]);
  assert.equal(lag.isLagging(), false);
});

// ---- #398: 再起動後の未確認・切り替えの空回り ----

const MINUTE = 60_000;
const uriOf = (rkey: string) => `at://${BOT}/com.suibari.nagi.post/${rkey}`;
const commitOf = (rkey: string, cid: string) => ({
  did: BOT,
  time_us: 1,
  commit: { collection: "com.suibari.nagi.post", rkey, cid, operation: "create" },
});
const policyFor = (lag: JetstreamLagWatch, clock: { now: number }, endpointCount = 4) =>
  new JetstreamStallPolicy({ watch: lag, endpointCount, now: () => clock.now });

test("起動直後は未確認で、最初のbotたんの書き込みが届いたら確認済みになる", () => {
  const clock = { now: Date.parse("2026-12-23T00:00:00.000Z") };
  const lag = watch(clock);
  const before = lag.snapshot();
  assert.equal(before.botWriteConfirmed, false);
  assert.equal(before.startedAt, "2026-12-23T00:00:00.000Z");
  // 他人のイベントや、目印に無い botたんの commit（巻き戻しの再生など）では確認済みにしない。
  lag.observe(commit("cid0", "did:plc:other"));
  lag.observe(commitOf("old", "cidOld"));
  assert.equal(lag.snapshot().botWriteConfirmed, false);
  lag.expect(URI, "cid1");
  clock.now += 2_000;
  lag.observe(commit("cid1"));
  assert.equal(lag.snapshot().botWriteConfirmed, true);
  assert.equal(lag.snapshot().startedAt, "2026-12-23T00:00:00.000Z");
});

test("依頼より先に届いていた書き込みでも確認済みになる", () => {
  const clock = { now: 0 };
  const lag = watch(clock);
  lag.observe(commit("cid1"));
  lag.expect(URI, "cid1");
  assert.equal(lag.snapshot().botWriteConfirmed, true);
});

test("切り替えたら、期限前の目印も期限を延ばす", () => {
  const clock = { now: 0 };
  const lag = watch(clock, 4);
  lag.expect(uriOf("a"), "cidA");
  clock.now = 4 * MINUTE;
  lag.expect(uriOf("b"), "cidB");
  clock.now = 6 * MINUTE;
  assert.deepEqual(lag.overdue().map((o) => o.uri), [uriOf("a")]);
  lag.markStalled();
  // b の元の期限は 9分。切り替えた 6分から 5分延びて 11分になる。
  clock.now = 10 * MINUTE;
  assert.deepEqual(lag.overdue(), []);
  clock.now = 11 * MINUTE;
  const overdue = lag.overdue();
  assert.deepEqual(overdue.map((o) => o.uri), [uriOf("a"), uriOf("b")]);
  // 遅延判定の回数を数えるのは、期限切れだった目印だけ。
  assert.deepEqual(overdue.map((o) => o.strikes), [1, 0]);
});

test("届かないまま全候補を一巡したら切り替え間隔を倍々に伸ばし（上限30分）、届いたら戻す", () => {
  const clock = { now: 0 };
  // 目印は諦めずに残す（間隔の伸び方だけを見る）。
  const lag = watch(clock, 100);
  const policy = policyFor(lag, clock, 4);
  lag.expect(uriOf("a"), "cidA");

  const actedAt: number[] = [];
  const intervals: number[] = [];
  for (clock.now = 0; clock.now <= 180 * MINUTE; clock.now += 30_000) {
    const decision = policy.check();
    if (decision.kind === "act") {
      actedAt.push(clock.now / MINUTE);
      intervals.push(decision.nextIntervalMs / MINUTE);
    }
  }
  // 最初の4回（一巡）は5分おき、そのあと 10・20・30・30… 分。
  assert.deepEqual(actedAt.slice(0, 8), [5, 10, 15, 20, 30, 50, 80, 110]);
  assert.deepEqual(intervals.slice(0, 8), [5, 5, 5, 10, 20, 30, 30, 30]);

  // 1件でも届いたら元に戻す。
  lag.expect(uriOf("b"), "cidB");
  lag.observe(commitOf("b", "cidB"));
  assert.equal(policy.intervalMs(), 30 * MINUTE);
  assert.equal(policy.check().kind, "act"); // a はまだ届いていないので、すぐ手を打つ
  assert.equal(policy.intervalMs(), 5 * MINUTE);
});

test("目印が次々に足され続けても、30秒ごとに切り替えない", () => {
  const clock = { now: 0 };
  const lag = watch(clock, 4);
  const policy = policyFor(lag, clock, 4);
  const actedAt: number[] = [];
  let n = 0;
  for (clock.now = 0; clock.now <= 120 * MINUTE; clock.now += 30_000) {
    // 絵文字解説の publisher が30秒ごとに書き込む（どれも届かない）。
    lag.expect(uriOf(`e${n}`), `cid${n}`);
    n += 1;
    if (policy.check().kind === "act") actedAt.push(clock.now);
  }
  assert.ok(actedAt.length > 0);
  for (let i = 1; i < actedAt.length; i++)
    assert.ok(actedAt[i] - actedAt[i - 1] >= 5 * MINUTE, `切り替え間隔が短い: ${actedAt}`);
  // 一巡したあとは間隔が伸びる。2時間で 4 + 数回に収まる（以前は30秒ごとに約230回）。
  assert.ok(actedAt.length <= 8, `切り替えが多すぎる: ${actedAt.length}回`);
});

test("遅延が解けたら ok、切り替え直後の追いつき待ちは waiting を返す", () => {
  const clock = { now: 0 };
  const lag = watch(clock, 4);
  const policy = policyFor(lag, clock, 4);
  lag.expect(URI, "cid1");
  assert.equal(policy.check().kind, "ok");
  clock.now = 6 * MINUTE;
  assert.equal(policy.check().kind, "act");
  clock.now = 7 * MINUTE;
  assert.equal(policy.check().kind, "waiting");
  lag.observe(commit("cid1"));
  assert.equal(policy.check().kind, "ok");
});

// ---- #398 / #402: 遅延の範囲（botたんの分だけか、全部か） ----
//
// 判定は全イベント（commit・#identity・#account）の time_us の最大（カーソル）が進んでいるか。
// Nagi の他の利用者が書いているかには左右されない（#402）。

const otherCommit = (timeUs: number) => ({
  did: "did:plc:other",
  time_us: timeUs,
  kind: "commit",
  commit: { collection: "site.standard.document", rkey: "x", cid: "cidX", operation: "create" },
});
/** ネットワーク全体から届く #identity。Nagi とは無関係な DID。 */
const identity = (timeUs: number) => ({
  did: "did:plc:someone",
  time_us: timeUs,
  kind: "identity",
  identity: { did: "did:plc:someone", seq: 1, time: new Date(timeUs / 1_000).toISOString() },
});
const account = (timeUs: number) => ({
  did: "did:plc:someone",
  time_us: timeUs,
  kind: "account",
  account: { active: true, did: "did:plc:someone", seq: 1, time: new Date(timeUs / 1_000).toISOString() },
});

test("他の利用者の commit が届き続けていて botたんの分だけ届かないなら bot-only", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  lag.expect(URI, "cid1");
  const since = clock.now;
  assert.equal(lag.stallScope(), undefined);
  for (let t = 30_000; t <= 6 * MINUTE; t += 30_000) {
    clock.now = since + t;
    lag.observe(otherCommit((since + t) * 1_000));
  }
  assert.equal(lag.stallScope(), "bot-only");
  assert.equal(lag.snapshot().stallScope, "bot-only");
  // 切り替えて期限を延ばした後も、届くまでは bot-only のまま。
  lag.markStalled();
  assert.equal(lag.stallScope(), "bot-only");
  lag.observe(commit("cid1"));
  assert.equal(lag.stallScope(), undefined);
  assert.equal(lag.snapshot().stallScope, undefined);
});

test("夜間で Nagi の commit が無くても、#identity / #account の時刻が進んでいれば bot-only（#402）", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  // 最後の他の利用者の commit は依頼の直後。その後1時間、Nagi では誰も書かない。
  const since = clock.now;
  lag.expect(URI, "cid1");
  lag.observe(otherCommit((since + 1_000) * 1_000));
  for (let t = 40_000; t <= 60 * MINUTE; t += 40_000) {
    clock.now = since + t;
    lag.observe(t % 80_000 === 0 ? identity(clock.now * 1_000) : account(clock.now * 1_000));
  }
  // #398 の判定なら「他の利用者の commit が300秒以上前」で all に倒れていた。
  assert.equal(lag.stallScope(), "bot-only");
  const snapshot = lag.snapshot();
  assert.equal(snapshot.stallScope, "bot-only");
  assert.equal(snapshot.lastEventAt, new Date(clock.now).toISOString());
  assert.equal(snapshot.streamTimeAt, new Date(clock.now).toISOString());
  assert.equal(snapshot.streamAdvancedAt, new Date(clock.now).toISOString());
  assert.equal(snapshot.lastOtherEventAt, new Date(since).toISOString());
});

test("イベント時刻そのものが止まっていれば all（全停止）", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  const since = clock.now;
  lag.expect(URI, "cid1");
  // 依頼の後もしばらくは配られていたが、そこで全部止まった。
  for (let t = 10_000; t <= 60_000; t += 10_000) {
    clock.now = since + t;
    lag.observe(identity(clock.now * 1_000));
  }
  // 最後に進んだのは依頼の60秒後。そこから300秒を超えた。
  clock.now = since + 7 * MINUTE;
  assert.equal(lag.stallScope(), "all");
  assert.equal(lag.snapshot().stallScope, "all");
  // 何も受け取っていないときも all。
  const silent = watch(clock);
  silent.expect(URI, "cid1");
  clock.now += 6 * MINUTE;
  assert.equal(silent.stallScope(), "all");
});

test("カーソルが進む／止まる境界は stallAfterMs（300秒）", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  const since = clock.now;
  lag.expect(URI, "cid1");
  clock.now = since + 5 * MINUTE;
  lag.observe(identity(clock.now * 1_000));
  const advancedAt = clock.now;
  clock.now = since + 6 * MINUTE;
  assert.equal(lag.stallScope(), "bot-only");
  // 最後に進んでからちょうど300秒まではまだ進んでいるとみなす。
  clock.now = advancedAt + 5 * MINUTE;
  assert.equal(lag.stallScope(), "bot-only");
  clock.now = advancedAt + 5 * MINUTE + 1;
  assert.equal(lag.stallScope(), "all");
  // 進めば戻る。
  lag.observe(account(clock.now * 1_000));
  assert.equal(lag.stallScope(), "bot-only");
});

test("同じ時刻や古い時刻のイベントが届き続けても、カーソルは進んだことにならない", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  const since = clock.now;
  lag.expect(URI, "cid1");
  clock.now = since + 30_000;
  const frozen = clock.now * 1_000;
  lag.observe(identity(frozen));
  // 切り替え後に巻き戻して読み直す区間（frozen 以前）だけが延々と届く。
  for (let t = 60_000; t <= 10 * MINUTE; t += 30_000) {
    clock.now = since + t;
    lag.observe(identity(frozen - t * 1_000));
    lag.observe(account(frozen));
  }
  assert.equal(lag.stallScope(), "all");
  // 受信はしているので lastEventAt は新しいが、streamAdvancedAt は止まったまま。
  const snapshot = lag.snapshot();
  assert.equal(snapshot.lastEventAt, new Date(clock.now).toISOString());
  assert.equal(snapshot.streamAdvancedAt, new Date(since + 30_000).toISOString());
});

test("切り替え直後に巻き戻しで再生した古いイベントでは bot-only にしない", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  const since = clock.now;
  lag.expect(URI, "cid1");
  clock.now = since + 6 * MINUTE;
  // 受信はいまだが、time_us は依頼より前（再生された過去のイベント）。
  lag.observe(otherCommit((since - 30_000) * 1_000));
  lag.observe(identity((since - 10_000) * 1_000));
  assert.equal(lag.stallScope(), "all");
});

test("botたん自身の別の commit も配信が進んでいる証拠に数えるが、他の利用者の受信には数えない", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  const since = clock.now;
  lag.expect(URI, "cid1");
  clock.now = since + 6 * MINUTE;
  lag.observe({ ...commitOf("other", "cidO"), time_us: clock.now * 1_000 });
  assert.equal(lag.stallScope(), "bot-only");
  assert.equal(lag.snapshot().lastOtherEventAt, undefined);
});

test("再起動直後はイベント時刻が進んでいても、遅れている目印が無ければ stallScope を出さない", () => {
  const clock = { now: 1_000 * MINUTE };
  const lag = watch(clock);
  for (let t = 0; t <= 10 * MINUTE; t += 30_000) {
    clock.now = 1_000 * MINUTE + t;
    lag.observe(identity(clock.now * 1_000));
  }
  const snapshot = lag.snapshot();
  // 監視側はこれを unknown（再起動後、到着をまだ確認していません）にする。上流不調とは出さない。
  assert.equal(snapshot.botWriteConfirmed, false);
  assert.equal(snapshot.stallScope, undefined);
  assert.equal(lag.stallScope(), undefined);
  // 期限前の目印があってもまだ出さない。
  lag.expect(URI, "cid1");
  clock.now += 4 * MINUTE;
  lag.observe(identity(clock.now * 1_000));
  assert.equal(lag.stallScope(), undefined);
  // 期限を過ぎたら、未確認のままでも bot-only（監視側は stale を優先する）。
  clock.now += 2 * MINUTE;
  lag.observe(identity(clock.now * 1_000));
  assert.equal(lag.stallScope(), "bot-only");
  assert.equal(lag.snapshot().botWriteConfirmed, false);
});
