import {
  acceptBusinessCardCandidate,
  businessCardCandidateReasonUri,
  db,
  getBusinessCardCandidate,
  nagiNotifications,
  type BusinessCardCandidateRow,
} from "@bsky-affirmative-bot/database";
import type {
  BusinessCardCandidateText,
  BusinessCardCandidateView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";

/**
 * 名刺の候補（#406）の受け渡し。判定と書き込みは database の businessCard.ts にある。
 * 新しい XRPC は足さず、getPreferences / putPreferences / getNotifications に載せる
 * （新しいメソッドは permission set の再公開と全員の再同意が要るため）。
 */

const text = (
  comment: string,
  tagline: string | null,
  tags: string[] | null,
): BusinessCardCandidateText => ({
  comment,
  ...(tagline ? { tagline } : {}),
  tags: tags ?? [],
});

export function businessCardCandidateView(row: BusinessCardCandidateRow): BusinessCardCandidateView {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    ja: text(row.analysisJa, row.taglineJa, row.tagsJa),
    en: text(row.analysisEn, row.taglineEn, row.tagsEn),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** putPreferences の acceptBusinessCardCandidate を検める。 */
export function parseAcceptBusinessCardCandidate(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string" || !UUID.test(input))
    throw new ApiError(400, "invalid_request", "Invalid acceptBusinessCardCandidate");
  return input.toLowerCase();
}

/** 「これにする」。見ていた候補が置き換わっていたら 409 で、何も書かない。 */
export async function acceptBusinessCard(did: string, candidateId: string, now: Date = new Date()) {
  const result = await acceptBusinessCardCandidate(did, candidateId, now);
  if (result === "replaced")
    throw new ApiError(
      409,
      "card_candidate_replaced",
      "The business card candidate was replaced or withdrawn",
    );
}

/**
 * 候補ができたことの通知を作る（内部エンドポイントから）。いまの候補と id が合うときだけ。
 * Push は送らない（2026-12-23 オーナー決定）。通知欄に出すかは名刺（analysis）の設定に従う。
 */
export async function createBusinessCardCandidateNotification(
  did: string,
  candidateId: string,
): Promise<{ created: boolean; notificationId?: string }> {
  const candidate = await getBusinessCardCandidate(did);
  // 作っているあいだに選ばれた・置き換わった・名刺を止めた。古い候補の通知は作らない。
  if (candidate?.id !== candidateId) return { created: false };
  const [inserted] = await db
    .insert(nagiNotifications)
    .values({
      recipientDid: did,
      type: "cardCandidate",
      actorDid: config.botDid,
      subjectUri: `at://${did}`,
      reasonUri: businessCardCandidateReasonUri(did, candidateId),
    })
    .onConflictDoNothing()
    .returning({ id: nagiNotifications.id });
  return inserted ? { created: true, notificationId: inserted.id } : { created: false };
}
