/**
 * いまのbotたんのドット絵（128px の透過 PNG）を、日本時間の空と天気の背景に載せた1枚絵にする。
 * おはよう・気まぐれポストに添付する（#338、docs/mood-sprite.md「投稿に添える1枚絵」）。
 *
 * **空・天体・星・雨雪のロジックは nagi_client からの移植。** 出典:
 *  - suibari/nagi_client `src/lib/bot-now/sky.ts`（時刻キーフレームの3色補間・overcastColor・
 *    8帯の段々グラデーション・starOpacity・太陽/月の弧とドット絵・固定シードの星）
 *  - 同 `src/lib/bot-now/weather.ts`（雨・雪の粒の並びと大きさ、止めた位置）
 *  - 同 `src/lib/bot-now/share-image.ts`（画像の大きさ・4倍の格子・天体の弧の範囲・描く順番）
 * Nagi の「いまのbotたん」と同じ見え方にするため、数値はすべてそのまま写している。
 * 向こうを変えたらこちらも合わせること（どちらかだけ変えると、Nagi と投稿で空が食い違う）。
 *
 * 天気は晴・雨・雪の3区分（`classifyWeather`）。曇りは晴に寄せる区分なので、Nagi と同じく
 * 曇りの日は晴れの空になる。雨・雪では曇り空にして、太陽・月・星を雲に隠す（UI-15）。
 */
import { createCanvas } from "@napi-rs/canvas";
import type { WeatherKind } from "@bsky-affirmative-bot/shared-configs";
import { decodeImageSafely } from "./imagePreprocess.js";

export type Rgb = [number, number, number];
type Keyframe = { hour: number; colors: [Rgb, Rgb, Rgb] };

// ---- sky.ts からの移植 ------------------------------------------------------------

const KEYFRAMES: Keyframe[] = [
  { hour: 2, colors: [[5, 7, 10], [12, 21, 36], [7, 26, 29]] },
  { hour: 5, colors: [[42, 43, 77], [142, 111, 158], [255, 202, 140]] },
  { hour: 7.5, colors: [[255, 211, 182], [214, 228, 255], [168, 230, 207]] },
  { hour: 12, colors: [[58, 155, 213], [116, 192, 232], [155, 246, 255]] },
  { hour: 15.5, colors: [[93, 162, 213], [161, 195, 209], [249, 241, 240]] },
  { hour: 18, colors: [[74, 53, 79], [255, 126, 103], [255, 191, 105]] },
  { hour: 19.5, colors: [[27, 25, 71], [92, 42, 117], [179, 92, 117]] },
  { hour: 22, colors: [[11, 14, 20], [19, 34, 55], [13, 39, 41]] },
];

/** JST の時刻を小数の時（0〜24）で。 */
export function jstHour(now: Date = new Date()): number {
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 9 * 60) % (24 * 60);
  return minutes / 60 + now.getUTCSeconds() / 3600;
}

const lerp = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);

/** 雨・雪の曇り空。輝度の灰色へ寄せて暗くし、色相の手がかりを少しだけ残す。 */
export function overcastColor([r, g, b]: Rgb): Rgb {
  const gray = 0.3 * r + 0.59 * g + 0.11 * b;
  return [r, g, b].map((v) => Math.round((v + (gray - v) * 0.7) * 0.65)) as Rgb;
}

/** その時刻の空の3色（上・中・下）。前後の節目を線形に補間する。overcast なら曇り空に寄せる。 */
export function skyColors(hour: number, overcast = false): [Rgb, Rgb, Rgb] {
  let start = KEYFRAMES[KEYFRAMES.length - 1]!;
  let end = KEYFRAMES[0]!;
  for (let i = 0; i < KEYFRAMES.length - 1; i++) {
    if (hour >= KEYFRAMES[i]!.hour && hour < KEYFRAMES[i + 1]!.hour) {
      start = KEYFRAMES[i]!;
      end = KEYFRAMES[i + 1]!;
      break;
    }
  }
  const span = (end.hour - start.hour + 24) % 24 || 24;
  const t = ((hour - start.hour + 24) % 24) / span;
  const colors = start.colors.map((from, i) =>
    from.map((value, c) => lerp(value, end.colors[i]![c]!, t)),
  ) as [Rgb, Rgb, Rgb];
  return overcast ? (colors.map(overcastColor) as [Rgb, Rgb, Rgb]) : colors;
}

/**
 * 空を段々の帯にしたときの、上から順の各帯の色（sky.ts の skyGradient と同じ計算）。
 * なめらかに塗るとドット絵の中で浮くので、bands 本に区切って境目をくっきりさせる。
 */
export function skyBandColors(hour: number, bands = 8, overcast = false): Rgb[] {
  const [top, middle, bottom] = skyColors(hour, overcast);
  const out: Rgb[] = [];
  for (let i = 0; i < bands; i++) {
    const t = (i + 0.5) / bands;
    const [from, to, local] = t < 0.5 ? [top, middle, t * 2] : [middle, bottom, (t - 0.5) * 2];
    out.push(from.map((v, c) => lerp(v, to[c]!, local)) as Rgb);
  }
  return out;
}

/** 星の見え方（0〜1）。20時〜4時は1、18〜20時と4〜6時で出入りする。 */
export function starOpacity(hour: number): number {
  if (hour >= 20 || hour < 4) return 1;
  if (hour >= 18) return (hour - 18) / 2;
  if (hour < 6) return (6 - hour) / 2;
  return 0;
}

export type SkyBody = { x: number; y: number };

/** 空の中の位置。x は左端0〜右端1、y は上端0〜地平1。rise から set まで半円の弧。沈んでいれば null。 */
function arc(hour: number, rise: number, set: number): SkyBody | null {
  const span = (set - rise + 24) % 24;
  const elapsed = (hour - rise + 24) % 24;
  if (elapsed > span) return null;
  const t = elapsed / span;
  return { x: t, y: 1 - Math.sin(Math.PI * t) };
}

/** 太陽は5時に昇り19時に沈む。 */
export const sunPosition = (hour: number) => arc(hour, 5, 19);
/** 月は18時に昇り翌6時に沈む（夕方と明け方は太陽と一緒に見える）。 */
export const moonPosition = (hour: number) => arc(hour, 18, 6);

type Pixel = { x: number; y: number; color: string };

/** 太陽のドット絵（15x15）。縁を濃くし、四方に光の粒を置く。 */
const SUN_SIZE = 15;
const SUN_PIXELS: Pixel[] = (() => {
  const pixels: Pixel[] = [];
  const c = 7;
  for (let y = 0; y < SUN_SIZE; y++) {
    for (let x = 0; x < SUN_SIZE; x++) {
      const d = Math.hypot(x - c, y - c);
      if (d <= 3.2) pixels.push({ x, y, color: "#fff3b0" });
      else if (d <= 4.4) pixels.push({ x, y, color: "#ffc93c" });
      else if (d <= 5.2) pixels.push({ x, y, color: "#f39c1e" });
    }
  }
  const rays = [[7, 0], [7, 1], [7, 13], [7, 14], [0, 7], [1, 7], [13, 7], [14, 7], [2, 2], [12, 2], [2, 12], [12, 12]];
  for (const [x, y] of rays) pixels.push({ x: x!, y: y!, color: "#ffc93c" });
  return pixels;
})();

/** 三日月のドット絵（13x13）。円から右上へずらした円を抜く。 */
const MOON_SIZE = 13;
const MOON_PIXELS: Pixel[] = (() => {
  const pixels: Pixel[] = [];
  const c = 6;
  for (let y = 0; y < MOON_SIZE; y++) {
    for (let x = 0; x < MOON_SIZE; x++) {
      const d = Math.hypot(x - c, y - c);
      const inShadow = Math.hypot(x - 9.2, y - 3.8) <= 5;
      if (d > 6.1 || inShadow) continue;
      pixels.push({ x, y, color: d > 5 ? "#e9d98a" : "#fff7c8" });
    }
  }
  return pixels;
})();

type Star = { x: number; y: number; size: 1 | 2; bright: boolean };

/** 星の並び。毎回同じ配置になるよう、固定の種から作る（x, y は 0〜1）。 */
const STARS: Star[] = (() => {
  let seed = 20261208;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  return Array.from({ length: 28 }, () => {
    const bright = next() < 0.25;
    return { x: next(), y: next() * 0.75, size: bright ? 2 : 1, bright } as Star;
  });
})();

// ---- weather.ts からの移植 --------------------------------------------------------

export type WeatherEffect = "rain" | "snow";

/** 降らせる天気。sunny・null は何も降らせない。 */
export function weatherEffect(weather: WeatherKind | null | undefined): WeatherEffect | undefined {
  if (weather === "rainy") return "rain";
  if (weather === "snowy") return "snow";
  return undefined;
}

type Particle = { x: number; duration: number; delay: number };

/** 粒の大きさ（1倍のときの px）。 */
const PARTICLE_SIZE: Record<WeatherEffect, { width: number; height: number }> = {
  rain: { width: 1, height: 5 },
  snow: { width: 2, height: 2 },
};

/** 止めて描くときに、落ちる途中のどこにいるか（0〜1）。 */
const particleProgress = (p: Particle) => -p.delay / p.duration;

function particles(seed: number, count: number, minDuration: number, spread: number): Particle[] {
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  return Array.from({ length: count }, (_, i) => {
    const x = (i + 0.15 + next() * 0.7) / count;
    const duration = minDuration + next() * spread;
    const delay = -next() * duration;
    next(); // drift（揺れの向き）。止めた絵では使わないが、乱数列を向こうとそろえるため引く
    return { x, duration, delay };
  });
}

const RAIN: Particle[] = particles(20261214, 32, 0.7, 0.35);
const SNOW: Particle[] = particles(20261225, 18, 4.5, 2.5);

// ---- share-image.ts の配置 --------------------------------------------------------

export const SCENE_WIDTH = 1200;
export const SCENE_HEIGHT = 675;
/** ドット絵の倍率。整数倍でないとドットの大きさがそろわない（128px → 512px）。 */
export const SCENE_PIXEL_SCALE = 4;
/** 太陽と月が動く範囲（上端からの px）。 */
const ARC_TOP = 44;
const ARC_BOTTOM = 380;
const SKY_BANDS = 8;
/** 受け取るドット絵の上限（MOOD_SPRITE_SIZE は 128）。これを超える入力は扱わない。 */
const MAX_SPRITE_SIDE = 256;

const rgb = (c: Rgb) => `rgb(${c.join(", ")})`;

/** 空の中の位置を画像の座標にする。左右に6%ずつ余白を取る。 */
export function placeBody(body: SkyBody): { x: number; y: number } {
  return {
    x: Math.round(SCENE_WIDTH * (0.06 + body.x * 0.88)),
    y: Math.round(ARC_TOP + body.y * (ARC_BOTTOM - ARC_TOP)),
  };
}

/** 雨粒・雪の止めた位置（左上）。ドットの格子に合わせる。 */
function placeParticles(effect: WeatherEffect): { x: number; y: number }[] {
  const snap = (v: number) => Math.round(v / SCENE_PIXEL_SCALE) * SCENE_PIXEL_SCALE;
  const start = -8 * SCENE_PIXEL_SCALE;
  const fall = SCENE_HEIGHT - start;
  return (effect === "rain" ? RAIN : SNOW).map((p) => ({
    x: snap(p.x * SCENE_WIDTH),
    y: snap(start + fall * particleProgress(p)),
  }));
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * デコードの前に PNG のチャンク構造を確かめ、IHDR の大きさを返す。
 *
 * **`@napi-rs/canvas` の `loadImage` は、署名だけ正しい途中で切れた PNG でプロセスごと落ちる**
 * （2026-12-20 実測: 署名＋ゼロ16バイトで SIGSEGV）。AGENTS.md の「固まる」より悪く、
 * タイムアウトでは防げない。ここで全チャンクの長さと CRC、IHDR で始まり IEND で終わることを
 * 確かめてから decodeImageSafely に渡す。
 */
export function inspectPng(data: Buffer): { width: number; height: number } {
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("mood sprite is not a PNG");
  let offset = 8;
  let header: { width: number; height: number } | undefined;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length) break;
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) {
      throw new Error(`mood sprite PNG has a bad ${type} chunk`);
    }
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) throw new Error("mood sprite PNG does not start with IHDR");
      header = { width: data.readUInt32BE(offset + 8), height: data.readUInt32BE(offset + 12) };
    }
    if (type === "IEND") {
      if (!header || header.width < 1 || header.height < 1) break;
      return header;
    }
    offset = end;
  }
  throw new Error("mood sprite PNG is truncated");
}

type Ctx = ReturnType<ReturnType<typeof createCanvas>["getContext"]>;

function drawPixels(ctx: Ctx, pixels: Pixel[], size: number, center: { x: number; y: number }) {
  const left = center.x - Math.floor(size / 2) * SCENE_PIXEL_SCALE;
  const top = center.y - Math.floor(size / 2) * SCENE_PIXEL_SCALE;
  for (const p of pixels) {
    ctx.fillStyle = p.color;
    ctx.fillRect(left + p.x * SCENE_PIXEL_SCALE, top + p.y * SCENE_PIXEL_SCALE, SCENE_PIXEL_SCALE, SCENE_PIXEL_SCALE);
  }
}

/** 背景（空・星・月・太陽・雨雪）だけを描く。ドット絵は載せない。 */
export function drawSkyScene(ctx: Ctx, hour: number, weather: WeatherKind | null | undefined) {
  const effect = weatherEffect(weather);
  const bands = skyBandColors(hour, SKY_BANDS, Boolean(effect));
  bands.forEach((color, i) => {
    ctx.fillStyle = rgb(color);
    const y0 = Math.round((i / SKY_BANDS) * SCENE_HEIGHT);
    const y1 = Math.round(((i + 1) / SKY_BANDS) * SCENE_HEIGHT);
    ctx.fillRect(0, y0, SCENE_WIDTH, y1 - y0);
  });
  if (effect) {
    // 雨・雪では曇り空にして、太陽・月・星は雲に隠す
    const { width, height } = PARTICLE_SIZE[effect];
    ctx.fillStyle = effect === "rain" ? "rgba(255, 255, 255, 0.9)" : "#ffffff";
    for (const at of placeParticles(effect)) {
      ctx.fillRect(at.x, at.y, width * SCENE_PIXEL_SCALE, height * SCENE_PIXEL_SCALE);
    }
    return;
  }
  const opacity = starOpacity(hour);
  if (opacity > 0) {
    ctx.save();
    ctx.globalAlpha = opacity;
    for (const star of STARS) {
      ctx.fillStyle = star.bright ? "#ffffff" : "#c9d6ff";
      const size = star.size * SCENE_PIXEL_SCALE;
      ctx.fillRect(Math.round(star.x * SCENE_WIDTH), Math.round(star.y * ARC_BOTTOM), size, size);
    }
    ctx.restore();
  }
  const moon = moonPosition(hour);
  if (moon) drawPixels(ctx, MOON_PIXELS, MOON_SIZE, placeBody(moon));
  const sun = sunPosition(hour);
  if (sun) drawPixels(ctx, SUN_PIXELS, SUN_SIZE, placeBody(sun));
}

/** これより薄い画素は透明として扱う（pixelizeSprite の ALPHA_CUT と同じ考え方で二値にそろえる）。 */
const SPRITE_ALPHA_CUT = 128;

export interface MoodSpriteSceneInput {
  /** pixelizeSprite が作った透過 PNG（bot_mood_sprites.image を base64 から戻したもの）。 */
  sprite: Buffer;
  /** 空の時刻。日本時間で見る。 */
  at: Date;
  weather: WeatherKind | null | undefined;
}

export interface MoodSpriteScene {
  data: Buffer;
  mimeType: "image/png";
  width: number;
  height: number;
}

/**
 * 背景に載せた1枚絵（PNG、1200x675）。ドット絵は4倍にして下端中央にそろえる。
 * PNG 以外・大きすぎる・壊れた入力は投げる（inspectPng がチャンク構造を、decodeImageSafely がタイムアウトを見る）。
 */
export async function composeMoodSpriteScene(input: MoodSpriteSceneInput): Promise<MoodSpriteScene> {
  const header = inspectPng(input.sprite);
  if (header.width > MAX_SPRITE_SIDE || header.height > MAX_SPRITE_SIDE) {
    throw new Error(`mood sprite has unexpected size ${header.width}x${header.height}`);
  }
  const image = await decodeImageSafely(input.sprite);
  const source = createCanvas(image.width, image.height);
  const sourceContext = source.getContext("2d");
  sourceContext.drawImage(image, 0, 0);
  const pixels = sourceContext.getImageData(0, 0, image.width, image.height).data;

  const canvas = createCanvas(SCENE_WIDTH, SCENE_HEIGHT);
  const ctx = canvas.getContext("2d");
  drawSkyScene(ctx, jstHour(input.at), input.weather);

  // ドット絵は元の1画素を 4x4 の fillRect で描く（最近傍の4倍）。
  // drawImage での拡大や putImageData は使わない。@napi-rs/canvas 0.1.92 の putImageData は
  // 整数位置・等倍でも縁の1px を周りと混ぜる（2026-12-20 実測。赤の正方形の縁が 249,13,14 になる）。
  // 半透明の縁は二値にそろえる（pixelizeSprite の出力にも上の理由で薄い縁が残りうる）。
  const left = Math.round((SCENE_WIDTH - image.width * SCENE_PIXEL_SCALE) / 2);
  const top = SCENE_HEIGHT - image.height * SCENE_PIXEL_SCALE;
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const i = (y * image.width + x) * 4;
      if (pixels[i + 3]! < SPRITE_ALPHA_CUT) continue;
      ctx.fillStyle = `rgb(${pixels[i]}, ${pixels[i + 1]}, ${pixels[i + 2]})`;
      ctx.fillRect(left + x * SCENE_PIXEL_SCALE, top + y * SCENE_PIXEL_SCALE, SCENE_PIXEL_SCALE, SCENE_PIXEL_SCALE);
    }
  }
  return { data: canvas.toBuffer("image/png"), mimeType: "image/png", width: SCENE_WIDTH, height: SCENE_HEIGHT };
}
