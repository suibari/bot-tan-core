import { latestMoodSprite, loadCurrentWeatherKind } from "@bsky-affirmative-bot/database";
import type { RequestHandler } from "express";

/**
 * Nagi の「いまのbotたん」のドット絵（docs/mood-sprite.md）。PC 版 TOP の右ペインが読む。
 *
 * 描くのは biorhythm のワーカーで、ここは描き終えた最新の1枚を返すだけ。
 * 128px の PNG で20KB前後なので、JSON に data URL で入れて1往復で済ませる。
 * mood は1日約30回、最短5分おきにしか変わらないので、1分のキャッシュで十分。
 * weather はいまの横浜の天気の区分（sunny / rainy / snowy）で、絵とは独立した背景表示のためのもの。
 * 絵を描いたときの天気ではない。天気が取れていない・1時間以上古いときは null。
 */
/** PNG の IHDR から幅と高さを読む。大きさを変えた前後の行が混ざっても正しく返すため。 */
export function pngSize(base64: string): { width: number; height: number } | null {
  const head = Buffer.from(base64.slice(0, 32), "base64");
  if (head.length < 24 || head.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

export const getBotSprite: RequestHandler = async (_req, res, next) => {
  try {
    const [sprite, weather] = await Promise.all([
      latestMoodSprite(),
      // 天気が読めなくても絵は返す
      loadCurrentWeatherKind().catch((error) => {
        console.warn("[WARN][BOT_SPRITE] 天気を読めなかった:", error);
        return null;
      }),
    ]);
    res.set("Cache-Control", "public, max-age=60");
    const size = sprite?.image ? pngSize(sprite.image) : null;
    if (!sprite?.image || !size) {
      res.json({ sprite: null });
      return;
    }
    res.json({
      sprite: {
        id: sprite.id,
        status: sprite.status,
        weather,
        image: `data:image/png;base64,${sprite.image}`,
        width: size.width,
        height: size.height,
        updatedAt: (sprite.finished_at ?? sprite.created_at).toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
};
