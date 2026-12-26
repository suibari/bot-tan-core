import assert from "node:assert/strict";
import test from "node:test";
import { refreshingValue } from "../src/util/refreshingValue.js";

/** load を外から解決・失敗させられるようにして、呼ばれた時刻を記録する。 */
function harness() {
  const calls: number[] = [];
  const pending: { resolve: (value: string) => void; reject: (error: unknown) => void }[] = [];
  const errors: unknown[] = [];
  const value = refreshingValue<string>({
    ttlMs: 1_000,
    retryMs: 100,
    load: (now) => {
      calls.push(now);
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    },
    onBackgroundError: (error) => errors.push(error),
  });
  return { value, calls, pending, errors };
}

test("初回は取り終わるのを待ち、同時の呼び出しは1回の集計を共有する", async () => {
  const { value, calls, pending } = harness();
  const a = value.get(0);
  const b = value.get(5);
  assert.deepEqual(calls, [0]);
  pending[0]!.resolve("v1");
  assert.equal(await a, "v1");
  assert.equal(await b, "v1");
});

test("期限内は持っている結果を返し、数え直さない", async () => {
  const { value, calls, pending } = harness();
  const first = value.get(0);
  pending[0]!.resolve("v1");
  await first;
  assert.equal(await value.get(999), "v1");
  assert.deepEqual(calls, [0]);
});

test("期限を過ぎたら前の結果をすぐ返し、裏で1回だけ数え直す", async () => {
  const { value, calls, pending } = harness();
  const first = value.get(0);
  pending[0]!.resolve("v1");
  await first;
  // 数え直しが終わるまでは、何度呼んでも前の結果で、集計は1回だけ。
  assert.equal(await value.get(1_000), "v1");
  assert.equal(await value.get(1_001), "v1");
  assert.deepEqual(calls, [0, 1_000]);
  pending[1]!.resolve("v2");
  await value.settled();
  assert.equal(await value.get(1_002), "v2");
  // 期限は数え直しを始めた時刻から数える。
  assert.equal(await value.get(1_999), "v2");
  assert.deepEqual(calls, [0, 1_000]);
});

test("裏の数え直しに失敗したら前の結果を使い続け、retryMs のあいだは数え直さない", async () => {
  const { value, calls, pending, errors } = harness();
  const first = value.get(0);
  pending[0]!.resolve("v1");
  await first;
  assert.equal(await value.get(1_000), "v1");
  pending[1]!.reject(new Error("db down"));
  await value.settled();
  assert.equal(errors.length, 1);
  assert.equal(await value.get(1_050), "v1");
  assert.deepEqual(calls, [0, 1_000]);
  // retryMs を過ぎたら、もう一度だけ試す。
  assert.equal(await value.get(1_100), "v1");
  assert.deepEqual(calls, [0, 1_000, 1_100]);
  pending[2]!.resolve("v2");
  await value.settled();
  assert.equal(await value.get(1_101), "v2");
});

test("初回の失敗は呼び出し元へ投げ、持ち越さずに次の呼び出しで取り直す", async () => {
  const { value, calls, pending, errors } = harness();
  const first = value.get(0);
  pending[0]!.reject(new Error("db down"));
  await assert.rejects(first, /db down/);
  // 返せる前の結果が無いので、待たずに次の呼び出しで取り直す（retryMs も待たない）。
  const second = value.get(1);
  assert.deepEqual(calls, [0, 1]);
  pending[1]!.resolve("v1");
  assert.equal(await second, "v1");
  // 初回の失敗は呼び出し元が受けるので、裏の失敗としては数えない。
  assert.equal(errors.length, 0);
});

test("reset の前に始まった集計は、reset の後の結果を上書きしない", async () => {
  const { value, calls, pending } = harness();
  const old = value.get(0);
  value.reset();
  const fresh = value.get(10);
  assert.deepEqual(calls, [0, 10]);
  pending[1]!.resolve("new");
  assert.equal(await fresh, "new");
  pending[0]!.resolve("old");
  assert.equal(await old, "old");
  assert.equal(await value.get(20), "new");
});
