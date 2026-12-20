import { db, nagiEmojiExplanationReports, nagiEmojis } from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM, type EmojiExplanationText } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import { reportRetryAfterMs, takeReportSlot } from "../queries/reports.js";
import { suggestableEmoji } from "./emoji.js";
import type { ExplanationReview } from "./emojiExplanationReview.js";
import { notifyEmojiExplanationReported } from "./moderation/notify.js";

/**
 * 利用者からの絵文字の解説の報告（nagi_client #480、2026-12-21 オーナー決定）。
 *
 * - 報告で解説は消さない。公開中の解説はそのまま返し、運営の確認の一覧（scripts/emojiExplanationReview.ts）に載せる。
 * - ログインが要る（requiredServiceAuth）。1人が同じ絵文字の同じ解説に送れるのは1件で、送り直すと理由だけを置き換える。
 *   運営が「そのまま」と決めた報告は、同じ人が送り直しても開き直さない。
 * - 送信の枠は通報（createReport）と共通で、1人1時間10件まで。
 * - Discord へは、その解説に最初の報告が届いたときだけ知らせる（同じ解説への2件目以降は一覧で数える）。
 */
export const EXPLANATION_REPORT_REASONS = ["wrongOrigin", "hurtful", "other"] as const;
export type ExplanationReportReason = (typeof EXPLANATION_REPORT_REASONS)[number];

export function parseExplanationReportInput(body: unknown): {
  emoji: string;
  reason: ExplanationReportReason;
} {
  const value = (body ?? {}) as { emoji?: unknown; reason?: unknown };
  const emoji = value.emoji;
  const match = typeof emoji === "string" ? /^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/.exec(emoji) : null;
  if (match?.[2] !== BLUEMOJI_ITEM)
    throw new ApiError(400, "invalid_request", "emoji must be a Bluemoji URI");
  if (!EXPLANATION_REPORT_REASONS.includes(value.reason as ExplanationReportReason))
    throw new ApiError(400, "invalid_request", "reason is invalid");
  return { emoji: emoji as string, reason: value.reason as ExplanationReportReason };
}

/** 公開中の解説（いまの画像について書いたもの）。報告できるのはこれだけ。 */
async function publishedExplanation(uri: string) {
  const [row] = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      sources: nagiEmojis.explanationSources,
    })
    .from(nagiEmojis)
    .where(
      and(
        eq(nagiEmojis.uri, uri),
        suggestableEmoji,
        eq(nagiEmojis.explanationCid, nagiEmojis.cid),
        sql`${nagiEmojis.explanationShortJa} is not null and ${nagiEmojis.explanationLongJa} is not null`,
      ),
    )
    .limit(1);
  return row;
}

export async function reportEmojiExplanation(
  viewerDid: string,
  body: unknown,
): Promise<Record<string, never>> {
  const input = parseExplanationReportInput(body);
  const explanation = await publishedExplanation(input.emoji);
  if (!explanation) throw new ApiError(404, "not_found", "Explanation not found");
  if (!takeReportSlot(viewerDid))
    throw rateLimitedError(
      "rate_limited",
      "Too many reports. Please try again later.",
      reportRetryAfterMs(viewerDid),
    );

  const open = and(
    eq(nagiEmojiExplanationReports.emojiUri, input.emoji),
    eq(nagiEmojiExplanationReports.explanationCid, explanation.cid),
    isNull(nagiEmojiExplanationReports.dismissedAt),
  );
  const first = await db.transaction(async (tx) => {
    // 同じ解説への報告を直列にし、「最初の1件」を1度だけ数える。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${input.emoji} ${explanation.cid}`}))`);
    const [{ value: before }] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(nagiEmojiExplanationReports)
      .where(open);
    await tx
      .insert(nagiEmojiExplanationReports)
      .values({
        emojiUri: input.emoji,
        reporterDid: viewerDid,
        explanationCid: explanation.cid,
        reason: input.reason,
      })
      .onConflictDoUpdate({
        target: [
          nagiEmojiExplanationReports.emojiUri,
          nagiEmojiExplanationReports.reporterDid,
          nagiEmojiExplanationReports.explanationCid,
        ],
        set: { reason: input.reason, updatedAt: sql`now()` },
        // 運営が「そのまま」と決めた報告は開き直さない。
        setWhere: isNull(nagiEmojiExplanationReports.dismissedAt),
      });
    return before === 0;
  });
  if (first) {
    await notifyEmojiExplanationReported({
      uri: explanation.uri,
      name: explanation.name,
      reason: input.reason,
      short: { ja: explanation.shortJa!, en: explanation.shortEn! },
      long: { ja: explanation.longJa!, en: explanation.longEn! },
    }).catch((error) => console.error("[ERROR][emoji-explanation-report] notify failed", error));
  }
  return {};
}

export type ReportedExplanation = {
  uri: string;
  name: string;
  cid: string;
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  /** 理由ごとの、報告した人の数。運営の確認用で、API には出さない。 */
  reasons: Partial<Record<ExplanationReportReason, number>>;
  firstReportedAt: string;
};

/** 運営の確認の一覧：公開中の解説のうち、まだ決めていない報告があるもの。 */
export async function listReportedExplanations(): Promise<ReportedExplanation[]> {
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      reason: nagiEmojiExplanationReports.reason,
      reporters: sql<number>`count(*)::int`,
      firstReportedAt: sql<string>`min(${nagiEmojiExplanationReports.createdAt})::text`,
    })
    .from(nagiEmojiExplanationReports)
    .innerJoin(
      nagiEmojis,
      and(
        eq(nagiEmojis.uri, nagiEmojiExplanationReports.emojiUri),
        eq(nagiEmojis.explanationCid, nagiEmojiExplanationReports.explanationCid),
        eq(nagiEmojis.cid, nagiEmojiExplanationReports.explanationCid),
      ),
    )
    .where(isNull(nagiEmojiExplanationReports.dismissedAt))
    .groupBy(nagiEmojis.uri, nagiEmojiExplanationReports.reason)
    .orderBy(desc(sql`min(${nagiEmojiExplanationReports.createdAt})`));
  const byUri = new Map<string, ReportedExplanation>();
  for (const row of rows) {
    if (!row.shortJa || !row.shortEn || !row.longJa || !row.longEn) continue;
    const entry = byUri.get(row.uri) ?? {
      uri: row.uri,
      name: row.name,
      cid: row.cid,
      short: { ja: row.shortJa, en: row.shortEn },
      long: { ja: row.longJa, en: row.longEn },
      reasons: {},
      firstReportedAt: row.firstReportedAt,
    };
    entry.reasons[row.reason as ExplanationReportReason] = row.reporters;
    if (row.firstReportedAt < entry.firstReportedAt) entry.firstReportedAt = row.firstReportedAt;
    byUri.set(row.uri, entry);
  }
  return [...byUri.values()];
}

export type ReportOutcome = "done" | "not-found";

async function closeReports(uri: string, cid: string) {
  await db
    .update(nagiEmojiExplanationReports)
    .set({ dismissedAt: sql`now()` })
    .where(
      and(
        eq(nagiEmojiExplanationReports.emojiUri, uri),
        eq(nagiEmojiExplanationReports.explanationCid, cid),
        isNull(nagiEmojiExplanationReports.dismissedAt),
      ),
    );
}

/** そのまま：解説は公開のまま、いまの報告を閉じる。 */
export async function dismissExplanationReports(uri: string): Promise<ReportOutcome> {
  const explanation = await publishedExplanation(uri);
  if (!explanation) return "not-found";
  await closeReports(uri, explanation.cid);
  return "done";
}

/**
 * 取り下げ：公開中の解説を外し、却下（rejected）として確認の記録に残す。同じ画像では作り直さず、
 * 書き直すときは `--regenerate` を選ぶ。報告は閉じる。
 */
export async function withdrawReportedExplanation(uri: string): Promise<ReportOutcome> {
  const explanation = await publishedExplanation(uri);
  if (!explanation) return "not-found";
  const now = new Date().toISOString();
  const review: ExplanationReview = {
    status: "rejected",
    cid: explanation.cid,
    short: { ja: explanation.shortJa!, en: explanation.shortEn! },
    long: { ja: explanation.longJa!, en: explanation.longEn! },
    reasons: ["利用者の報告を受けて運営が取り下げた"],
    sources: explanation.sources,
    heldAt: now,
    decidedAt: now,
  };
  await db
    .update(nagiEmojis)
    .set({
      explanationShortJa: null,
      explanationShortEn: null,
      explanationLongJa: null,
      explanationLongEn: null,
      // ワーカーは explanation_cid が cid と違う絵文字を拾う。却下の間は explanationOnHold が止め、
      // `--regenerate` を選べば書き直す。
      explanationCid: null,
      explanationReview: review,
    })
    .where(and(eq(nagiEmojis.uri, uri), eq(nagiEmojis.cid, explanation.cid)));
  await closeReports(uri, explanation.cid);
  return "done";
}
