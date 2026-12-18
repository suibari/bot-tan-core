import assert from "node:assert/strict";
import test from "node:test";
import {
  ZENKATSU_TRIAL_CARDS,
  ZENKATSU_TRIAL_DAYS,
  isZenkatsuTrialActive,
  withZenkatsuTrialCards,
  ZENKATSU_MAX_CARDS,
  ZENKATSU_MAX_REST_DAYS,
  ZENKATSU_REST_DAYS,
  isValidZenkatsuSelection,
  zenkatsuAvailability,
  zenkatsuRestWindowStart,
  type ZenkatsuHolding,
} from "../src/zenkatsu.js";

const N: ZenkatsuHolding = { volume: 1, id: 1, rarity: "N", stock: 1 };
const AAR: ZenkatsuHolding = { volume: 1, id: 30, rarity: "AAR", stock: 1 };

test("クールダウン日数はレアが上がるほど長い（排出率と逆相関）", () => {
  assert.ok(
    ZENKATSU_REST_DAYS.N < ZENKATSU_REST_DAYS.R &&
      ZENKATSU_REST_DAYS.R < ZENKATSU_REST_DAYS.SR &&
      ZENKATSU_REST_DAYS.SR < ZENKATSU_REST_DAYS.UR &&
      ZENKATSU_REST_DAYS.UR < ZENKATSU_REST_DAYS.AAR,
  );
  assert.equal(ZENKATSU_MAX_REST_DAYS, ZENKATSU_REST_DAYS.AAR);
});

test("出していない札は在庫ぶん出せる", () => {
  const r = zenkatsuAvailability([{ ...N, stock: 3 }], [], "2026-09-19");
  assert.deepEqual(r, [{ volume: 1, id: 1, available: 3 }]);
});

test("出した札は rest 日ぶんクールダウンし、rest+1 日目に戻る", () => {
  const play = [{ volume: 1, id: 1, themeDate: "2026-09-19" }];
  // N は2日クールダウン。出した当日と翌日・翌々日は出せない。
  for (const [day, expected] of [
    ["2026-09-19", 0],
    ["2026-09-20", 0],
    ["2026-09-21", 0],
    ["2026-09-22", 1],
  ] as const) {
    const [r] = zenkatsuAvailability([N], play, day);
    assert.equal(r.available, expected, day);
  }
});

test("クールダウン中は残り日数が付く", () => {
  const play = [{ volume: 1, id: 1, themeDate: "2026-09-19" }];
  assert.equal(zenkatsuAvailability([N], play, "2026-09-19")[0].restingDays, 3);
  assert.equal(zenkatsuAvailability([N], play, "2026-09-21")[0].restingDays, 1);
  assert.equal(zenkatsuAvailability([N], play, "2026-09-22")[0].restingDays, undefined);
});

test("被りは在庫になる（duplicate_count が生きる）", () => {
  // 3枚持っていれば3日連続で出せる。N は2日クールダウンなので4日目には1枚目が戻る。
  const holding = [{ ...N, stock: 3 }];
  const plays = [
    { volume: 1, id: 1, themeDate: "2026-09-19" },
    { volume: 1, id: 1, themeDate: "2026-09-20" },
    { volume: 1, id: 1, themeDate: "2026-09-21" },
  ];
  assert.equal(zenkatsuAvailability(holding, plays.slice(0, 1), "2026-09-20")[0].available, 2);
  assert.equal(zenkatsuAvailability(holding, plays.slice(0, 2), "2026-09-21")[0].available, 1);
  assert.equal(zenkatsuAvailability(holding, plays, "2026-09-22")[0].available, 1);
});

test("AAR は7日クールダウン（週1しか出せない重み）", () => {
  const play = [{ volume: 1, id: 30, themeDate: "2026-09-19" }];
  assert.equal(zenkatsuAvailability([AAR], play, "2026-09-25")[0].available, 0);
  assert.equal(zenkatsuAvailability([AAR], play, "2026-09-26")[0].available, 0);
  assert.equal(zenkatsuAvailability([AAR], play, "2026-09-27")[0].available, 1);
});

test("他の札の提出はクールダウンに影響しない", () => {
  const plays = [{ volume: 1, id: 2, themeDate: "2026-09-19" }];
  assert.equal(zenkatsuAvailability([N], plays, "2026-09-19")[0].available, 1);
});

test("未来日付の提出は在庫を減らさない（遡り書き込みの防御）", () => {
  const plays = [{ volume: 1, id: 1, themeDate: "2099-01-01" }];
  assert.equal(zenkatsuAvailability([N], plays, "2026-09-19")[0].available, 1);
});

test("遡る範囲はいちばん長いクールダウンを覆う", () => {
  assert.equal(zenkatsuRestWindowStart("2026-09-19"), "2026-09-12");
  // 月またぎ・年またぎでも壊れない。
  assert.equal(zenkatsuRestWindowStart("2026-01-03"), "2025-12-27");
});

test("選択の形: 1〜3枚、重複なし", () => {
  assert.ok(isValidZenkatsuSelection([{ volume: 1, id: 1 }]));
  assert.ok(
    isValidZenkatsuSelection([
      { volume: 1, id: 1 },
      { volume: 1, id: 2 },
      { volume: 0, id: 202601 },
    ]),
  );
  assert.equal(isValidZenkatsuSelection([]), false);
  assert.equal(
    isValidZenkatsuSelection(
      Array.from({ length: ZENKATSU_MAX_CARDS + 1 }, (_, i) => ({
        volume: 1,
        id: i + 1,
      })),
    ),
    false,
  );
  // 同じ日に同じ札は1枚まで。
  assert.equal(
    isValidZenkatsuSelection([
      { volume: 1, id: 1 },
      { volume: 1, id: 1 },
    ]),
    false,
  );
  assert.equal(isValidZenkatsuSelection([{ volume: 1, id: 0 }]), false);
  assert.equal(isValidZenkatsuSelection([{ volume: -1, id: 1 }]), false);
});

test("おためし手札は vol.1 の N と R の全21種、各1枚", () => {
  assert.equal(ZENKATSU_TRIAL_CARDS.length, 21);
  assert.ok(
    ZENKATSU_TRIAL_CARDS.every(
      (c) => c.volume === 1 && (c.rarity === "N" || c.rarity === "R") && c.stock === 1 && c.trial,
    ),
  );
});

test("おためし手札は最初にカードを引いた日から9日間", () => {
  assert.equal(ZENKATSU_TRIAL_DAYS, 9);
  assert.equal(isZenkatsuTrialActive(undefined, "2026-12-17"), false);
  assert.equal(isZenkatsuTrialActive("2026-12-17", "2026-12-17"), true);
  assert.equal(isZenkatsuTrialActive("2026-12-17", "2026-12-25"), true); // 9日目
  assert.equal(isZenkatsuTrialActive("2026-12-17", "2026-12-26"), false); // 10日目
  // 時計のずれで未来の日付が入っても、期間にしない。
  assert.equal(isZenkatsuTrialActive("2026-12-18", "2026-12-17"), false);
});

test("持っている種類にはおためしを足さず、自分の在庫を使う", () => {
  const owned: ZenkatsuHolding = { volume: 1, id: 1, rarity: "N", stock: 2 };
  const hand = withZenkatsuTrialCards([owned, AAR]);
  assert.equal(hand.length, 2 + 20);
  const first = hand.filter((c) => c.volume === 1 && c.id === 1);
  assert.deepEqual(first, [owned]);
  assert.ok(hand.filter((c) => c.trial).every((c) => c.rarity === "N" || c.rarity === "R"));
});

test("おためしの印は空き状況に引き継がれ、クールダウンは自分の札と同じに数える", () => {
  const [trial] = withZenkatsuTrialCards([]);
  const today = "2026-09-19";
  const [fresh] = zenkatsuAvailability([trial], [], today);
  assert.deepEqual(fresh, { volume: trial.volume, id: trial.id, available: 1, trial: true });
  const [resting] = zenkatsuAvailability(
    [trial],
    [{ volume: trial.volume, id: trial.id, themeDate: "2026-09-18" }],
    today,
  );
  assert.equal(resting.available, 0);
  assert.equal(resting.trial, true);
  assert.ok((resting.restingDays ?? 0) > 0);
  const [mine] = zenkatsuAvailability([N], [], today);
  assert.equal("trial" in mine, false);
});
