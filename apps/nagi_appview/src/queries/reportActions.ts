import {
  db,
  nagiOperatorActions,
  nagiReportHides,
} from "@bsky-affirmative-bot/database";
import { and, desc, eq, inArray } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";

/**
 * 通報の措置（nagi_client change add-report-actions）。
 * - 本人の非表示（MOD-06・API-18）: 通報した人にだけ対象を見えなくする。ミュートと同じく非公開。
 * - 運営の全体措置（API-19・API-20）: Discord の通報通知から運営が取る。BAN は持たない。
 */

export type ReportHideType = "post" | "reaction" | "emoji";
export type OperatorTargetType = "post" | "reaction" | "emoji" | "emoji_author";
export type OperatorAction = "blur" | "hide" | "exclude";

/** 運営の全体ぼかしを PostView に載せるときのラベル。クライアントは理由を「運営の判断」として出す。 */
export const OPERATOR_BLUR_LABEL = "operator";

/** リアクションの措置の鍵。その人がその投稿に付けたリアクション（付け直しを含む）。 */
export const reactionKey = (reactorDid: string, subjectUri: string) =>
  `${reactorDid} ${subjectUri}`;

export type ReportHideSet = {
  posts: string[];
  /** reactionKey の配列。 */
  reactions: string[];
  emojis: string[];
};
export const EMPTY_REPORT_HIDES: ReportHideSet = { posts: [], reactions: [], emojis: [] };

/** 本人の非表示。除外の条件にだけ使い、本人以外の応答に含めないこと。 */
export async function loadReportHides(viewerDid?: string): Promise<ReportHideSet> {
  if (!viewerDid) return EMPTY_REPORT_HIDES;
  const rows = await db
    .select({
      subjectType: nagiReportHides.subjectType,
      subject: nagiReportHides.subject,
      reactorDid: nagiReportHides.reactorDid,
    })
    .from(nagiReportHides)
    .where(eq(nagiReportHides.ownerDid, viewerDid));
  if (!rows.length) return EMPTY_REPORT_HIDES;
  return {
    posts: rows.flatMap((r) => (r.subjectType === "post" ? [r.subject] : [])),
    reactions: rows.flatMap((r) =>
      r.subjectType === "reaction" ? [reactionKey(r.reactorDid, r.subject)] : [],
    ),
    emojis: rows.flatMap((r) => (r.subjectType === "emoji" ? [r.subject] : [])),
  };
}

export type ReportHideInput =
  | { subjectType: "post"; subject: string }
  | { subjectType: "reaction"; subject: string; reactorDid: string }
  | { subjectType: "emoji"; subject: string };

export async function saveReportHide(ownerDid: string, input: ReportHideInput) {
  await db
    .insert(nagiReportHides)
    .values({
      ownerDid,
      subjectType: input.subjectType,
      subject: input.subject,
      reactorDid: input.subjectType === "reaction" ? input.reactorDid : "",
    })
    .onConflictDoNothing();
}

export function parseReportHideInput(body: unknown): ReportHideInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const { subjectType, subject, reactorDid } = value;
  if (typeof subject !== "string" || !subject.startsWith("at://") || subject.length > 2048)
    throw new ApiError(400, "invalid_request", "subject must be an AT-URI");
  if (subjectType === "post" || subjectType === "emoji") return { subjectType, subject };
  if (subjectType === "reaction") {
    if (typeof reactorDid !== "string" || !/^did:[a-z]+:\S+$/.test(reactorDid))
      throw new ApiError(400, "invalid_request", "reactorDid must be a DID");
    return { subjectType, subject, reactorDid };
  }
  throw new ApiError(400, "invalid_request", "subjectType is invalid");
}

/** 本人の非表示の解除。冪等。 */
export async function deleteReportHide(ownerDid: string, body: unknown) {
  const input = parseReportHideInput(body);
  await db
    .delete(nagiReportHides)
    .where(
      and(
        eq(nagiReportHides.ownerDid, ownerDid),
        eq(nagiReportHides.subjectType, input.subjectType),
        eq(nagiReportHides.subject, input.subject),
        eq(nagiReportHides.reactorDid, input.subjectType === "reaction" ? input.reactorDid : ""),
      ),
    );
  return {};
}

/** 本人の非表示の一覧（設定画面）。認証した本人の分しか組み立てないこと。 */
export async function listReportHides(ownerDid: string) {
  return db
    .select({
      subjectType: nagiReportHides.subjectType,
      subject: nagiReportHides.subject,
      reactorDid: nagiReportHides.reactorDid,
      createdAt: nagiReportHides.createdAt,
    })
    .from(nagiReportHides)
    .where(eq(nagiReportHides.ownerDid, ownerDid))
    .orderBy(desc(nagiReportHides.createdAt));
}

/** 指定した鍵のうち、運営の措置があるものと、その措置。 */
export async function operatorActionsFor(
  targetType: OperatorTargetType,
  keys: readonly string[],
): Promise<Map<string, OperatorAction>> {
  const unique = [...new Set(keys)];
  if (!unique.length) return new Map();
  const rows = await db
    .select({ key: nagiOperatorActions.targetKey, action: nagiOperatorActions.action })
    .from(nagiOperatorActions)
    .where(
      and(
        eq(nagiOperatorActions.targetType, targetType),
        inArray(nagiOperatorActions.targetKey, unique),
      ),
    );
  return new Map(rows.map((r) => [r.key, r.action as OperatorAction]));
}

const ALLOWED: Record<OperatorTargetType, OperatorAction[]> = {
  post: ["blur", "hide"],
  reaction: ["hide"],
  emoji: ["hide"],
  emoji_author: ["exclude"],
};

export type OperatorActionInput = {
  targetType: OperatorTargetType;
  targetKey: string;
  action: OperatorAction;
  actor: string;
};

export function parseOperatorActionInput(body: unknown): OperatorActionInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const { targetType, targetKey, action, actor } = value;
  if (typeof targetType !== "string" || !(targetType in ALLOWED))
    throw new ApiError(400, "invalid_request", "targetType is invalid");
  const type = targetType as OperatorTargetType;
  if (typeof action !== "string" || !ALLOWED[type].includes(action as OperatorAction))
    throw new ApiError(400, "invalid_request", "action is invalid for the target");
  if (typeof targetKey !== "string" || !targetKey || targetKey.length > 4096)
    throw new ApiError(400, "invalid_request", "targetKey is required");
  if (typeof actor !== "string" || !actor)
    throw new ApiError(400, "invalid_request", "actor is required");
  return { targetType: type, targetKey, action: action as OperatorAction, actor };
}

/** 措置を記録する。同じ対象への措置は新しいもので置き換える（ぼかし→非表示など）。 */
export async function recordOperatorAction(input: OperatorActionInput) {
  await db
    .insert(nagiOperatorActions)
    .values(input)
    .onConflictDoUpdate({
      target: [nagiOperatorActions.targetType, nagiOperatorActions.targetKey],
      set: { action: input.action, actor: input.actor, createdAt: new Date() },
    });
}

/** 措置を元に戻す。戻した行があれば true。 */
export async function revertOperatorAction(targetType: OperatorTargetType, targetKey: string) {
  const deleted = await db
    .delete(nagiOperatorActions)
    .where(
      and(
        eq(nagiOperatorActions.targetType, targetType),
        eq(nagiOperatorActions.targetKey, targetKey),
      ),
    )
    .returning({ key: nagiOperatorActions.targetKey });
  return deleted.length > 0;
}

export async function listOperatorActions() {
  return db
    .select()
    .from(nagiOperatorActions)
    .orderBy(desc(nagiOperatorActions.createdAt));
}
