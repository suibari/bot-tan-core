import assert from "node:assert/strict";
import test from "node:test";
import { CARD_DEFS, zenkatsuAvailability } from "@bsky-affirmative-bot/shared-configs";
import { zenkatsuPlayInventory } from "../src/queries/zenkatsuPlayInventory.js";

test("開発プレイは未所持もクールダウン中も全札を出せ、元の所持は変更しない", () => {
  const card = CARD_DEFS[0];
  const holdings = [{ volume: card.volume, id: card.id, rarity: card.rarity, stock: 1 }];
  const plays = [{ volume: card.volume, id: card.id, themeDate: "2026-09-19" }];
  const inventory = zenkatsuPlayInventory(holdings, plays, { dev: true });
  assert.equal(inventory.holdings.length, CARD_DEFS.length);
  assert.equal(new Set(inventory.holdings.map(c => `${c.volume}:${c.id}`)).size, CARD_DEFS.length);
  assert.ok(zenkatsuAvailability(inventory.holdings, inventory.plays, "2026-09-19").every(c => c.available > 0));
  assert.equal(holdings.length, 1);
  assert.equal(plays.length, 1);
});

test("本番は未所持を足さず、クールダウンを維持する", () => {
  const card = CARD_DEFS[0];
  const holdings = [{ volume: card.volume, id: card.id, rarity: card.rarity, stock: 1 }];
  const plays = [{ volume: card.volume, id: card.id, themeDate: "2026-09-19" }];
  const inventory = zenkatsuPlayInventory(holdings, plays, { dev: false });
  assert.equal(inventory.holdings, holdings);
  assert.equal(inventory.plays, plays);
  assert.equal(zenkatsuAvailability(inventory.holdings, inventory.plays, "2026-09-19")[0].available, 0);
  assert.deepEqual(zenkatsuPlayInventory([], [], { dev: false }).holdings, []);
});

test("おためし手札の期間は、持っていない N・R を1枚ずつ借り、元の所持は変えない", () => {
  const n = CARD_DEFS.find((c) => c.volume === 1 && c.rarity === "N")!;
  const sr = CARD_DEFS.find((c) => c.volume === 1 && c.rarity === "SR")!;
  const holdings = [
    { volume: n.volume, id: n.id, rarity: n.rarity, stock: 2 },
    { volume: sr.volume, id: sr.id, rarity: sr.rarity, stock: 1 },
  ];
  const plays = [{ volume: n.volume, id: n.id, themeDate: "2026-09-18" }];
  const inventory = zenkatsuPlayInventory(holdings, plays, { dev: false, trial: true });
  assert.equal(inventory.plays, plays);
  assert.equal(inventory.holdings.length, 2 + 20);
  const trial = inventory.holdings.filter((c) => c.trial);
  assert.equal(trial.length, 20);
  assert.ok(trial.every((c) => c.stock === 1 && (c.rarity === "N" || c.rarity === "R")));
  assert.ok(!trial.some((c) => c.id === n.id));
  // 自分の N は在庫2枚のまま。昨日出した1枚だけお休み。
  const mine = zenkatsuAvailability(inventory.holdings, plays, "2026-09-19")[0];
  assert.equal(mine.available, 1);
  assert.equal(holdings.length, 2);
});

test("期間外はおためしを足さない", () => {
  assert.deepEqual(zenkatsuPlayInventory([], [], { dev: false, trial: false }).holdings, []);
});
