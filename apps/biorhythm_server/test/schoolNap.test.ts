import assert from "node:assert/strict";
import test from "node:test";
import type { Status } from "@bsky-affirmative-bot/shared-configs";
import { advanceSchoolNap, emptySchoolNapState, normalizeSchoolNapState } from "../src/schoolNap.js";
import { stepClock } from "../src/scheduledPostGate.js";

/** 前の晩から寝ている状態で始め、step ごとの「学校で二度寝中か」を返す。 */
function run(steps: Array<[at: string, status: Status]>, initial: Status = "Sleep"): boolean[] {
  let state = emptySchoolNapState();
  let statusPrev = initial;
  return steps.map(([at, status]) => {
    const { hour, isWeekend, today } = stepClock(new Date(`${at}:00+09:00`));
    // 毎回 DB を往復しても（再起動しても）同じ結果になること
    state = normalizeSchoolNapState(JSON.parse(JSON.stringify(
      advanceSchoolNap(state, { statusPrev, status, hour, isDayOff: isWeekend, today }),
    )));
    statusPrev = status;
    return state.active;
  });
}

// 2026-12-10（木）、12-11（金）、12-12（土）。
test("平日の日中は、起きた後の Sleep とその寝起きの WakeUp が何回目でも学校", () => {
  assert.deepEqual(
    run([
      ["2026-12-10T04:30", "Sleep"],
      ["2026-12-10T06:30", "WakeUp"],
      ["2026-12-10T07:10", "Sleep"],
      ["2026-12-10T08:00", "Sleep"],
      ["2026-12-10T09:00", "WakeUp"],
      ["2026-12-10T09:30", "Study"],
      ["2026-12-10T13:00", "Sleep"], // 2回目も学校
      ["2026-12-10T14:00", "WakeUp"],
      ["2026-12-10T15:00", "FreeTime"],
      ["2026-12-10T16:30", "Sleep"], // 3回目
      ["2026-12-10T17:10", "WakeUp"],
      ["2026-12-10T17:30", "Sleep"], // 17時以降に始まれば家
      ["2026-12-10T18:30", "WakeUp"],
      ["2026-12-10T22:30", "Sleep"],
      ["2026-12-11T06:30", "WakeUp"],
      ["2026-12-11T07:00", "Sleep"], // 翌日も、起きた後だけ
    ]),
    [false, false, true, true, true, false, true, true, false, true, true, false, false, false, false, true],
  );
});

test("起きてから勉強などを挟んでも学校。WakeUp を経ずに起きたらそこで終わり", () => {
  assert.deepEqual(
    run([
      ["2026-12-10T06:30", "WakeUp"],
      ["2026-12-10T10:00", "Study"],
      ["2026-12-10T13:00", "Sleep"],
      ["2026-12-10T14:00", "FreeTime"],
      ["2026-12-10T14:30", "WakeUp"],
    ]),
    [false, false, true, false, false],
  );
});

test("休日と祝日の二度寝は家", () => {
  for (const day of ["2026-12-12", "2026-09-22"]) {
    assert.deepEqual(run([[`${day}T07:00`, "WakeUp"], [`${day}T07:40`, "Sleep"], [`${day}T09:00`, "WakeUp"]]), [false, false, false]);
  }
});

test("開始は5時以上17時未満。外れた Sleep の後でも、日中の Sleep は学校", () => {
  const nap = (wake: string, sleep: string) =>
    run([[`2026-12-10T${wake}`, "WakeUp"], [`2026-12-10T${sleep}`, "Sleep"]])[1];
  assert.equal(nap("04:10", "04:59"), false);
  assert.equal(nap("04:10", "05:00"), true);
  assert.equal(nap("06:30", "16:59"), true);
  assert.equal(nap("06:30", "17:00"), false);
  assert.equal(nap("06:30", "23:00"), false);
  assert.deepEqual(
    run([
      ["2026-12-10T04:10", "WakeUp"],
      ["2026-12-10T04:40", "Sleep"],
      ["2026-12-10T06:30", "WakeUp"],
      ["2026-12-10T07:00", "Sleep"],
    ]),
    [false, false, false, true],
  );
});

test("その日まだ起きていない Sleep は、昼に始まっても二度寝ではない", () => {
  assert.deepEqual(run([["2026-12-10T05:30", "Sleep"]], "FreeTime"), [false]);
});

test("17時を過ぎても続く二度寝は学校のまま、21時を越えたら家の就寝に戻る", () => {
  assert.deepEqual(
    run([
      ["2026-12-10T06:30", "WakeUp"],
      ["2026-12-10T16:30", "Sleep"],
      ["2026-12-10T18:00", "Sleep"],
      ["2026-12-10T21:00", "Sleep"],
      ["2026-12-11T00:30", "Sleep"],
      ["2026-12-11T06:30", "WakeUp"],
    ]),
    [false, true, true, false, false, false],
  );
});

test("休日は何回寝ても家", () => {
  assert.deepEqual(
    run([
      ["2026-12-12T07:00", "WakeUp"],
      ["2026-12-12T07:40", "Sleep"],
      ["2026-12-12T09:00", "WakeUp"],
      ["2026-12-12T13:00", "Sleep"],
    ]),
    [false, false, false, false],
  );
});

test("旧版が保存した consumed は無視し、その日の次の Sleep から学校になる", () => {
  const saved = normalizeSchoolNapState({ day: "2026-12-10", woke: true, consumed: true, active: false });
  assert.deepEqual(saved, { day: "2026-12-10", woke: true, active: false });
  const { hour, isWeekend, today } = stepClock(new Date("2026-12-10T13:00:00+09:00"));
  assert.equal(
    advanceSchoolNap(saved, { statusPrev: "Study", status: "Sleep", hour, isDayOff: isWeekend, today }).active,
    true,
  );
});

test("壊れた保存値は「まだ起きていない」から数え直す", () => {
  assert.deepEqual(normalizeSchoolNapState(undefined), emptySchoolNapState());
  assert.deepEqual(normalizeSchoolNapState({ day: 3, woke: "yes", active: 1 }), emptySchoolNapState());
});
