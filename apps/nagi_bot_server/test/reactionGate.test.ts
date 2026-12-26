import assert from "node:assert/strict";
import test from "node:test";
import { reactionGate } from "../src/reactionGate.js";

/** 外から resolve / reject できる約束。 */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("リアクションはすぐ走り出し、返信側は終わるまで pass() の先へ進まない", async () => {
  const reaction = deferred();
  let started = false;
  const gate = reactionGate(() => {
    started = true;
    return reaction.promise;
  });
  // 準備と重ねるため、関所を作った時点でリアクションは始まっている。
  assert.equal(started, true);

  const order: string[] = [];
  const replying = gate.pass().then(() => order.push("reply"));
  await tick();
  assert.deepEqual(order, [], "リアクションが終わる前に返信へ進んではいけない");

  order.push("reaction");
  reaction.resolve();
  await replying;
  assert.deepEqual(order, ["reaction", "reply"]);
});

test("リアクションの失敗は返信を止めない", async () => {
  const errors: unknown[] = [];
  const gate = reactionGate(
    () => Promise.reject(new Error("ollama down")),
    (error) => errors.push(error),
  );
  await gate.pass();
  await gate.settled();
  assert.equal(errors.length, 1);
});

test("リアクションしない返信（botたん宛の会話など）は待たない", async () => {
  const gate = reactionGate(undefined);
  await gate.pass();
  await gate.settled();
  assert.equal(gate.waitedMs, 0);
});

test("準備のほうが長ければ、待った時間はほぼ0になる", async () => {
  const gate = reactionGate(() => Promise.resolve());
  await tick();
  await gate.pass();
  assert.ok(gate.waitedMs <= 5);
});

test("準備で落ちたときも settled() でリアクションの終わりを待てる", async () => {
  const reaction = deferred();
  const gate = reactionGate(() => reaction.promise);
  let settled = false;
  const cleanup = gate.settled().then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false);
  reaction.resolve();
  await cleanup;
  assert.equal(settled, true);
  assert.equal(gate.waitedMs, 0, "後始末で待った時間は返信の待ちとして数えない");
});
