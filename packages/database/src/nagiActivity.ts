import { and, eq, exists, gte, sql, type AnyColumn, type SQL, type SQLWrapper } from "drizzle-orm";
import { db } from "./db.js";
import { nagiPosts, nagiReactions } from "./nagiSchema.js";

/**
 * 「直近に活動した Nagi の利用者」の期間。暦の1ヶ月（PostgreSQL の interval '1 month'）。
 *
 * 外部への取得や LLM を、離脱した人にまで回し続けないための足切りに使う。
 * テーマ抽出・ニュース突合（#408）、プロフィールのアプリ判定の定期巡回（#411）、
 * 絵文字（Bluemoji）の取り込み（#426）が同じ定義を引く。
 * 経路ごとに期間を持たないこと。
 */
export const NAGI_ACTIVITY_WINDOW = "1 month";

/** 活動とみなす最も古い時刻。now を渡さなければ DB の now() を基準にする。 */
export function nagiActivityCutoff(now?: Date): SQL {
  const window = sql.raw(`interval '${NAGI_ACTIVITY_WINDOW}'`);
  // Date を直に補間すると postgres.js が送信時に落ちるので、ISO 文字列にして型を明示する。
  return now
    ? sql`(${now.toISOString()}::timestamptz - ${window})`
    : sql`(now() - ${window})`;
}

/**
 * did の人が、直近 NAGI_ACTIVITY_WINDOW 以内に投稿（こっそり・返信・削除済みも含む）または
 * リアクションしたか。相関サブクエリとして where に入れる。
 *
 * 活動の有無だけを見るので、投稿の中身や公開範囲は問わない。時刻は取り込んだ時刻と
 * レコードの createdAt の両方が期間内であることを求める。片方だけだと、後から照合で取り込んだ
 * 古い投稿や、createdAt を未来にした投稿で、いつまでも対象に残る。
 * 投稿側は nagi_posts_actor_idx (did, indexed_at) に乗る。
 *
 * @param did 外側のクエリの DID（列、または raw SQL の `a.did` など）。
 * @param now 基準時刻。省略時は DB の now()。
 */
export function nagiRecentlyActive(did: AnyColumn | SQLWrapper, now?: Date): SQL {
  const cutoff = nagiActivityCutoff(now);
  return sql`(${exists(
    db
      .select({ one: sql`1` })
      .from(nagiPosts)
      .where(
        and(
          eq(nagiPosts.did, did),
          gte(nagiPosts.indexedAt, cutoff),
          gte(nagiPosts.recordCreatedAt, cutoff),
        ),
      ),
  )} or ${exists(
    db
      .select({ one: sql`1` })
      .from(nagiReactions)
      .where(
        and(
          eq(nagiReactions.did, did),
          gte(nagiReactions.indexedAt, cutoff),
          gte(nagiReactions.createdAt, cutoff),
        ),
      ),
  )})`;
}
