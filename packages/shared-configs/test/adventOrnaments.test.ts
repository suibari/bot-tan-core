import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADVENT_ORNAMENT_SOCKETS,
  adventOrnamentsPeriod,
  adventOrnamentsSyncFrom,
  assignAdventOrnamentPositions,
  scatteredOrnamentPosition,
} from "../src/adventOrnaments.js";

const dids = (count: number, prefix = "user") =>
  Array.from({ length: count }, (_, i) => `did:plc:${prefix}${i}`);

const rows = [6, 5, 4, 4, 3, 2];
const rowY = [83, 70.5, 58.5, 47, 36, 25.5];
const days = rows.flatMap((count, row) => {
  const half = ((rowY[row] - 9) / 82) * 46 * 0.8;
  return Array.from({ length: count }, (_, i) => ({ x: 50 - half + (2 * half * i) / (count - 1), y: rowY[row] }));
});
/** 日ごとの飾り（半径 2.5）と右下の番号札（中心 +2.2, +1.9、半径 2）から margin 以上離れているか。 */
const clearOfDays = (x: number, y: number, margin: number) =>
  days.every(
    (d) =>
      Math.hypot(x - d.x, (y - d.y) * 1.25) >= 2.5 + margin &&
      Math.hypot(x - (d.x + 2.2), (y - (d.y + 1.9)) * 1.25) >= 2 + margin,
  );

test("枠は37か所で、アバターの丸が重ならず、日ごとの飾りと星を避ける", () => {
  assert.equal(ADVENT_ORNAMENT_SOCKETS.length, 37);
  assert.equal(new Set(ADVENT_ORNAMENT_SOCKETS.map((p) => `${p.x}:${p.y}`)).size, 37);
  for (const a of ADVENT_ORNAMENT_SOCKETS) {
    // アバターの丸（幅の 5%）の半径ぶん以上離す。星（下端 18%）より下。
    assert.ok(clearOfDays(a.x / 10, a.y / 10, 2.5), `${a.x},${a.y}`);
    assert.ok(a.y >= 220, `${a.x},${a.y}`);
    for (const b of ADVENT_ORNAMENT_SOCKETS) {
      if (a === b) continue;
      assert.ok(Math.hypot((a.x - b.x) / 10, ((a.y - b.y) / 10) * 1.25) >= 10);
    }
  }
});

test("期間と取り込み開始の時刻（JST）", () => {
  const { from, until } = adventOrnamentsPeriod(2026);
  assert.equal(from.toISOString(), "2026-11-30T15:00:00.000Z");
  assert.equal(until.toISOString(), "2026-12-25T15:00:00.000Z");
  assert.equal(adventOrnamentsSyncFrom(2026).toISOString(), "2026-12-24T14:00:00.000Z");
});

test("同じ人と順番なら同じ位置になり、入れる順によらない", () => {
  const a = assignAdventOrnamentPositions(2026, dids(10), []);
  const b = assignAdventOrnamentPositions(2026, [...dids(10)].reverse(), []);
  assert.deepEqual([...a.entries()].sort(), [...b.entries()].sort());
});

test("枠の数までは枠に入り、それを超えると枠の外へ", () => {
  const positions = assignAdventOrnamentPositions(2026, dids(60), []);
  const sockets = new Set(ADVENT_ORNAMENT_SOCKETS.map((p) => `${p.x}:${p.y}`));
  const inSocket = [...positions.values()].filter((p) => sockets.has(`${p.x}:${p.y}`));
  assert.equal(inSocket.length, ADVENT_ORNAMENT_SOCKETS.length);
  assert.equal(new Set([...positions.values()].map((p) => `${p.x}:${p.y}`)).size, 60);
});

test("あとから加わる人は、使われている位置を避ける", () => {
  const first = assignAdventOrnamentPositions(2026, dids(20), []);
  const later = assignAdventOrnamentPositions(2026, dids(5, "late"), [...first.values()]);
  const used = new Set([...first.values()].map((p) => `${p.x}:${p.y}`));
  for (const p of later.values()) assert.ok(!used.has(`${p.x}:${p.y}`));
});

test("枠の外の位置は星より下の木の中に収まり、日ごとの飾りと番号札に隠れない", () => {
  let clear = 0;
  for (let i = 0; i < 200; i += 1) {
    const p = scatteredOrnamentPosition(`2026:did:plc:x${i}`);
    assert.ok(p.y >= 220 && p.y <= 895, `y=${p.y}`);
    const half = ((p.y / 10 - 9) / 82) * 46;
    assert.ok(Math.abs(p.x / 10 - 50) <= half, `x=${p.x} y=${p.y}`);
    const [x, y] = [p.x / 10, p.y / 10];
    if (clearOfDays(x, y, 1.8)) clear += 1;
  }
  assert.equal(clear, 200);
});
