import { db, nagiPosts } from "@bsky-affirmative-bot/database";
import { eq } from "drizzle-orm";

/**
 * AppView から見た投稿のモデレーション状態。
 *
 *  - "visible": 取り込み済みで、自動判定も済み（または対象外）で、落とされていない
 *  - "removed": 取り込み済みで、モデレーション・削除で落とされた
 *  - "pending": まだ判定できない。AppView に行が無い（取り込み前）か、判定待ち（moderation_version が null）
 *
 * 行が無いことを「削除されていない」と読んではいけない。Jetstream の受信直後は
 * AppView の取り込みとモデレーション判定より先に動くことがあり（#286）、その時点では
 * 後で非表示になる投稿も行が無いだけに見える。
 */
export type NagiModerationState = "visible" | "removed" | "pending";

export async function nagiPostModerationState(uri: string): Promise<NagiModerationState> {
  const [indexed] = await db
    .select({ deletedAt: nagiPosts.deletedAt, moderationVersion: nagiPosts.moderationVersion })
    .from(nagiPosts)
    .where(eq(nagiPosts.uri, uri))
    .limit(1);
  return moderationStateOf(indexed);
}

/** 行から状態を決める（DB を通さずに確かめるため分けている）。 */
export function moderationStateOf(
  row: { deletedAt: Date | null; moderationVersion: string | null } | undefined,
): NagiModerationState {
  if (!row) return "pending";
  if (row.deletedAt) return "removed";
  return row.moderationVersion === null ? "pending" : "visible";
}
