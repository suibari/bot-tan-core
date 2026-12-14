import {
  MOOD_SPRITE_IMAGE,
  SPRITE_CONFLICT_THRESHOLD,
  WEATHER_KINDS,
  buildMoodSpritePrompt,
  isImageGenConfigured,
  isOllamaConfigured,
  isOllamaFullyOnGpu,
  otherSpriteChromaKey,
  pixelizeSprite,
  planMoodSprite,
  requestImage,
  spriteChromaKey,
  unloadImageGen,
  type GeneratedImage,
  type MoodSpritePlan,
  type SpriteChromaKey,
  type WeatherKind,
} from "@bsky-affirmative-bot/bot-brain";
import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  completeMoodSprite,
  enqueueMoodSprite,
  failMoodSprite,
  latestMoodSprite,
  pickSleepSprite,
  pruneMoodSprites,
  takeLatestQueuedMoodSprite,
  type MoodSpriteRow,
} from "@bsky-affirmative-bot/database";

/**
 * Nagi の「いまのbotたん」のドット絵を描くワーカー（docs/mood-sprite.md）。
 *
 * step が mood を更新するたびに1行積み（enqueueMoodSprite）、ここが最新の1行だけを描く。
 * 横浜の天気の区分（晴・雨・雪）が変わったときも、いまの mood のまま積む（manager.setWeather）。
 * 誰も待っていない飾りなので、間隔は回収できれば十分（mood の更新は最短5分おき）。
 * GPU の守り方は Nagi の絵文字ワーカーと同じ（docs/emoji-generation.md「GPU の同居」）:
 *  - Ollama が全層 GPU に載っていなければ描かない（ComfyUI を降ろして待つ）
 *  - 待ちが無くなったらすぐサイドカーを降ろす
 *  - 失敗はリトライしない。次の mood で描く。そのあいだは前の絵を出し続ける
 */

const WORKER_INTERVAL_MS = 30_000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60_000;

/** 本番で有効にするまでは積まない・描かない。サイドカーと Ollama が無い環境でも止まる。 */
export function moodSpriteEnabled(): boolean {
  return process.env.MOOD_SPRITE_ENABLED === "true" && isImageGenConfigured() && isOllamaConfigured();
}

/** step と天気の更新から呼ぶ。失敗しても mood の更新は止めない。 */
export async function enqueueMoodSpriteSafely(
  status: string,
  mood: string,
  weather: WeatherKind | null = null,
): Promise<void> {
  if (!moodSpriteEnabled()) return;
  try {
    await enqueueMoodSprite(status, mood, weather);
  } catch (error) {
    console.error("[ERROR][MOOD_SPRITE] 積めなかった:", error);
  }
}

export interface MoodSpriteDeps {
  enabled(): boolean;
  take(): Promise<MoodSpriteRow | undefined>;
  /** いま出している絵の元の行（使い回しなら使い回し元）。Sleep で同じ絵を続けて出さないため。 */
  currentSourceId(): Promise<number | undefined>;
  pickSleep(
    previousId: number | undefined,
    weather: WeatherKind | null,
  ): Promise<{ id: number; image: string; plan: unknown } | undefined>;
  ollamaReady(): Promise<boolean>;
  plan(status: string, mood: string, weather: WeatherKind | null): Promise<MoodSpritePlan | null>;
  draw(prompt: string): Promise<GeneratedImage | null>;
  pixelize(png: Buffer): Promise<Buffer | null>;
  complete(id: number, result: { plan: unknown; image: string; reusedFrom?: number }): Promise<void>;
  fail(id: number, error: string, plan?: unknown): Promise<void>;
  unload(): Promise<void>;
  prune(): Promise<void>;
  now(): number;
}

export const moodSpriteDeps: MoodSpriteDeps = {
  enabled: moodSpriteEnabled,
  take: takeLatestQueuedMoodSprite,
  async currentSourceId() {
    const current = await latestMoodSprite();
    return current ? (current.reused_from ?? current.id) : undefined;
  },
  pickSleep: (previousId, weather) => pickSleepSprite(Math.random, previousId, weather),
  ollamaReady: () => isOllamaFullyOnGpu(),
  plan: planMoodSprite,
  draw: (prompt) =>
    requestImage({
      prompt,
      negativePrompt: "",
      width: MOOD_SPRITE_IMAGE.width,
      height: MOOD_SPRITE_IMAGE.height,
      loras: MOOD_SPRITE_IMAGE.loras,
      engine: MOOD_SPRITE_IMAGE.engine,
      checkpoint: MOOD_SPRITE_IMAGE.checkpoint,
      // 縮めずに抜くだけ。縮小と減色はこちらでやる（サイドカーの縮小は LANCZOS でにじむ）
      cutout: { maxSide: 1024 },
    }),
  pixelize: pixelizeSprite,
  complete: completeMoodSprite,
  fail: failMoodSprite,
  unload: () => unloadImageGen(),
  prune: () => pruneMoodSprites(),
  now: Date.now,
};

type WorkerState = { sidecarLoaded: boolean; pausedLogged: boolean; lastPruneAt: number };
const state: WorkerState = { sidecarLoaded: false, pausedLogged: false, lastPruneAt: 0 };

/** テストで状態を戻す。 */
export function resetMoodSpriteWorkerState() {
  state.sidecarLoaded = false;
  state.pausedLogged = false;
  state.lastPruneAt = 0;
}

async function releaseSidecar(deps: MoodSpriteDeps) {
  if (!state.sidecarLoaded) return;
  try {
    await deps.unload();
    state.sidecarLoaded = false;
  } catch (error) {
    console.error("[ERROR][MOOD_SPRITE] サイドカーを降ろせなかった:", error);
  }
}

/** キー色を決めて描く。被写体とキー色がぶつかったら、もう一方の色で1回だけ撮り直す。 */
async function drawWithKey(deps: MoodSpriteDeps, plan: MoodSpritePlan): Promise<GeneratedImage | null> {
  const draw = (key: SpriteChromaKey) => deps.draw(buildMoodSpritePrompt(plan, key));
  const firstKey = spriteChromaKey(plan);
  const first = await draw(firstKey);
  const bad = (image: GeneratedImage | null) =>
    !image?.cutout || image.cutout.empty || image.cutout.conflict > SPRITE_CONFLICT_THRESHOLD;
  if (!bad(first)) return first;
  const retry = await draw(otherSpriteChromaKey(firstKey));
  if (!retry?.cutout || retry.cutout.empty) return first?.cutout && !first.cutout.empty ? first : null;
  if (!first?.cutout || first.cutout.empty) return retry;
  return retry.cutout.conflict < first.cutout.conflict ? retry : first;
}

/**
 * 天気の更新で描き直しを積むか。区分（晴・雨・雪）が変わったときだけ積み、次の mood を待たない。
 * 起動直後の初回取得（前が null）は積まない。直前の mood の絵が残っており、次の step で天気込みで描く。
 * 取得に失敗した回は weatherSync が値を変えないので、ここには来ない。
 */
export function shouldRedrawForWeather(
  previous: WeatherKind | null,
  next: WeatherKind | null,
  mood: string,
): boolean {
  return Boolean(mood) && previous !== null && next !== null && previous !== next;
}

/** 行の weather 列を区分に戻す。知らない値は天気なし（従来どおりの絵）。 */
export function rowWeather(row: Pick<MoodSpriteRow, "weather">): WeatherKind | null {
  return WEATHER_KINDS.includes(row.weather as WeatherKind) ? (row.weather as WeatherKind) : null;
}

/** 1回の tick で1枚だけ描く。 */
export async function moodSpriteTick(deps: MoodSpriteDeps = moodSpriteDeps): Promise<void> {
  if (!deps.enabled()) return;
  const now = deps.now();
  if (now - state.lastPruneAt >= PRUNE_INTERVAL_MS) {
    state.lastPruneAt = now;
    await deps.prune().catch((error) => console.error("[ERROR][MOOD_SPRITE] 古い行を消せなかった:", error));
  }

  const row = await deps.take();
  if (!row) {
    // 待ちが無くなったらすぐ返す。15分のアイドル解放を待つと、その間 VRAM と RAM を掴み続ける
    await releaseSidecar(deps);
    return;
  }

  const weather = rowWeather(row);

  // Sleep の手持ち（同じ天気のもの）が揃っていれば描かずに使い回す（GPU を使わない）
  if (row.status === "Sleep") {
    const reuse = await deps.pickSleep(await deps.currentSourceId(), weather);
    if (reuse) {
      await deps.complete(row.id, { plan: reuse.plan, image: reuse.image, reusedFrom: reuse.id });
      return;
    }
  }

  if (!(await deps.ollamaReady())) {
    // 混在中に ComfyUI が VRAM を持っていると、ollama-recovery が載せ直せない。行は queued のまま次の tick へ
    await releaseSidecar(deps);
    if (!state.pausedLogged) console.warn("[WARN][MOOD_SPRITE] Ollama が全層 GPU に無いので待つ");
    state.pausedLogged = true;
    return;
  }
  state.pausedLogged = false;

  let plan: MoodSpritePlan | null = null;
  try {
    // 描写は描く前に作る。ComfyUI が VRAM を使っている最中に Ollama を叩かない
    plan = await deps.plan(row.status, row.mood, weather);
    if (!plan) {
      await deps.fail(row.id, "plan_failed");
      return;
    }
    state.sidecarLoaded = true;
    const image = await drawWithKey(deps, plan);
    if (!image) {
      await deps.fail(row.id, "cutout_failed", plan);
      return;
    }
    const sprite = await deps.pixelize(image.data);
    if (!sprite) {
      await deps.fail(row.id, "empty_sprite", plan);
      return;
    }
    await deps.complete(row.id, { plan, image: sprite.toString("base64") });
    console.log(`[INFO][MOOD_SPRITE] #${row.id} ${row.status}${weather ? `/${weather}` : ""} を描いた (${sprite.byteLength}B)`);
  } catch (error) {
    // サイドカーは同時実行1でリトライも悪化させるだけ（imageGenClient と同じ方針）
    console.error("[ERROR][MOOD_SPRITE] 生成に失敗した:", error);
    await deps.fail(row.id, "generation_failed", plan ?? undefined).catch(() => undefined);
  }
}

export function startMoodSpriteWorker() {
  if (!moodSpriteEnabled()) return;
  startWorkerLoop({ name: "MOOD_SPRITE", intervalMs: WORKER_INTERVAL_MS, tick: () => moodSpriteTick(), immediate: true }).unref();
}
