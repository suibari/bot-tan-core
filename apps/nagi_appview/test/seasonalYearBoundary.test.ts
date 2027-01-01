import assert from "node:assert/strict";
import { test } from "node:test";

process.env.NAGI_BOT_DID ??= "did:plc:testbot";
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const { parseAdventReadInput, parseAdventYear } = await import("../src/queries/advent.js");
const { parseOmikujiYear } = await import("../src/queries/omikuji.js");
const { parseSeasonalSeen } = await import("../src/queries/seasonalRead.js");
const { parseWrappedYear } = await import("../src/queries/wrapped.js");

/**
 * 年越しの前後で、クライアントが送る年を API が受けるか（#462）。
 *
 * 年は nagi_client の仕様（SEASON-01・06・08）から書き写した値で、サーバーの関数から求めない。
 * サーバーの関数で作ると、参照年がずれても両辺が同じだけずれて気づけない。
 */
const table: Array<{ at: string; advent: number; wrapped: number; hatsunagi?: number }> = [
  { at: "2026-12-31T23:59:59", advent: 2026, wrapped: 2026 },
  { at: "2027-01-01T00:00:00", advent: 2026, wrapped: 2026, hatsunagi: 2027 },
  { at: "2027-01-07T23:59:59", advent: 2026, wrapped: 2026, hatsunagi: 2027 },
  { at: "2027-01-31T23:59:59", advent: 2026, wrapped: 2026, hatsunagi: 2027 },
  { at: "2027-02-01T00:00:00", advent: 2027, wrapped: 2027, hatsunagi: 2027 },
];

for (const { at, advent, wrapped, hatsunagi } of table) {
  const now = new Date(`${at}+09:00`);

  test(`${at} JST: クライアントの参照年で読めて、既読も保存できる`, () => {
    assert.equal(parseAdventYear(String(advent), now), advent);
    assert.equal(parseAdventYear(undefined, now), advent);
    assert.deepEqual(parseAdventReadInput({ year: advent, lastSeenDay: 0 }, now), { year: advent, lastSeenDay: 0 });
    assert.equal(parseWrappedYear(String(wrapped), now), wrapped);
    assert.equal(parseWrappedYear(undefined, now), wrapped);
    assert.deepEqual(parseSeasonalSeen([{ event: "wrapped", year: wrapped }], now), [{ event: "wrapped", year: wrapped }]);
    if (hatsunagi === undefined) return;
    assert.equal(parseOmikujiYear(String(hatsunagi), now), hatsunagi);
    assert.deepEqual(parseSeasonalSeen([{ event: "hatsunagi", year: hatsunagi }], now), [{ event: "hatsunagi", year: hatsunagi }]);
  });

  test(`${at} JST: 先の年は受けない`, () => {
    assert.throws(() => parseAdventYear(String(advent + 1), now));
    assert.throws(() => parseAdventReadInput({ year: advent + 1, lastSeenDay: 0 }, now));
    assert.throws(() => parseWrappedYear(String(wrapped + 1), now));
    assert.throws(() => parseSeasonalSeen([{ event: "wrapped", year: wrapped + 1 }], now));
  });
}

test("1月のうちは前年の25日まで既読・開封済みにでき、2月からは受けない", () => {
  const input = { year: 2026, lastSeenDay: 25, openedDay: 25 };
  for (const at of ["2027-01-01T00:00:00", "2027-01-07T23:59:59", "2027-01-31T23:59:59"])
    assert.deepEqual(parseAdventReadInput(input, new Date(`${at}+09:00`)), input, at);
  assert.throws(() => parseAdventReadInput(input, new Date("2027-02-01T00:00:00+09:00")));
});
