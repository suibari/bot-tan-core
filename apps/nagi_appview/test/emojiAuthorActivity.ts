import type { Sql } from "postgres";

/**
 * 絵文字の一覧（listedEmoji、#426）は、作者が直近 NAGI_ACTIVITY_WINDOW 以内に投稿かリアクションを
 * していることを求める。表を手で作るテストで、フィクスチャの作者を「活動している人」にする。
 *
 * 表は nagi.posts と nagi.reactions が要る（nagiRecentlyActive が両方を見る）。主キーや NOT NULL を
 * 付けずに作るテストもあるので、on conflict は使わず、無ければ足す形にする。
 * 活動が戻ったことを試すときは、rkey を変えて新しい投稿として足す。
 */
export async function markAuthorActive(client: Sql, did: string, rkey = "activity"): Promise<void> {
  const uri = `at://${did}/com.suibari.nagi.post/${rkey}`;
  const time = new Date().toISOString();
  await client`insert into nagi.posts (uri, cid, rkey, did, text, record_created_at, indexed_at)
    select ${uri}, 'activitycid', ${rkey}, ${did}, '', ${time}::timestamptz, ${time}::timestamptz
    where not exists (select 1 from nagi.posts where uri = ${uri})`;
}

/** markAuthorActive で足した活動を、期間の外（2ヶ月前）へ動かす。 */
export async function markAuthorInactive(client: Sql, did: string): Promise<void> {
  await client`update nagi.posts
    set record_created_at = now() - interval '2 months', indexed_at = now() - interval '2 months'
    where did = ${did}`;
  await client`update nagi.reactions
    set created_at = now() - interval '2 months', indexed_at = now() - interval '2 months'
    where did = ${did}`;
}
