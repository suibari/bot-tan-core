import assert from "node:assert/strict";
import test from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import {
  SCENE_HEIGHT,
  SCENE_WIDTH,
  composeMoodSpriteScene,
  jstHour,
  moonPosition,
  overcastColor,
  skyBandColors,
  skyColors,
  starOpacity,
  sunPosition,
  weatherEffect,
} from "../src/ai/moodSpriteScene.js";

/** JST の時刻（時・分）の Date。 */
const jst = (hour: number, minute = 0) =>
  new Date(Date.UTC(2026, 11, 20, hour - 9, minute));

test("空の色は nagi_client sky.ts のキーフレームに一致する", () => {
  // キーフレームの時刻ちょうどでは、その節目の3色そのもの
  assert.deepEqual(skyColors(2), [[5, 7, 10], [12, 21, 36], [7, 26, 29]]);
  assert.deepEqual(skyColors(5), [[42, 43, 77], [142, 111, 158], [255, 202, 140]]);
  assert.deepEqual(skyColors(7.5), [[255, 211, 182], [214, 228, 255], [168, 230, 207]]);
  assert.deepEqual(skyColors(12), [[58, 155, 213], [116, 192, 232], [155, 246, 255]]);
  assert.deepEqual(skyColors(15.5), [[93, 162, 213], [161, 195, 209], [249, 241, 240]]);
  assert.deepEqual(skyColors(18), [[74, 53, 79], [255, 126, 103], [255, 191, 105]]);
  assert.deepEqual(skyColors(19.5), [[27, 25, 71], [92, 42, 117], [179, 92, 117]]);
  assert.deepEqual(skyColors(22), [[11, 14, 20], [19, 34, 55], [13, 39, 41]]);
});

test("節目の間は線形に補間し、22時→2時は日付をまたいで補間する", () => {
  // 12時と15.5時の中間（13.75時）の上の色
  assert.deepEqual(skyColors(13.75)[0], [76, 159, 213]);
  // 22時と2時の中間（0時）の上の色: (11+5)/2, (14+7)/2→round(10.5)=11, (20+10)/2
  assert.deepEqual(skyColors(0)[0], [8, 11, 15]);
});

test("雨・雪の曇り空は overcastColor（灰色へ0.7寄せて0.65倍）", () => {
  assert.deepEqual(overcastColor([58, 155, 213]), [71, 90, 102]);
  assert.deepEqual(skyColors(12, true), skyColors(12).map(overcastColor));
});

test("空は8本の帯。上の帯は上の色寄り、下の帯は下の色寄り", () => {
  const bands = skyBandColors(12);
  assert.equal(bands.length, 8);
  // 1本目は t=1/16 → 上と中の間を 1/8 だけ進んだ色
  assert.deepEqual(bands[0], [65, 160, 215]);
  assert.deepEqual(bands[7], [150, 239, 252]);
});

test("星・太陽・月が出る時刻", () => {
  assert.equal(starOpacity(23), 1);
  assert.equal(starOpacity(12), 0);
  assert.equal(starOpacity(19), 0.5);
  assert.equal(sunPosition(21), null);
  assert.deepEqual(sunPosition(12), { x: 0.5, y: 0 });
  assert.equal(moonPosition(12), null);
  assert.deepEqual(moonPosition(0), { x: 0.5, y: 0 });
});

test("天気の区分から降らせるもの（曇りは晴に寄せた区分なので降らせない）", () => {
  assert.equal(weatherEffect("rainy"), "rain");
  assert.equal(weatherEffect("snowy"), "snow");
  assert.equal(weatherEffect("sunny"), undefined);
  assert.equal(weatherEffect(null), undefined);
});

test("jstHour は UTC の Date を日本時間の小数の時にする", () => {
  assert.equal(jstHour(jst(7, 30)), 7.5);
  assert.equal(jstHour(jst(0)), 0);
});

/** 128x128 の透過 PNG。下端中央に 2x2 の赤い点だけを置く。 */
function spritePng(): Buffer {
  const canvas = createCanvas(128, 128);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgb(255, 0, 0)";
  ctx.fillRect(63, 126, 2, 2);
  return canvas.toBuffer("image/png");
}

async function pixelsOf(png: Buffer) {
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const data = ctx.getImageData(0, 0, image.width, image.height).data;
  return (x: number, y: number) => {
    const i = (y * image.width + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
}

test("時刻と天気で背景の空の色が変わり、ドット絵は4倍の最近傍で下端中央に載る", async () => {
  const sprite = spritePng();
  const noon = await composeMoodSpriteScene({ sprite, at: jst(12), weather: "sunny" });
  assert.equal(noon.mimeType, "image/png");
  assert.equal(noon.width, SCENE_WIDTH);
  assert.equal(noon.height, SCENE_HEIGHT);

  const noonAt = await pixelsOf(noon.data);
  // 左上（星・天体の無い所）は1本目の帯の色
  assert.deepEqual(noonAt(2, 2), skyBandColors(12)[0]);
  // 下端の帯
  assert.deepEqual(noonAt(2, SCENE_HEIGHT - 2), skyBandColors(12)[7]);
  // ドット絵の 2x2 の点は 8x8 の赤いかたまりになる（ぼけない）
  const left = (SCENE_WIDTH - 512) / 2 + 63 * 4;
  for (const [x, y] of [[left, SCENE_HEIGHT - 8], [left + 7, SCENE_HEIGHT - 1], [left + 3, SCENE_HEIGHT - 4]]) {
    assert.deepEqual(noonAt(x!, y!), [255, 0, 0]);
  }
  assert.notDeepEqual(noonAt(left - 1, SCENE_HEIGHT - 1), [255, 0, 0]);

  const night = await pixelsOf((await composeMoodSpriteScene({ sprite, at: jst(23), weather: "sunny" })).data);
  assert.deepEqual(night(2, SCENE_HEIGHT - 2), skyBandColors(23)[7]);
  assert.notDeepEqual(night(2, SCENE_HEIGHT - 2), noonAt(2, SCENE_HEIGHT - 2));

  const rainy = await pixelsOf((await composeMoodSpriteScene({ sprite, at: jst(12), weather: "rainy" })).data);
  assert.deepEqual(rainy(2, SCENE_HEIGHT - 2), skyBandColors(12, 8, true)[7]);
  // 雨の日は太陽を出さない（晴れの日は正午に上端中央へ出る）
  assert.deepEqual(noonAt(600, 44), [255, 243, 176]);
  assert.notDeepEqual(rainy(600, 44), [255, 243, 176]);
});

test("PNG でない・壊れた・大きすぎる入力は投げる（固まらない）", async () => {
  await assert.rejects(
    composeMoodSpriteScene({ sprite: Buffer.from([1, 2, 3]), at: jst(12), weather: null }),
    /not a PNG/,
  );
  const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  await assert.rejects(composeMoodSpriteScene({ sprite: broken, at: jst(12), weather: null }));
  const big = createCanvas(512, 512).toBuffer("image/png");
  await assert.rejects(composeMoodSpriteScene({ sprite: big, at: jst(12), weather: null }), /unexpected size/);
});
