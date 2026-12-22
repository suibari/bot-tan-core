import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM } from "@bsky-affirmative-bot/nagi-lexicon";
import { eq } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import {
  dismissExplanationReports,
  parseExplanationDescription,
  parseExplanationHint,
  parseExplanationPhrase,
  regenerateReportedExplanation,
  withdrawReportedExplanation,
} from "./emojiExplanationReports.js";
import {
  approveHeldExplanation,
  regenerateHeldExplanation,
  regenerateUnexplainedEmoji,
  rejectHeldExplanation,
  type ExplanationReview,
} from "./emojiExplanationReview.js";
import { explanationFailureVersion, explanationVersion } from "./emojiExplanationVersion.js";

/**
 * Discord の通知のボタンから、絵文字の解説の確認・報告を処理する（nagi_client #480）。
 * 中身は運営コマンド（scripts/emojiExplanationReview.ts）と同じ関数で、違うのは「通知に載せた文」に
 * だけ効かせること。解説は同じ画像（cid）のまま書き直されるので、古い通知のボタンが新しい解説を
 * 取り下げたり公開したりしないよう、文のハッシュ（version）で確かめる。
 */
export const EXPLANATION_ACTIONS = ["approve", "reject", "dismiss", "withdraw", "regenerate"] as const;
export type ExplanationAction = (typeof EXPLANATION_ACTIONS)[number];

/** already: もう決めてある。stale: 通知の後で画像か解説が変わった。not-found: 絵文字・公開中の解説が無い。 */
export type ExplanationActionStatus = "done" | "already" | "stale" | "not-found";

export type ExplanationActionInput = {
  uri: string;
  cid: string;
  version: string;
  action: ExplanationAction;
  actor: string;
  hint?: string;
  /** 作り直しで運営が書いた正しい言葉。 */
  phrase?: string;
  /** 作り直しで運営が書いた描写・使う場面。 */
  description?: string;
};

export function parseExplanationActionInput(body: unknown): ExplanationActionInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const invalid = (message: string) => new ApiError(400, "invalid_request", message);
  const { uri, cid, version, action, actor } = value;
  if (typeof uri !== "string" || !/^at:\/\/did:[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(uri) || uri.split("/")[3] !== BLUEMOJI_ITEM)
    throw invalid("uri must be a Bluemoji URI");
  if (typeof cid !== "string" || !cid) throw invalid("cid is required");
  if (typeof version !== "string" || !version) throw invalid("version is required");
  if (!EXPLANATION_ACTIONS.includes(action as ExplanationAction)) throw invalid("action is invalid");
  if (typeof actor !== "string" || !actor) throw invalid("actor is required");
  const hint = parseExplanationHint(value.hint);
  const phrase = parseExplanationPhrase(value.phrase);
  const description = parseExplanationDescription(value.description);
  return {
    uri,
    cid,
    version,
    action: action as ExplanationAction,
    actor,
    ...(hint ? { hint } : {}),
    ...(phrase ? { phrase } : {}),
    ...(description ? { description } : {}),
  };
}

/** 止めた解説は文、解説なし（最終失敗）とその作り直しは失敗の記録で見分ける。 */
const reviewVersion = ({ short, long, cid, heldAt }: ExplanationReview) =>
  short && long ? explanationVersion({ short, long }) : explanationFailureVersion({ cid, heldAt });

/** 通知に載せた解説が、いまどの状態か。 */
async function currentState(input: ExplanationActionInput) {
  const [row] = await db
    .select({
      cid: nagiEmojis.cid,
      explanationCid: nagiEmojis.explanationCid,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      review: nagiEmojis.explanationReview,
    })
    .from(nagiEmojis)
    .where(eq(nagiEmojis.uri, input.uri));
  if (!row) return "not-found" as const;
  if (row.cid !== input.cid) return "stale" as const;
  if (
    row.explanationCid === row.cid &&
    row.shortJa && row.shortEn && row.longJa && row.longEn &&
    explanationVersion({
      short: { ja: row.shortJa, en: row.shortEn },
      long: { ja: row.longJa, en: row.longEn },
    }) === input.version
  )
    return "published" as const;
  const review = row.review as ExplanationReview | null;
  if (!review || review.cid !== input.cid || reviewVersion(review) !== input.version) return "stale" as const;
  if (review.status === "pending" || review.status === "rejected" || review.status === "failed") return review.status;
  return "decided" as const;
}

export async function applyExplanationAction(input: ExplanationActionInput): Promise<ExplanationActionStatus> {
  const { uri, action, hint, phrase, description } = input;
  const state = await currentState(input);
  if (state === "not-found" || state === "stale") return state;
  if (state === "published") {
    if (action === "dismiss") return dismissExplanationReports(uri);
    if (action === "withdraw") return withdrawReportedExplanation(uri);
    if (action === "regenerate") return regenerateReportedExplanation(uri, { hint, phrase, description });
    return "already";
  }
  let outcome: "done" | "not-found" | "not-pending" | "stale" | undefined;
  if (action === "regenerate" && state === "failed") outcome = await regenerateUnexplainedEmoji(uri, { hint, phrase, description });
  else if (action === "regenerate" && state !== "decided") outcome = await regenerateHeldExplanation(uri, { hint, phrase, description });
  else if (action === "approve" && state === "pending") outcome = await approveHeldExplanation(uri);
  else if (action === "reject" && state === "pending") outcome = await rejectHeldExplanation(uri);
  return outcome === undefined || outcome === "not-pending" ? "already" : outcome;
}
