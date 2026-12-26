import assert from "node:assert/strict";
import test from "node:test";
import {
  SCHEDULED_SPRITE_WAIT_MS,
  buildScheduledSpriteImage,
  moodSpriteAlt,
  waitForMoodSprite,
  type ScheduledSpriteDeps,
  type SpriteWaitDeps,
} from "../src/scheduledSpriteImage.js";

type Row = { state: string; image: string | null; mood: string };

/** 偽の時計。sleep は時計を進めるだけで、実際には待たない。 */
function fakeClock(rowAt: (elapsed: number) => Row | undefined, start = 1_000_000) {
  let now = start;
  const loads: number[] = [];
  const deps: SpriteWaitDeps = {
    load: async (id) => {
      assert.equal(id, 42);
      loads.push(now - start);
      return rowAt(now - start);
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
  return { deps, loads, elapsed: () => now - start };
}

test("積んだ行が描き上がったら、その絵を返す", async () => {
  const clock = fakeClock((elapsed) =>
    elapsed >= 60_000
      ? { state: "done", image: "bmV3", mood: "起きた" }
      : { state: "queued", image: null, mood: "起きた" },
  );
  const result = await waitForMoodSprite({ id: 42, enqueuedAt: 1_000_000 }, clock.deps);
  assert.deepEqual(result, { image: "bmV3", mood: "起きた" });
  assert.equal(clock.elapsed(), 60_000);
});

test("150秒を過ぎたら絵なし。前の寝姿（別の行の done）は使わない", async (t) => {
  t.mock.method(console, "log", () => {});
  // 自分の行はずっと queued のまま。load は id=42 しか読まないので、前の行の絵には触れようがない
  const clock = fakeClock(() => ({ state: "queued", image: null, mood: "起きた" }));
  const result = await waitForMoodSprite({ id: 42, enqueuedAt: 1_000_000 }, clock.deps);
  assert.equal(result, undefined);
  assert.equal(clock.elapsed(), SCHEDULED_SPRITE_WAIT_MS);
  assert.equal(SCHEDULED_SPRITE_WAIT_MS, 150_000);
  // 上限を超えて眠らない（最後の sleep は残り時間で切る）
  assert.ok(clock.loads.every((at) => at <= SCHEDULED_SPRITE_WAIT_MS));
});

test("上限は積んだ時刻から数える（本文の生成に使った時間ぶん待ちが縮む）", async (t) => {
  t.mock.method(console, "log", () => {});
  const clock = fakeClock(() => ({ state: "queued", image: null, mood: "起きた" }), 1_000_000 + 140_000);
  await waitForMoodSprite({ id: 42, enqueuedAt: 1_000_000 }, clock.deps);
  assert.equal(clock.elapsed(), 10_000);
});

test("失敗・捨てられた・行が無いときは待たずに絵なし", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const row of [
    { state: "failed", image: null, mood: "起きた" },
    { state: "superseded", image: null, mood: "起きた" },
    { state: "done", image: null, mood: "起きた" },
    undefined,
  ]) {
    const clock = fakeClock(() => row);
    assert.equal(await waitForMoodSprite({ id: 42, enqueuedAt: 1_000_000 }, clock.deps), undefined);
    assert.equal(clock.elapsed(), 0);
  }
});

function sceneDeps(overrides: Partial<ScheduledSpriteDeps> = {}) {
  const composed: unknown[] = [];
  const deps: ScheduledSpriteDeps = {
    wait: async () => ({ image: Buffer.from("sprite").toString("base64"), mood: "朝ごはんを食べている" }),
    weather: async () => "rainy",
    compose: (async (input: any) => {
      composed.push(input);
      return { data: Buffer.from("scene"), mimeType: "image/png", width: 1200, height: 675 };
    }) as ScheduledSpriteDeps["compose"],
    now: () => new Date("2026-12-20T00:00:00Z"),
    ...overrides,
  };
  return { deps, composed };
}

test("描き上がった絵を、いまの時刻と天気の背景に載せて ScheduledPostImage にする", async () => {
  const { deps, composed } = sceneDeps();
  const image = await buildScheduledSpriteImage({ id: 42, enqueuedAt: 0 }, deps);
  assert.deepEqual(image, {
    dataBase64: Buffer.from("scene").toString("base64"),
    mimeType: "image/png",
    width: 1200,
    height: 675,
    alt: "いまの全肯定botたんのドット絵。朝ごはんを食べている",
  });
  assert.deepEqual(composed, [
    { sprite: Buffer.from("sprite"), at: new Date("2026-12-20T00:00:00Z"), weather: "rainy" },
  ]);
});

test("積んでいない（MOOD_SPRITE_ENABLED 無効など）・間に合わない・合成失敗は絵なし", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  assert.equal(await buildScheduledSpriteImage(undefined, sceneDeps().deps), undefined);
  assert.equal(
    await buildScheduledSpriteImage({ id: 42, enqueuedAt: 0 }, sceneDeps({ wait: async () => undefined }).deps),
    undefined,
  );
  assert.equal(
    await buildScheduledSpriteImage(
      { id: 42, enqueuedAt: 0 },
      sceneDeps({ compose: async () => { throw new Error("broken png"); } }).deps,
    ),
    undefined,
  );
  // 天気が読めなくても、天気なしで描く
  const { deps, composed } = sceneDeps({ weather: async () => { throw new Error("db down"); } });
  assert.ok(await buildScheduledSpriteImage({ id: 42, enqueuedAt: 0 }, deps));
  assert.equal((composed[0] as { weather: unknown }).weather, null);
});

test("代替テキストは mood を100字で切る", () => {
  assert.equal(moodSpriteAlt(` ${"あ".repeat(150)} `), `いまの全肯定botたんのドット絵。${"あ".repeat(100)}`);
});
