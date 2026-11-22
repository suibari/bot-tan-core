import { and, eq, isNull, lte, ne, or } from "drizzle-orm";
import { bot_state, db, fedi_followers } from "./db.js";

export type FediFollower = typeof fedi_followers.$inferSelect;

/** フォローを返した相手を登録する。再フォローでは設定（頻度など）を引き継ぐ。 */
export async function upsertFediFollower(userId: string, acct: string): Promise<void> {
  await db
    .insert(fedi_followers)
    .values({ user_id: userId, acct })
    .onConflictDoUpdate({ target: fedi_followers.user_id, set: { acct } });
}

export async function deleteFediFollower(userId: string): Promise<void> {
  await db.delete(fedi_followers).where(eq(fedi_followers.user_id, userId));
}

export async function getFediFollower(userId: string): Promise<FediFollower | undefined> {
  const [row] = await db
    .select()
    .from(fedi_followers)
    .where(eq(fedi_followers.user_id, userId))
    .limit(1);
  return row;
}

export async function listFediFollowerIds(): Promise<string[]> {
  const rows = await db.select({ userId: fedi_followers.user_id }).from(fedi_followers);
  return rows.map((row) => row.userId);
}

/** 時刻で間隔を決める機能の列。定型文リプライ10分・占い8時間・性格分析6日 */
export type FediTimedColumn = "last_replied_at" | "last_fortune_at" | "last_analyze_at";

/**
 * 時刻で間隔を決める機能の枠を1つ取る。前回から `intervalMs` 以上たっていれば
 * 列を `now` に進めて true を返す。判定と更新を1文で行うので、同じ人の投稿が続けて
 * 届いても1件にしかならない。
 *
 * 日時は型付き演算子（lte）で比較する（AGENTS.md「Database timestamp parameters」）。
 */
export function buildClaimFediTimedSlotQuery(
  userId: string,
  column: FediTimedColumn,
  options: { now: Date; intervalMs: number },
) {
  const target = fedi_followers[column];
  const threshold = new Date(options.now.getTime() - options.intervalMs);
  return db
    .update(fedi_followers)
    .set({ [column]: options.now })
    .where(
      and(
        eq(fedi_followers.user_id, userId),
        or(isNull(target), lte(target, threshold)),
      ),
    )
    .returning({ userId: fedi_followers.user_id });
}

export async function claimFediTimedSlot(
  userId: string,
  column: FediTimedColumn,
  options: { now: Date; intervalMs: number },
): Promise<boolean> {
  const rows = await buildClaimFediTimedSlotQuery(userId, column, options);
  return rows.length > 0;
}

/**
 * 取った枠を戻す（生成や投稿に失敗したとき）。`claimedAt` で取った枠のままのときだけ消すので、
 * 間に別の成功が挟まっていたらそちらは残る。
 */
export async function releaseFediTimedSlot(
  userId: string,
  column: FediTimedColumn,
  claimedAt: Date,
): Promise<void> {
  const target = fedi_followers[column];
  await db
    .update(fedi_followers)
    .set({ [column]: null })
    .where(and(eq(fedi_followers.user_id, userId), eq(target, claimedAt)));
}

/** 定型文リプライの枠（1人10分に1回） */
export function buildClaimFediReplySlotQuery(
  userId: string,
  options: { now: Date; intervalMs: number },
) {
  return buildClaimFediTimedSlotQuery(userId, "last_replied_at", options);
}

export async function claimFediReplySlot(
  userId: string,
  options: { now: Date; intervalMs: number },
): Promise<boolean> {
  return claimFediTimedSlot(userId, "last_replied_at", options);
}

export async function setFediReplyFrequency(userId: string, frequency: number): Promise<void> {
  if (!Number.isInteger(frequency) || frequency < 0 || frequency > 100) {
    throw new RangeError(`reply frequency must be an integer 0-100: ${frequency}`);
  }
  await db
    .update(fedi_followers)
    .set({ reply_freq: frequency })
    .where(eq(fedi_followers.user_id, userId));
}

/**
 * 定期ポストへの返答を1人1回に絞るための枠取り。`column` の値が `noteId` でなければ
 * `noteId` に書き換えて true を返す。同じノートへの返信が続けて届いても返答は1件になる。
 * 生成や投稿に失敗したら `releaseFediScheduledReply` で戻す。
 */
export type FediScheduledReplyColumn = "question_note_id" | "last_whimsical_note_id";

export async function claimFediScheduledReply(
  userId: string,
  column: FediScheduledReplyColumn,
  noteId: string,
): Promise<boolean> {
  const target = fedi_followers[column];
  const rows = await db
    .update(fedi_followers)
    .set({ [column]: noteId })
    .where(and(eq(fedi_followers.user_id, userId), or(isNull(target), ne(target, noteId))))
    .returning({ userId: fedi_followers.user_id });
  return rows.length > 0;
}

export async function releaseFediScheduledReply(
  userId: string,
  column: FediScheduledReplyColumn,
  noteId: string,
): Promise<void> {
  const target = fedi_followers[column];
  await db
    .update(fedi_followers)
    .set({ [column]: null })
    .where(and(eq(fedi_followers.user_id, userId), eq(target, noteId)));
}

/**
 * Fediverse の定期ポストの状態。Bluesky の `question_post_uri` / `whimsical_post_roots` /
 * `scheduled_post_context` とは別のキーに置く（どちらか片方だけ投稿に成功しても混ざらない）。
 * テーマも一緒に持つのは、Bluesky への投稿が失敗した日に古いテーマで答えないため。
 */
const FEDI_QUESTION_STATE_KEY = "fedi_question_state";
const FEDI_SCHEDULED_POST_KEY = "fedi_scheduled_post_context";

export interface FediQuestionState {
  noteId: string;
  theme: string;
}

export interface FediScheduledPostContext {
  noteId: string;
  text: string;
  linkTitle?: string;
}

async function readBotState(key: string): Promise<unknown> {
  const [row] = await db.select().from(bot_state).where(eq(bot_state.key, key)).limit(1);
  if (!row) return null;
  if (typeof row.value !== "string") return row.value;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

async function writeBotState(key: string, value: unknown) {
  await db
    .insert(bot_state)
    .values({ key, value })
    .onConflictDoUpdate({ target: bot_state.key, set: { value, updated_at: new Date() } });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export async function setFediQuestionState(state: FediQuestionState): Promise<void> {
  await writeBotState(FEDI_QUESTION_STATE_KEY, state);
}

export async function getFediQuestionState(): Promise<FediQuestionState | undefined> {
  const value = await readBotState(FEDI_QUESTION_STATE_KEY);
  if (!isRecord(value) || typeof value.noteId !== "string" || typeof value.theme !== "string") {
    return undefined;
  }
  return { noteId: value.noteId, theme: value.theme };
}

export async function setFediScheduledPostContext(context: FediScheduledPostContext): Promise<void> {
  await writeBotState(FEDI_SCHEDULED_POST_KEY, context);
}

export async function getFediScheduledPostContext(): Promise<FediScheduledPostContext | undefined> {
  const value = await readBotState(FEDI_SCHEDULED_POST_KEY);
  if (!isRecord(value) || typeof value.noteId !== "string" || typeof value.text !== "string") {
    return undefined;
  }
  return {
    noteId: value.noteId,
    text: value.text,
    ...(typeof value.linkTitle === "string" && value.linkTitle ? { linkTitle: value.linkTitle } : {}),
  };
}
