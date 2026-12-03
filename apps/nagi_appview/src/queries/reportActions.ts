import { db, nagiOperatorActions, nagiReactions } from "@bsky-affirmative-bot/database";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";

/**
 * 通報の措置（nagi_client change add-report-actions）。
 * 通報した人にだけ対象を見えなくする「自分には表示しない」は、ミュートの種類（post・reaction・emoji）
 * として mutes.ts が扱う（MOD-06・API-18）。
 * - 運営の全体措置（API-19・API-20）: Discord の通報通知から運営が取る。BAN は持たない。
 */

export type OperatorTargetType = "post" | "reaction" | "emoji" | "emoji_author";
export type OperatorAction = "blur" | "hide" | "exclude";

/** 運営の全体ぼかしを PostView に載せるときのラベル。クライアントは理由を「運営の判断」として出す。 */
export const OPERATOR_BLUR_LABEL = "operator";

/** リアクションの措置の鍵。その人がその投稿に付けたリアクション（付け直しを含む）。 */
export const reactionKey = (reactorDid: string, subjectUri: string) =>
  `${reactorDid} ${subjectUri}`;

/** 通報の照合・送り手一覧には、運営が本人以外から隠した反応を出さない。 */
export const reportableReaction = sql`not exists (
  select 1 from nagi.operator_actions as operator_action
  where operator_action.target_type = 'reaction'
    and operator_action.action = 'hide'
    and operator_action.target_key = ${nagiReactions.did} || ' ' || ${nagiReactions.subjectUri}
)`;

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
  if (typeof targetType !== "string" || !Object.hasOwn(ALLOWED, targetType))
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
