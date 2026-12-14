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

test("枠は左右対称の36か所で、重ならない", () => {
  assert.equal(ADVENT_ORNAMENT_SOCKETS.length, 36);
  const keys = new Set(ADVENT_ORNAMENT_SOCKETS.map((p) => `${p.x}:${p.y}`));
  assert.equal(keys.size, 36);
  for (const p of ADVENT_ORNAMENT_SOCKETS) assert.ok(keys.has(`${1000 - p.x}:${p.y}`));
  for (const a of ADVENT_ORNAMENT_SOCKETS)
    for (const b of ADVENT_ORNAMENT_SOCKETS) {
      if (a === b) continue;
      // アバターの丸（幅の 4.4%）どうしが重ならない。縦は 1.25 倍。
      assert.ok(Math.hypot((a.x - b.x) / 10, ((a.y - b.y) / 10) * 1.25) >= 5.9);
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

test("36人までは枠に入り、それを超えると枠の外へ", () => {
  const positions = assignAdventOrnamentPositions(2026, dids(50), []);
  const sockets = new Set(ADVENT_ORNAMENT_SOCKETS.map((p) => `${p.x}:${p.y}`));
  const inSocket = [...positions.values()].filter((p) => sockets.has(`${p.x}:${p.y}`));
  assert.equal(inSocket.length, 36);
  assert.equal(new Set([...positions.values()].map((p) => `${p.x}:${p.y}`)).size, 50);
});

test("あとから加わる人は、使われている位置を避ける", () => {
  const first = assignAdventOrnamentPositions(2026, dids(20), []);
  const later = assignAdventOrnamentPositions(2026, dids(5, "late"), [...first.values()]);
  const used = new Set([...first.values()].map((p) => `${p.x}:${p.y}`));
  for (const p of later.values()) assert.ok(!used.has(`${p.x}:${p.y}`));
});

test("枠の外の位置は木の中に収まる", () => {
  for (let i = 0; i < 200; i += 1) {
    const p = scatteredOrnamentPosition(`2026:did:plc:x${i}`);
    assert.ok(p.y >= 160 && p.y <= 890, `y=${p.y}`);
    const half = ((p.y / 10 - 9) / 82) * 46;
    assert.ok(Math.abs(p.x / 10 - 50) <= half, `x=${p.x} y=${p.y}`);
  }
});
