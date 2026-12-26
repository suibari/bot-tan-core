import { classifyWeather, isWeatherKind, type WeatherKind } from "@bsky-affirmative-bot/shared-configs";
import { eq } from "drizzle-orm";
import { bot_state, db } from "./db.js";

/**
 * いまの横浜の天気（docs/mood-sprite.md「天気」）。biorhythm の weatherSync が10分ごとに書き、
 * AppView の /api/bot-sprite が読んで Nagi の背景表示に渡す。
 * biorhythm の状態（bot_state の biorhythm）は読み書きが別経路で重なるので、別のキーに置く。
 */
export const BOT_WEATHER_KEY = "weather";

/** 取得が止まったとみなす時間。10分ごとの更新が6回続けて失敗したら、古い天気は出さない。 */
export const BOT_WEATHER_MAX_AGE_MS = 60 * 60_000;

export type BotWeatherState = { text: string; kind: WeatherKind | null; updatedAt: string };

export function botWeatherState(text: string, now: Date = new Date()): BotWeatherState {
  return { text, kind: classifyWeather(text), updatedAt: now.toISOString() };
}

/** 保存した値から、いまの区分を取り出す。古い・壊れている・区分なしは null。 */
export function currentWeatherKindFrom(
  value: unknown,
  now: Date = new Date(),
  maxAgeMs = BOT_WEATHER_MAX_AGE_MS,
): WeatherKind | null {
  if (!value || typeof value !== "object") return null;
  const { kind, updatedAt } = value as Partial<BotWeatherState>;
  if (!isWeatherKind(kind) || typeof updatedAt !== "string") return null;
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at) || now.getTime() - at > maxAgeMs) return null;
  return kind;
}

export async function saveBotWeather(text: string, now: Date = new Date()): Promise<void> {
  const value = botWeatherState(text, now);
  await db
    .insert(bot_state)
    .values({ key: BOT_WEATHER_KEY, value, updated_at: now })
    .onConflictDoUpdate({ target: bot_state.key, set: { value, updated_at: now } });
}

export async function loadCurrentWeatherKind(now: Date = new Date()): Promise<WeatherKind | null> {
  const [row] = await db
    .select({ value: bot_state.value })
    .from(bot_state)
    .where(eq(bot_state.key, BOT_WEATHER_KEY))
    .limit(1);
  return currentWeatherKindFrom(row?.value, now);
}
