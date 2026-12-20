import { botDayRange } from "@bsky-affirmative-bot/shared-configs";
import { readDailyPlanSummary } from "./dailyPlan.js";

/**
 * 配信先の blob 上限に対する余裕を見た値。
 * pub.leaflet の coverImage は 1,000,000 バイト上限で、Nagi も同じ桁。
 * ぴったりを狙うと符号化の誤差で弾かれるので少し下げる。
 */
export const SCHEDULED_IMAGE_MAX_BYTES = 950_000;

/**
 * 予定表の「今日の服」の文。絵の私服に使う（botOutfit.ts）。今日の予定表でなければ使わない
 * （前日の服を着せない）。読めなくても絵は既定の私服で描けるので、失敗は飲む。
 */
export async function todaysOutfitSentence(now: Date): Promise<string | undefined> {
  try {
    const plan = await readDailyPlanSummary();
    return plan && plan.botDate === botDayRange(now).date ? plan.outfit : undefined;
  } catch (error) {
    console.warn("[WARN][IMGGEN] 予定表の服を読めなかった。既定の私服を着せる:", error);
    return undefined;
  }
}
