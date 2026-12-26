import {
  client,
  db,
  nagiIndexerRequests,
} from "@bsky-affirmative-bot/database";
import { and, eq, lte } from "drizzle-orm";

/**
 * API プロセスから indexer への依頼（#274）。
 *
 * 依頼の正本は `nagi.indexer_requests` の行で、indexer が止まっていても残る。
 * 起床の合図（NOTIFY）は届かなくてもよい。indexer は短い間隔で表も見に行くので、
 * 合図が落ちても数秒遅れるだけで、依頼そのものは失われない。
 */
export type IndexerRequestKind = "reconcile" | "client_rebuild" | "actor_apps";

/** モデレーションの判定待ちが増えたことを indexer に知らせる NOTIFY のチャンネル。 */
export const MODERATION_WAKE_CHANNEL = "nagi_moderation_wake";

/** 依頼を積む。同じ (kind, subject) は1行にまとめ、時刻と payload を新しくする。 */
export async function enqueueIndexerRequest(
  kind: IndexerRequestKind,
  subject: string,
  payload?: string,
): Promise<void> {
  const now = new Date();
  await db
    .insert(nagiIndexerRequests)
    .values({ kind, subject, payload: payload ?? null, requestedAt: now })
    .onConflictDoUpdate({
      target: [nagiIndexerRequests.kind, nagiIndexerRequests.subject],
      set: { payload: payload ?? null, requestedAt: now },
    });
}

/** 積まれている依頼を見る（消さない）。照合は済んでから completeIndexerRequest で消す。 */
export async function listIndexerRequests(
  kind: IndexerRequestKind,
): Promise<Array<{ subject: string; payload: string | null }>> {
  return db
    .select({
      subject: nagiIndexerRequests.subject,
      payload: nagiIndexerRequests.payload,
    })
    .from(nagiIndexerRequests)
    .where(eq(nagiIndexerRequests.kind, kind));
}

/**
 * 依頼を消す。`before` より後に積み直された依頼は残す（処理中に来た依頼を取りこぼさない）。
 */
export async function completeIndexerRequest(
  kind: IndexerRequestKind,
  subject: string,
  before: Date,
): Promise<void> {
  await db
    .delete(nagiIndexerRequests)
    .where(
      and(
        eq(nagiIndexerRequests.kind, kind),
        eq(nagiIndexerRequests.subject, subject),
        lte(nagiIndexerRequests.requestedAt, before),
      ),
    );
}

/** 依頼を取り出す（拾った時点で消す）。 */
export async function takeIndexerRequests(
  kind: IndexerRequestKind,
): Promise<Array<{ subject: string; payload: string | null }>> {
  return db
    .delete(nagiIndexerRequests)
    .where(eq(nagiIndexerRequests.kind, kind))
    .returning({
      subject: nagiIndexerRequests.subject,
      payload: nagiIndexerRequests.payload,
    });
}

/** 合図だけを送る。落ちても表やポーリングで拾えるものにだけ使う。 */
export async function notifyIndexer(channel: string): Promise<void> {
  await client.notify(channel, "");
}

/** 合図を待ち受ける。戻り値で待ち受けをやめる。 */
export async function listenIndexer(
  channel: string,
  onNotify: () => void,
): Promise<() => Promise<void>> {
  const { unlisten } = await client.listen(channel, () => onNotify());
  return unlisten;
}
