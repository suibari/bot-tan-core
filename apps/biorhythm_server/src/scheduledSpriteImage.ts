import type { ScheduledPostImage } from "@bsky-affirmative-bot/clients";
import { composeMoodSpriteScene } from "@bsky-affirmative-bot/bot-brain";
import { getMoodSpriteState, loadCurrentWeatherKind } from "@bsky-affirmative-bot/database";
import type { WeatherKind } from "@bsky-affirmative-bot/shared-configs";
import type { PendingMoodSprite } from "./moodSpriteWorker.js";

/**
 * おはよう・気まぐれポストに添える「いまのbotたん」の1枚絵（#338、docs/mood-sprite.md）。
 *
 * step は mood を更新した直後に絵を積み（enqueueMoodSpriteSafely）、同じ step で定期ポストを出す。
 * 絵はワーカーが30秒ごとに拾って1〜2分で描くので、**積んだ行そのもの**が描き上がるのを待つ。
 * `latestMoodSprite()` を使うと前の mood の絵（起床直後なら寝姿）が付いてしまう。
 *
 * 待つのは積んでから最大150秒（2026-12-20 オーナー決定）。間に合わない・失敗・捨てられた
 * （superseded）・`MOOD_SPRITE_ENABLED` が無効のどれでも、古い絵で代用せず絵なしで出す。
 */
export const SCHEDULED_SPRITE_WAIT_MS = 150_000;
const POLL_INTERVAL_MS = 5_000;

export interface SpriteWaitDeps {
  load(id: number): Promise<{ state: string; image: string | null; mood: string } | undefined>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const spriteWaitDeps: SpriteWaitDeps = {
  load: getMoodSpriteState,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** 積んだ行が done になるまで待つ。上限を過ぎた・描けなかったら undefined。 */
export async function waitForMoodSprite(
  pending: PendingMoodSprite,
  deps: SpriteWaitDeps = spriteWaitDeps,
  limitMs = SCHEDULED_SPRITE_WAIT_MS,
): Promise<{ image: string; mood: string } | undefined> {
  const deadline = pending.enqueuedAt + limitMs;
  for (;;) {
    const row = await deps.load(pending.id);
    if (!row) return undefined;
    if (row.state === "done" && row.image) return { image: row.image, mood: row.mood };
    if (row.state !== "queued") {
      console.log(`[INFO][MOOD_SPRITE] #${pending.id} は ${row.state}。絵なしで投稿する`);
      return undefined;
    }
    const left = deadline - deps.now();
    if (left <= 0) {
      console.log(`[INFO][MOOD_SPRITE] #${pending.id} が ${limitMs / 1000} 秒で描き上がらなかった。絵なしで投稿する`);
      return undefined;
    }
    await deps.sleep(Math.min(POLL_INTERVAL_MS, left));
  }
}

/** 代替テキスト。描いた元の mood（日本語の「いま何をしているか」）を添える。英語の回も同じ絵なので同じ文。 */
export function moodSpriteAlt(mood: string): string {
  return `いまの全肯定botたんのドット絵。${mood.trim().slice(0, 100)}`;
}

export interface ScheduledSpriteDeps {
  wait(pending: PendingMoodSprite): Promise<{ image: string; mood: string } | undefined>;
  weather(now: Date): Promise<WeatherKind | null>;
  compose: typeof composeMoodSpriteScene;
  now(): Date;
}

export const scheduledSpriteDeps: ScheduledSpriteDeps = {
  wait: (pending) => waitForMoodSprite(pending),
  // Nagi の「いまのbotたん」と同じ天気（AppView の /api/bot-sprite と同じ読み方）
  weather: (now) => loadCurrentWeatherKind(now),
  compose: composeMoodSpriteScene,
  now: () => new Date(),
};

/**
 * 待って、日本時間の空と天気の背景に載せた1枚絵にする。どこで失敗しても undefined（絵なしで投稿）。
 * 天気が読めないときは天気なし（晴れの空）で描く。
 */
export async function buildScheduledSpriteImage(
  pending: PendingMoodSprite | undefined,
  deps: ScheduledSpriteDeps = scheduledSpriteDeps,
): Promise<ScheduledPostImage | undefined> {
  if (!pending) return undefined;
  try {
    const sprite = await deps.wait(pending);
    if (!sprite) return undefined;
    const now = deps.now();
    const weather = await deps.weather(now).catch((error) => {
      console.warn("[WARN][MOOD_SPRITE] 天気を読めなかった。天気なしで描く:", error);
      return null;
    });
    const scene = await deps.compose({ sprite: Buffer.from(sprite.image, "base64"), at: now, weather });
    return {
      dataBase64: scene.data.toString("base64"),
      mimeType: scene.mimeType,
      width: scene.width,
      height: scene.height,
      alt: moodSpriteAlt(sprite.mood),
    };
  } catch (error) {
    console.error("[ERROR][MOOD_SPRITE] 投稿用の絵を作れなかった。絵なしで投稿する:", error);
    return undefined;
  }
}
