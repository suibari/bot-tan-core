import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import type { EmojiExplanationText, EmojiExplanationVersions } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { suggestableEmoji } from "./emoji.js";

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
 *
 * 書けないまま絵文字ごとの検索の上限に達したもの（最終失敗、解説なし）も、同じ列に failed として残す。
 * 自動ではもう拾わず、運営が作り直しを選んだときだけ書き直す。
 */

export type ExplanationReviewStatus = "pending" | "rejected" | "regenerate" | "approved" | "failed";

export type ExplanationReview = {
  status: ExplanationReviewStatus;
  /** 止めた解説を書いた（failed は書けなかった）ときの画像の cid。 */
  cid: string;
  /** 短い版と長い版。どちらかが当たれば両方を止める。failed と、その作り直しには無い。 */
  short?: EmojiExplanationText;
  long?: EmojiExplanationText;
  /** 止めた理由、または書けなかった理由（運営向けの1行ずつ）。 */
  reasons: string[];
  /** 解説の根拠（explanation_sources と同じ形）。承認したら explanation_sources に移す。 */
  sources?: unknown;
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
  /** 作り直しで運営が書いた描写・使う場面（確かめてある）。解説を書く段にだけ使う。 */
  description?: string;
};

/** 作り直しに運営が添えるもの。どちらも任意。 */
export type RegenerationNotes = Pick<ExplanationReview, "hint" | "phrase" | "description">;

/** 1回の生成で使う Web 検索の最大の回数。 */
export const SEARCHES_PER_ATTEMPT = 2;
/** 絵文字ごとの検索の上限。何度書き直しても通らない絵文字に検索を使い続けない。 */
export const PER_EMOJI_SEARCHES = 6;
/** 作り直し1回で足す検索の上限。 */
export const REGENERATE_EXTRA_SEARCHES = SEARCHES_PER_ATTEMPT;

/** 記録の無い行（NULL）で `not` が NULL にならないよう、必ず真偽値にする。 */
const reviewedAs = (...statuses: ExplanationReviewStatus[]) => sql<boolean>`coalesce(
  ${nagiEmojis.explanationReview}->>'status' in (${sql.join(statuses.map((status) => sql`${status}`), sql`, `)})
  and ${nagiEmojis.explanationReview}->>'cid' = ${nagiEmojis.cid},
  false
)`;

/** ワーカーが拾わない条件：同じ cid の解説を確認待ち・却下にしているか、書けないまま打ち切った。 */
export const explanationOnHold = reviewedAs("pending", "rejected", "failed");

/** 作り直しなどで足した検索の上限。 */
export const extraSearchAllowance = sql<number>`coalesce((${nagiEmojis.explanationReview}->>'extraSearches')::int, 0)`;

/** もう1回分の検索が、絵文字ごとの上限に入らない（自動では書き直さない）。used は足し込む前の回数。 */
export const searchesExhausted = (used = 0) => sql<boolean>`(
  coalesce(${nagiEmojis.explanationSearches}, 0) + ${used}::int + ${SEARCHES_PER_ATTEMPT}::int
  > ${PER_EMOJI_SEARCHES}::int + ${extraSearchAllowance}
)`;

const DEFAULT_TOTAL_SEARCHES = 1_500;

export const positiveInt = (raw: string | undefined, fallback: number) => {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
};

/** 全体の検索の累計と上限。DB に数えるので、再起動しても、保存に至らなかった回も減らない。 */
export async function totalSearchBudget(): Promise<{ used: number; limit: number; exhausted: boolean }> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${nagiEmojis.explanationSearches}), 0)` })
    .from(nagiEmojis);
  const used = Number(row?.total ?? 0);
  const limit = positiveInt(process.env.NAGI_EMOJI_EXPLAIN_TOTAL_SEARCHES, DEFAULT_TOTAL_SEARCHES);
  return { used, limit, exhausted: used + SEARCHES_PER_ATTEMPT > limit };
}

/** 作り直しに使うヒントと正しい言葉。今の画像について作り直しを選んだときのものだけ。 */
export function regenerationNotes(review: unknown, cid: string): { regenerating: boolean } & RegenerationNotes {
  const value = review as ExplanationReview | null;
  if (value?.status !== "regenerate" || value.cid !== cid) return { regenerating: false };
  return {
    regenerating: true,
    ...(value.hint ? { hint: value.hint } : {}),
    ...(value.phrase ? { phrase: value.phrase } : {}),
    ...(value.description ? { description: value.description } : {}),
  };
}

/** 解説を確認待ちにする（公開しない）。画像が書いている間に差し替わっていたら書かない。 */
export async function holdExplanation(
  uri: string,
  review: Omit<ExplanationReview, "status" | "heldAt" | "extraSearches"> & EmojiExplanationVersions,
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
      ) || jsonb_strip_nulls(jsonb_build_object('hint', ${review.hint ?? null}::text, 'phrase', ${review.phrase ?? null}::text, 'description', ${review.description ?? null}::text))`,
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
  if (!review.short || !review.long) return "not-pending";
  const rows = await db
    .update(nagiEmojis)
    .set({
      explanationShortJa: review.short.ja,
      explanationShortEn: review.short.en,
      explanationLongJa: review.long.ja,
      explanationLongEn: review.long.en,
      explanationCid: review.cid,
      explanationSources: review.sources,
      // 書いた時刻は、承認した時刻ではなく生成した時刻（確認に回した heldAt、2026-12-22 オーナー決定）。
      explanationWrittenAt: new Date(review.heldAt),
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
        description: notes.description,
      }),
    })
    .where(and(eq(nagiEmojis.uri, uri), undecidedSince(review)))
    .returning({ uri: nagiEmojis.uri });
  return rows.length ? "done" : "not-pending";
}

/**
 * 書けなかった回を記録する。使った検索を足し、それで絵文字ごとの上限に達したら（もう自動では書き直さない）
 * failed にする。1つの UPDATE で行い、failed にしたときだけその記録を返す（通知はそれを受けて1回だけ送る）。
 * まだ書き直せる・画像が差し替わった・絵文字が消えた・公開か確認待ちまで済んでいる（その後の処理で失敗した）
 * なら undefined。
 */
export async function recordExplanationFailure(
  uri: string,
  failure: { cid: string; searches: number; reason: string } & RegenerationNotes,
): Promise<ExplanationReview | undefined> {
  const [row] = await db
    .update(nagiEmojis)
    .set({
      explanationSearches: sql`coalesce(${nagiEmojis.explanationSearches}, 0) + ${failure.searches}::int`,
      explanationReview: sql`case
        when ${nagiEmojis.cid} = ${failure.cid}
          and ${nagiEmojis.explanationCid} is distinct from ${nagiEmojis.cid}
          and not ${explanationOnHold}
          and ${searchesExhausted(failure.searches)}
        then jsonb_build_object(
          'status', 'failed',
          'cid', ${failure.cid}::text,
          'reasons', ${JSON.stringify([failure.reason])}::jsonb,
          'heldAt', now(),
          'extraSearches', ${extraSearchAllowance}
        ) || jsonb_strip_nulls(jsonb_build_object('hint', ${failure.hint ?? null}::text, 'phrase', ${failure.phrase ?? null}::text, 'description', ${failure.description ?? null}::text))
        else ${nagiEmojis.explanationReview}
      end`,
    })
    .where(eq(nagiEmojis.uri, uri))
    .returning({ review: nagiEmojis.explanationReview });
  const review = row?.review as ExplanationReview | null | undefined;
  return review?.status === "failed" && review.cid === failure.cid ? review : undefined;
}

/**
 * 検索の枠切れ（gateway の 429）で途中までになった回。使った検索は累計に数えるが、絵文字ごとの上限は
 * 同じだけ広げ、枠が戻ったら書き直せるようにする（枠切れを最終失敗にしない）。
 */
export async function recordInterruptedSearches(uri: string, searches: number): Promise<void> {
  await db
    .update(nagiEmojis)
    .set({
      explanationSearches: sql`coalesce(${nagiEmojis.explanationSearches}, 0) + ${searches}::int`,
      explanationReview: sql`coalesce(${nagiEmojis.explanationReview}, '{}'::jsonb)
        || jsonb_build_object('extraSearches', ${extraSearchAllowance} + ${searches}::int)`,
    })
    .where(eq(nagiEmojis.uri, uri));
}

/** 書ける絵文字（判定 allow）のうち、いまの画像の解説が無く、運営の確認（確認待ち・却下）にも無いもの。 */
const unexplained = and(
  suggestableEmoji,
  sql`${nagiEmojis.explanationCid} is distinct from ${nagiEmojis.cid}`,
  sql`not ${reviewedAs("pending", "rejected")}`,
);
/** 自動ではもう書かない。failed の記録が無い（記録を残す前に打ち切った）ものも含む。 */
const givenUp = sql<boolean>`(${reviewedAs("failed")} or ${searchesExhausted()})`;

export type UnexplainedEmoji = {
  uri: string;
  name: string;
  /** failed: 自動ではもう書かない。waiting: 順番待ち・再試行待ち。uncaptioned: 画像の読み取り待ち。 */
  state: "failed" | "waiting" | "uncaptioned";
  searches: number;
  /** failed の記録があるときだけ。 */
  failedAt?: string;
  reasons: string[];
} & RegenerationNotes;

/** 解説なしの一覧（運営用）。通知を送らずに打ち切ったものも、いまの状態から拾う。 */
export async function listUnexplainedEmojis(): Promise<UnexplainedEmoji[]> {
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      searchTextCid: nagiEmojis.searchTextCid,
      searches: nagiEmojis.explanationSearches,
      review: nagiEmojis.explanationReview,
      givenUp,
    })
    .from(nagiEmojis)
    .where(unexplained)
    .orderBy(asc(nagiEmojis.name), asc(nagiEmojis.uri));
  return rows.map(({ cid, searchTextCid, review: raw, givenUp: failed, ...row }) => {
    const review = raw as ExplanationReview | null;
    const recorded = review?.cid === cid ? review : undefined;
    return {
      ...row,
      state: failed ? "failed" : searchTextCid === cid ? "waiting" : "uncaptioned",
      reasons: recorded?.status === "failed" ? recorded.reasons : [],
      ...(recorded?.status === "failed" ? { failedAt: recorded.heldAt } : {}),
      ...(recorded?.hint ? { hint: recorded.hint } : {}),
      ...(recorded?.phrase ? { phrase: recorded.phrase } : {}),
      ...(recorded?.description ? { description: recorded.description } : {}),
    };
  });
}

/**
 * 解説なし（最終失敗）の作り直し。検索の上限に1回分を足し、次の tick 以降にワーカーがもう一度書く。
 * まだ自動で書き直す途中のものには効かない（not-pending）。1つの UPDATE で確かめるので、二度押しでも1回分だけ。
 */
export async function regenerateUnexplainedEmoji(uri: string, notes: RegenerationNotes = {}): Promise<ReviewOutcome> {
  const now = new Date().toISOString();
  const failed = reviewedAs("failed");
  const rows = await db
    .update(nagiEmojis)
    .set({
      // 通知のボタンの二度押しを「もう処理した」と見分けるため、failed の heldAt は残す。
      explanationReview: sql`jsonb_build_object(
        'status', 'regenerate',
        'cid', ${nagiEmojis.cid},
        'reasons', case when ${failed} then ${nagiEmojis.explanationReview}->'reasons' else '[]'::jsonb end,
        'heldAt', case when ${failed} then ${nagiEmojis.explanationReview}->>'heldAt' else ${now}::text end,
        'decidedAt', ${now}::text,
        'extraSearches', ${extraSearchAllowance} + ${REGENERATE_EXTRA_SEARCHES}::int
      ) || jsonb_strip_nulls(jsonb_build_object('hint', ${notes.hint ?? null}::text, 'phrase', ${notes.phrase ?? null}::text, 'description', ${notes.description ?? null}::text))`,
    })
    .where(and(eq(nagiEmojis.uri, uri), unexplained, givenUp))
    .returning({ uri: nagiEmojis.uri });
  if (rows.length) return "done";
  const [exists] = await db
    .select({ uri: nagiEmojis.uri })
    .from(nagiEmojis)
    .where(and(eq(nagiEmojis.uri, uri), suggestableEmoji));
  return exists ? "not-pending" : "not-found";
}

/**
 * 運営が前回書いた描写（Discord の作り直しの入力欄の初期値）。通知には中身を載せないので、ここから読む。
 * 利用者の報告は別の表にあり、混ざらない。画像が差し替わっていれば返さない。
 */
export async function previousDescription(uri: string, cid: string): Promise<string | undefined> {
  const [row] = await db
    .select({ review: nagiEmojis.explanationReview })
    .from(nagiEmojis)
    .where(and(eq(nagiEmojis.uri, uri), eq(nagiEmojis.cid, cid)));
  const review = row?.review as ExplanationReview | null | undefined;
  return review?.cid === cid ? review.description : undefined;
}
