import { nagiPosts } from "@bsky-affirmative-bot/database";
import { sql, type SQL } from "drizzle-orm";
import { ADULT_LABELS } from "../services/moderation/index.js";
import { listVisibility } from "./listVisibility.js";

/**
 * 投稿の本文を個別に返す経路用。本人のこっそりを含めるが、ルート未解決の返信は隠す。
 * リスト限定は読める人（FEED-21）にだけ通す。閲覧者が居なければ出さない。
 */
export function searchPostVisibility(viewerDid?: string): SQL {
  return sql`(${kossoriThreadVisibility(viewerDid)} and ${listVisibility(viewerDid)})`;
}

/** スレッドルートが所有するこっそりの判定だけ。リスト限定は呼び出し側で別に絞る。 */
export function kossoriThreadVisibility(viewerDid?: string): SQL {
  const rootVisible = viewerDid
    ? sql`(not ${nagiPosts.kossori} or ${nagiPosts.did} = ${viewerDid})`
    : sql`not ${nagiPosts.kossori}`;
  const threadVisible = viewerDid
    ? sql`(not thread_root.kossori or thread_root.did = ${viewerDid})`
    : sql`not thread_root.kossori`;
  return sql`
    case
      when ${nagiPosts.replyRootUri} is null then ${rootVisible}
      else coalesce((
        select ${threadVisible}
        from nagi.posts as thread_root
        where thread_root.uri = ${nagiPosts.replyRootUri}
          and thread_root.deleted_at is null
      ), false)
    end
  `;
}

/**
 * 未成年ビューアに成人向けコンテンツを渡さないためのフィルタ。
 *
 * クライアント設定（warn/hide/ignore）とは別物で、これはサーバ側の強制。未成年は
 * 設定で解除できない。判定待ち（moderation_version IS NULL）も落とすのは、判定が
 * 非同期になったことで生じる数秒の露出窓を、守るべき相手にだけ閉じるため。
 * 18歳の誕生日を過ぎれば getAgeAssurance が成人を返すので自動的に外れる。
 */
export function adultContentVisibility(isAdult: boolean): SQL[] {
  if (isAdult) return [];
  return [
    sql`${nagiPosts.moderationVersion} is not null`,
    sql`not (${nagiPosts.moderationLabels} && ${ADULT_LABELS_ARRAY})`,
    sql`not (${nagiPosts.selfLabels} && ${ADULT_LABELS_ARRAY})`,
  ];
}

/** 上の式で使う text[] リテラル。ニュース側（positiveNews.ts）も同じ配列を使う。 */
export const ADULT_LABELS_ARRAY = sql`${sql.raw(
  `array[${ADULT_LABELS.map((label) => `'${label}'`).join(",")}]::text[]`,
)}`;

/**
 * 運営が全体非表示にした投稿を、作者本人以外の一覧から除く（API-19）。
 * 一覧からは消し、スレッドでは表示対象外の印として残す（timeline の hydrate が扱う）。
 */
export function operatorVisibility(viewerDid?: string): SQL {
  return sql`(${viewerDid ? sql`${nagiPosts.did} = ${viewerDid} or ` : sql``}not exists (
    select 1 from nagi.operator_actions as operator_action
    where operator_action.target_type = 'post'
      and operator_action.action = 'hide'
      and operator_action.target_key = ${nagiPosts.uri}
  ))`;
}
