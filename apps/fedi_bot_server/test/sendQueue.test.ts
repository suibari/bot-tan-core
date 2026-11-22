import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyRateLimitError } from "../src/misskey/api.js";
import { SendQueue } from "../src/sendQueue.js";

function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("1分あたりの上限を超えたら次の枠まで待つ", async () => {
  const clock = fakeClock();
  const queue = new SendQueue({ maxPerMinute: 2, maxWaitMs: 10 * 60_000, ...clock });
  const sentAt: number[] = [];
  for (let i = 0; i < 3; i++) {
    queue.enqueue({ label: `j${i}`, droppable: false, run: async () => sentAt.push(clock.now()) });
  }
  await queue.whenIdle();
  assert.deepEqual(sentAt, [0, 0, 60_000]);
});

test("429 を受けたら Retry-After だけ止まり、古くなった定型文は捨てる", async () => {
  const clock = fakeClock();
  const queue = new SendQueue({ maxPerMinute: 100, maxWaitMs: 2 * 60_000, ...clock });
  const ran: string[] = [];
  let first = true;
  queue.enqueue({
    label: "follow",
    droppable: false,
    run: async () => {
      if (first) {
        first = false;
        throw new MisskeyRateLimitError("following/create", 5 * 60_000);
      }
      ran.push(`follow@${clock.now()}`);
    },
  });
  queue.enqueue({ label: "reply", droppable: true, run: async () => ran.push("reply") });
  await queue.whenIdle();
  // フォローは並べ直して送る。定型文は5分待たされたので捨てる
  assert.deepEqual(ran, ["follow@300000"]);
});

test("失敗したジョブがあっても後続は送る", async () => {
  const clock = fakeClock();
  const queue = new SendQueue({ maxPerMinute: 10, maxWaitMs: 60_000, ...clock });
  const ran: string[] = [];
  queue.enqueue({ label: "bad", droppable: true, run: async () => { throw new Error("boom"); } });
  queue.enqueue({ label: "good", droppable: true, run: async () => ran.push("good") });
  await queue.whenIdle();
  assert.deepEqual(ran, ["good"]);
});

test("enqueueAndWait は結果を返し、429 のあとは送り直して決着する", async () => {
  const clock = fakeClock();
  const queue = new SendQueue({ maxPerMinute: 10, maxWaitMs: 1_000, ...clock });
  let calls = 0;
  const result = await queue.enqueueAndWait("scheduled", async () => {
    calls += 1;
    if (calls === 1) throw new MisskeyRateLimitError("notes/create", 30_000);
    return "note-1";
  });
  assert.equal(result, "note-1");
  assert.equal(calls, 2);
  await assert.rejects(
    queue.enqueueAndWait("broken", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
});
