import assert from "node:assert/strict";
import test from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import {
  SLEEP_SPRITE_PLAN,
  buildMoodSpritePrompt,
  normalizeMoodSpritePlan,
  pixelizeRgba,
  pixelizeSprite,
  planMoodSprite,
  spriteChromaKey,
  withSpriteWeather,
  type MoodSpritePlan,
} from "../src/ai/moodSprite.js";

const plan = (overrides: Partial<MoodSpritePlan> = {}): MoodSpritePlan => ({
  action: "She strokes Morpho's fur.",
  props: ["a sofa"],
  outfit: "casual",
  companions: ["morpho"],
  expression: "relaxed, happy",
  ...overrides,
});

test("normalizeMoodSpritePlan drops companions from props and unknown values", () => {
  const normalized = normalizeMoodSpritePlan({
    action: "  She sits   on a sofa. ",
    props: ["a sofa", "Morpho", "a dog bed", "a smartphone", "a cup", "a book"],
    outfit: "spacesuit",
    people: [
      { name: "morpho", how: "present" },
      { name: "morpho", how: "present" },
      { name: "suibari", how: "present" },
      null,
    ],
    expression: "sleepy",
  });
  assert.deepEqual(normalized, {
    action: "She sits on a sofa.",
    props: ["a sofa", "a smartphone", "a cup"],
    outfit: "casual",
    companions: ["morpho"],
    expression: "sleepy",
  });
  assert.equal(normalizeMoodSpritePlan({ action: "" }), null);
  assert.equal(normalizeMoodSpritePlan("nope"), null);
});

test("normalizeMoodSpritePlan draws only the friends who are there right now", () => {
  const companions = (people: unknown) =>
    normalizeMoodSpritePlan({ action: "She is assembling a plastic model.", people })?.companions;
  // 「ラテちゃんと過ごした放課後の余韻を胸に、自室でプラモデルを組み立てている」
  for (const how of ["imagined", "message", "memory", "plan", "dream", undefined]) {
    assert.deepEqual(companions([{ name: "latte-chan", how }]), []);
  }
  // 「教室でことみちゃんと語り合いながら、放課後にラテちゃんと会えるのを想像している」
  assert.deepEqual(
    companions([
      { name: "kotomi-chan", how: "present" },
      { name: "latte-chan", how: "imagined" },
    ]),
    ["kotomi-chan"],
  );
  assert.deepEqual(companions(undefined), []);
});

test("planMoodSprite does not ask gemma while sleeping", async () => {
  // Ollama が未設定でも Sleep は固定の描写を返す（呼べば例外になる）
  assert.equal(await planMoodSprite("Sleep", "夢の中で戦場を駆け抜けています"), SLEEP_SPRITE_PLAN);
  assert.deepEqual(await planMoodSprite("Sleep", "夢の中です", "snowy"), { ...SLEEP_SPRITE_PLAN, weather: "snowy" });
});

test("normalizeMoodSpritePlan keeps outdoors only when she is outside", () => {
  const base = { action: "She walks to the station.", people: [] };
  assert.equal(normalizeMoodSpritePlan({ ...base, place: "outdoors" })?.outdoors, true);
  assert.equal("outdoors" in normalizeMoodSpritePlan({ ...base, place: "indoors" })!, false);
  assert.equal("outdoors" in normalizeMoodSpritePlan(base)!, false);
});

test("buildMoodSpritePrompt draws the weather around her, or through a window indoors", () => {
  // 天気が無い・晴のときは従来どおり
  const plain = buildMoodSpritePrompt(plan());
  assert.equal(buildMoodSpritePrompt(withSpriteWeather(plan(), null)), plain);
  assert.equal(buildMoodSpritePrompt(withSpriteWeather(plan(), "sunny")), plain);

  const rainOut = buildMoodSpritePrompt(withSpriteWeather(plan({ outdoors: true }), "rainy"));
  assert.match(rainOut, /umbrella/);
  assert.doesNotMatch(rainOut, /window/);
  const snowOut = buildMoodSpritePrompt(withSpriteWeather(plan({ outdoors: true }), "snowy"));
  assert.match(snowOut, /snowflakes fall around her/);

  const rainIn = buildMoodSpritePrompt(withSpriteWeather(plan(), "rainy"));
  assert.match(rainIn, /window with raindrops/);
  assert.doesNotMatch(rainIn, /umbrella/);
  const snowAsleep = buildMoodSpritePrompt(withSpriteWeather(SLEEP_SPRITE_PLAN, "snowy"));
  assert.match(snowAsleep, /window with snowflakes/);
  // 天気の文はキー色の指定より前に置く
  assert.ok(rainIn.indexOf("window") < rainIn.indexOf("chroma key"));
});

test("buildMoodSpritePrompt closes her eyes only while sleeping", () => {
  const awake = buildMoodSpritePrompt(plan());
  assert.match(awake, /^suibari style\. Bot-tan/);
  assert.match(awake, /sleepy half-closed blue eyes/);
  assert.match(awake, /open mint-green cardigan/);
  assert.match(awake, /Next to her: Morpho, her big fluffy white Samoyed dog\./);
  assert.match(awake, /magenta \(#FF00FF\)/);

  const asleep = buildMoodSpritePrompt(SLEEP_SPRITE_PLAN);
  assert.doesNotMatch(asleep, /half-closed/);
  assert.match(asleep, /eyes fully closed in sleep/);
  assert.match(asleep, /pajamas/);
});

test("Latte-chan's pink hair switches the chroma key to green", () => {
  const withLatte = plan({ companions: ["latte-chan"] });
  assert.equal(spriteChromaKey(plan()), "magenta");
  assert.equal(spriteChromaKey(withLatte), "green");
  assert.match(buildMoodSpritePrompt(withLatte), /green \(#00FF00\)/);
  assert.match(buildMoodSpritePrompt(withLatte), /pink hair, white cat ears/);
});

/** 透明の中に、上半分が赤・下半分が青の長方形を置いた画像。 */
function sampleRgba(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 100; y < 500; y++) {
    for (let x = 200; x < 400; x++) {
      const i = (y * width + x) * 4;
      if (y < 300) data.set([220, 30, 30, 255], i);
      else data.set([30, 30, 220, 255], i);
    }
  }
  return { data, width, height };
}

test("pixelizeRgba trims, scales to the long side and stands the subject on the bottom", () => {
  const sprite = pixelizeRgba(sampleRgba(600, 600), 96)!; // 大きさは引数で渡す
  assert.equal(sprite.width, 96);
  assert.equal(sprite.height, 96);
  const at = (x: number, y: number) => Array.from(sprite.data.subarray((y * 96 + x) * 4, (y * 96 + x) * 4 + 4));
  // 400x200 の縦長は 96x48 になり、左右中央（24〜71）・下揃えに置かれる
  assert.deepEqual(at(48, 10), [220, 30, 30, 255]);
  assert.deepEqual(at(48, 90), [30, 30, 220, 255]);
  assert.equal(at(10, 50)[3], 0);
  assert.equal(at(80, 50)[3], 0);
  // alpha は二値
  assert.ok([...sprite.data].every((v, i) => i % 4 !== 3 || v === 0 || v === 255));
});

test("pixelizeRgba returns null for a fully transparent image", () => {
  assert.equal(pixelizeRgba({ data: new Uint8ClampedArray(8 * 8 * 4), width: 8, height: 8 }), null);
});

test("pixelizeSprite round-trips a PNG and rejects broken bytes", async () => {
  const canvas = createCanvas(300, 300);
  const context = canvas.getContext("2d");
  context.fillStyle = "#3399ff";
  context.fillRect(100, 50, 100, 200);
  const png = await pixelizeSprite(canvas.toBuffer("image/png"));
  assert.ok(png);
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  await assert.rejects(pixelizeSprite(Buffer.from([1, 2, 3])), /signature/);
});
