/**
 * 横浜の天気の区分。Nagi の「いまのbotたん」の背景表示が使う（docs/mood-sprite.md「天気」）。
 * 粒度は晴・雨・雪の3つでよい（2026-12 オーナー決定）。
 */
export type WeatherKind = "sunny" | "rainy" | "snowy";

export const WEATHER_KINDS: readonly WeatherKind[] = ["sunny", "rainy", "snowy"];

export function isWeatherKind(value: unknown): value is WeatherKind {
  return WEATHER_KINDS.includes(value as WeatherKind);
}

/**
 * getYokohamaWeather（bot_brain）の文字列を3区分に分ける。曇り・霧は晴に寄せ、霧雨・にわか雨・雷雨は雨にする。
 * 空・「不明」・知らない文字列は null（天気を出さない）。
 */
export function classifyWeather(weather: string | null | undefined): WeatherKind | null {
  const text = weather?.trim();
  if (!text || text === "不明") return null;
  if (/雪/.test(text)) return "snowy";
  if (/雨/.test(text)) return "rainy";
  if (/晴|曇|くもり|霧/.test(text)) return "sunny";
  return null;
}
