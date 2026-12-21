import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import type { EmojiExplanationText } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, sql } from "drizzle-orm";

/**
 * 運営の確認に回した絵文字の解説（nagi_client #480、2026-12-21 オーナー決定）。
 *
 * 性別・容姿・差別などに関わる語を含む解説だけを止め、それ以外は自動で公開する。止めた解説は
 * `explanation_review` に残し、運営がスクリプト（scripts/emojiExplanationReview.ts）で
 * 承認（公開）・却下（解説なしのまま）・作り直しを選ぶ。
 *
 * - API は公開の列（`explanation_short_*` / `explanation_long_*`、explanation_cid = cid のもの）しか返さないので、
 *   確認待ちの文は外に出ない。確認待ちがいくら溜まっても公開側の処理は変わらない。
 * - pending・rejected の間は同じ cid で作り直さない（検索の枠を使わない）。画像が差し替わって
 *   cid が変わったら、新しい画像として普通に作り直す。
 * - 作り直しは運営が選んだときだけ。絵文字ごとの検索の上限に、作り直し1回分（2回）を足す。
 */

export type ExplanationReviewStatus = "pending" | "rejected" | "regenerate" | "approved";

export type ExplanationReview = {
  status: ExplanationReviewStatus;
  /** 止めた解説を書いたときの画像の cid。 */
  cid: string;
  /** 短い版と長い版。どちらかが当たれば両方を止める。 */
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  /** 止めた理由（運営向けの1行ずつ）。 */
  reasons: string[];
  /** 解説の根拠（explanation_sources と同じ形）。承認したら explanation_sources に移す。 */
  sources: unknown;
  heldAt: string;
  decidedAt?: string;
  /** 作り直しで足した、絵文字ごとの検索の上限。 */
  extraSearches?: number;
  /**
   * 作り直しに添えた元ネタのヒント（運営の入力。報告の記入を含む）。書き直しに失敗しても・再起動しても
   * 残るよう、ここに持つ。公開した後・もう一度止めた後も、何を見て書いたかの記録として残す。
   */
  hint?: string;
  /** 作り直しで運営が書いた正しい言葉（画像の文字の読み違いを直す）。ヒントと同じく記録として残す。 */
  phrase?: string;
};

/** 作り直しに運営が添えるもの。どちらも任意。 */
export type RegenerationNotes = Pick<ExplanationReview, "hint" | "phrase">;

/** 作り直し1回で足す検索の上限（1回の生成で使う最大の回数）。 */
export const REGENERATE_EXTRA_SEARCHES = 2;

/**
 * ワーカーが拾わない条件：同じ cid の解説を確認待ち・却下にしている。
 * 確認の記録が無い行（NULL）で `not` が NULL にならないよう、必ず真偽値にする。
 */
export const explanationOnHold = sql`coalesce(
  ${nagiEmojis.explanationReview}->>'status' in ('pending', 'rejected')
  and ${nagiEmojis.explanationReview}->>'cid' = ${nagiEmojis.cid},
  false
)`;

/** 作り直しで足した検索の上限。 */
export const extraSearchAllowance = sql<number>`coalesce((${nagiEmojis.explanationReview}->>'extraSearches')::int, 0)`;

/** 作り直しに使うヒントと正しい言葉。今の画像について作り直しを選んだときのものだけ。 */
export function regenerationNotes(review: unknown, cid: string): { regenerating: boolean } & RegenerationNotes {
  const value = review as ExplanationReview | null;
  if (value?.status !== "regenerate" || value.cid !== cid) return { regenerating: false };
  return {
    regenerating: true,
    ...(value.hint ? { hint: value.hint } : {}),
    ...(value.phrase ? { phrase: value.phrase } : {}),
  };
}

/** 解説を確認待ちにする（公開しない）。画像が書いている間に差し替わっていたら書かない。 */
export async function holdExplanation(
  uri: string,
  review: Omit<ExplanationReview, "status" | "heldAt" | "extraSearches">,
): Promise<boolean> {
  const rows = await db
    .update(nagiEmojis)
    .set({
      explanationReview: sql`jsonb_build_object(
        'status', 'pending',
        'cid', ${review.cid}::text,
        'short', ${JSON.stringify(review.short)}::jsonb,
        'long', ${JSON.stringify(review.long)}::jsonb,
        'reasons', ${JSON.stringify(review.reasons)}::jsonb,
        'sources', ${JSON.stringify(review.sources ?? null)}::jsonb,
        'heldAt', now(),
        'extraSearches', ${extraSearchAllowance}
      ) || jsonb_strip_nulls(jsonb_build_object('hint', ${review.hint ?? null}::text, 'phrase', ${review.phrase ?? null}::text))`,
    })
    .where(and(eq(nagiEmojis.uri, uri), eq(nagiEmojis.cid, review.cid)))
    .returning({ uri: nagiEmojis.uri });
  return rows.length > 0;
}

export type HeldExplanation = ExplanationReview & {
  uri: string;
  name: string;
  /** 今の画像の cid と止めたときの cid が違う（画像が差し替わった。承認できない）。 */
  stale: boolean;
};

/** 確認の一覧。既定は確認待ちだけ、新しい順。 */
export async function listHeldExplanations(
  statuses: ExplanationReviewStatus[] = ["pending"],
): Promise<HeldExplanation[]> {
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      review: nagiEmojis.explanationReview,
    })
    .from(nagiEmojis)
    .where(
      sql`${nagiEmojis.explanationReview}->>'status' in (${sql.join(
        statuses.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    )
    .orderBy(desc(sql`${nagiEmojis.explanationReview}->>'heldAt'`));
  return rows.map((row) => {
    const review = row.review as ExplanationReview;
    return { ...review, uri: row.uri, name: row.name, stale: review.cid !== row.cid };
  });
}

export type ReviewOutcome = "done" | "not-found" | "not-pending" | "stale";

async function pendingReview(uri: string) {
  const [row] = await db
    .select({ cid: nagiEmojis.cid, review: nagiEmojis.explanationReview })
    .from(nagiEmojis)
    .where(eq(nagiEmojis.uri, uri));
  if (!row) return { outcome: "not-found" as const };
  const review = row.review as ExplanationReview | null;
  if (!review || review.status !== "pending") return { outcome: "not-pending" as const };
  return { outcome: undefined, row, review };
}

const decided = (review: ExplanationReview, status: ExplanationReviewStatus, extra = {}) => ({
  ...review,
  status,
  decidedAt: new Date().toISOString(),
  ...extra,
});

/** 読んだときの状態のまま変わっていない（同時に押されたら、先のほうだけを効かせる）。 */
const undecidedSince = (review: ExplanationReview) =>
  sql`${nagiEmojis.explanationReview}->>'status' = ${review.status}
    and ${nagiEmojis.explanationReview}->>'heldAt' = ${review.heldAt}`;

/** 承認：止めた解説をそのまま公開する。画像が差し替わっていたら公開しない（stale）。 */
export async function approveHeldExplanation(uri: string): Promise<ReviewOutcome> {
  const found = await pendingReview(uri);
  if (!found.review) return found.outcome;
  const { row, review } = found;
  if (review.cid !== row.cid) return "stale";
  const rows = await db
    .update(nagiEmojis)
    .set({
      explanationShortJa: review.short.ja,
      explanationShortEn: review.short.en,
      explanationLongJa: review.long.ja,
      explanationLongEn: review.long.en,
      explanationCid: review.cid,
      explanationSources: review.sources,
      explanationReview: decided(review, "approved"),
    })
    .where(and(eq(nagiEmojis.uri, uri), eq(nagiEmojis.cid, review.cid), undecidedSince(review)))
    .returning({ uri: nagiEmojis.uri });
  return rows.length ? "done" : "not-pending";
}

/** 却下：解説なしのまま。同じ画像では作り直さない。 */
export async function rejectHeldExplanation(uri: string): Promise<ReviewOutcome> {
  const found = await pendingReview(uri);
  if (!found.review) return found.outcome;
  const rows = await db
    .update(nagiEmojis)
    .set({ explanationReview: decided(found.review, "rejected") })
    .where(and(eq(nagiEmojis.uri, uri), undecidedSince(found.review)))
    .returning({ uri: nagiEmojis.uri });
  return rows.length ? "done" : "not-pending";
}

/**
 * 作り直し：次の tick 以降にワーカーがもう一度書く（検索も1回分使う）。却下したものも
 * 作り直せる。作り直した解説がまた止まれば、もう一度確認待ちになる。
 * notes は元ネタのヒントと正しい言葉。前回のものは引き継がない（使うなら添え直す）。
 */
export async function regenerateHeldExplanation(uri: string, notes: RegenerationNotes = {}): Promise<ReviewOutcome> {
  const [row] = await db
    .select({ review: nagiEmojis.explanationReview })
    .from(nagiEmojis)
    .where(eq(nagiEmojis.uri, uri));
  if (!row) return "not-found";
  const review = row.review as ExplanationReview | null;
  if (!review || (review.status !== "pending" && review.status !== "rejected")) return "not-pending";
  const rows = await db
    .update(nagiEmojis)
    .set({
      explanationReview: decided(review, "regenerate", {
        extraSearches: (review.extraSearches ?? 0) + REGENERATE_EXTRA_SEARCHES,
        hint: notes.hint,
        phrase: notes.phrase,
      }),
    })
    .where(and(eq(nagiEmojis.uri, uri), undecidedSince(review)))
    .returning({ uri: nagiEmojis.uri });
  return rows.length ? "done" : "not-pending";
}
