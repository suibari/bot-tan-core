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
