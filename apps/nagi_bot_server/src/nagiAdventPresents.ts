import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  db,
  nagiActors,
  nagiAdventOrnaments,
  nagiProfiles,
} from "@bsky-affirmative-bot/database";
import {
  generateAdventPresent,
  type AdventPresentPostView,
} from "@bsky-affirmative-bot/bot-brain";
import {
  adventOrnamentsPeriod,
  adventOrnamentsSyncFrom,
} from "@bsky-affirmative-bot/shared-configs";

/** 1回の tick で書く人数。生成は1人1〜3回なので、Ollama を長く塞がない数にする。 */
export const ADVENT_PRESENTS_PER_TICK = 3;
/** 材料にする投稿の数と、1件の長さ。 */
export const ADVENT_PRESENT_POSTS = 8;
export const ADVENT_PRESENT_POST_TEXT_LIMIT = 200;
/** 生成が例外で終わったときにやり直す回数。超えたら定型文にする。 */
export const ADVENT_PRESENT_MAX_ATTEMPTS = 3;

type Writer = typeof generateAdventPresent;

/** プレゼントの文面を書く時間帯か。取り込みの始まり（24日 23:00）から。終わりはワーカーが決める。 */
export function isAdventPresentWriteTime(year: number, now: Date): boolean {
  return now.getTime() >= adventOrnamentsSyncFrom(year).getTime();
}

type MaterialRow = { text: string; created_at: string | Date };

const jstDate = (value: string | Date) =>
  new Date(new Date(value).getTime() + 9 * 60 * 60_000).toISOString().slice(0, 10);

/**
 * プレゼントカードの材料（nagi_client SEASON-23）。その年の 12/1 0:00（JST）から now までに
 * 作られて取り込まれた本人の公開投稿だけ。除外は日ごとのカードの候補（loadAdventCandidates）にそろえる:
 * こっそり・こっそりスレッドへの返信・他人への返信・削除済み・判定待ち・ラベル・セルフラベル・
 * 運営の措置・CW・ブログ記事。リアクションはここでは読まない。
 * 気分の高い順・新しい順に ADVENT_PRESENT_POSTS 件まで。
 */
export async function loadAdventPresentMaterial(
  year: number,
  did: string,
  now = new Date(),
): Promise<AdventPresentPostView[]> {
  const { from, until } = adventOrnamentsPeriod(year);
  // AGENTS.md: raw sql に Date を直接補間しない。ISO 文字列＋明示キャスト。
  const since = from.toISOString();
  const before = new Date(Math.min(now.getTime(), until.getTime())).toISOString();
  const indexedBefore = now.toISOString();
  const rows = await db.execute<MaterialRow>(sql`
    select p.text, p.record_created_at as created_at
      from nagi.posts p
      left join nagi.post_moods m on m.post_uri = p.uri and m.cid = p.cid
      left join nagi.posts root on root.uri = p.reply_root_uri
      left join nagi.posts parent on parent.uri = p.reply_parent_uri
     where p.did = ${did}
       and p.deleted_at is null
       and not p.kossori
       and p.record_created_at >= ${since}::timestamptz
       and p.record_created_at < ${before}::timestamptz
       and p.indexed_at >= ${since}::timestamptz
       and p.indexed_at < ${indexedBefore}::timestamptz
       and p.moderation_version is not null
       and cardinality(p.moderation_labels) = 0
       and cardinality(p.self_labels) = 0
       and not exists (
         select 1 from nagi.operator_actions action
          where action.target_type = 'post' and action.target_key = p.uri
       )
       and position('||' in p.text) = 0
       and char_length(btrim(p.text)) >= 4
       and coalesce(p.record_json->>'article', '') <> 'true'
       and (
         p.reply_root_uri is null
         or (root.did = p.did and parent.did = p.did
             and not root.kossori and root.deleted_at is null)
       )
     order by coalesce(m.user_valence, m.valence) desc nulls last, p.record_created_at desc
     limit ${ADVENT_PRESENT_POSTS}
  `);
  return [...rows].map((row) => ({
    date: jstDate(row.created_at),
    text: row.text.trim().slice(0, ADVENT_PRESENT_POST_TEXT_LIMIT),
  }));
}

export type AdventPresentsResult = { personal: number; fixed: number; failed: number };

/**
 * プレゼントカードの文面がまだ無い対象者に、文面を書く（nagi_client SEASON-24）。
 *
 * - 書く相手は、文面を書き終えていない・その年のカードに選ばれていない・アカウントが使える人。
 * - 材料の公開投稿が無い人・モデルが載せられないと返した人・検査に通らなかった人は定型文に決める
 *   （文面の列を NULL のまま present_written_at を入れる）。
 * - 生成の例外はやり直し、ADVENT_PRESENT_MAX_ATTEMPTS 回で定型文に決める。
 * カードそのものは文面の有無によらず出る（文面が無ければクライアントが定型文を出す）。
 */
export async function writeAdventPresents(
  year: number,
  options: { now?: Date; limit?: number; writer?: Writer } = {},
): Promise<AdventPresentsResult> {
  const now = options.now ?? new Date();
  const writer = options.writer ?? generateAdventPresent;
  const rows = await db
    .select({
      did: nagiAdventOrnaments.did,
      attempts: nagiAdventOrnaments.presentAttempts,
      displayName: nagiProfiles.displayName,
      handle: nagiActors.handle,
    })
    .from(nagiAdventOrnaments)
    .innerJoin(
      nagiActors,
      and(eq(nagiActors.did, nagiAdventOrnaments.did), eq(nagiActors.status, "active")),
    )
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiAdventOrnaments.did))
    .where(
      and(
        eq(nagiAdventOrnaments.year, year),
        isNull(nagiAdventOrnaments.presentWrittenAt),
        sql`not exists (
          select 1 from nagi.advent_cards card
          where card.year = ${nagiAdventOrnaments.year} and card.did = ${nagiAdventOrnaments.did}
        )`,
      ),
    )
    .orderBy(asc(nagiAdventOrnaments.createdAt), asc(nagiAdventOrnaments.did))
    .limit(options.limit ?? ADVENT_PRESENTS_PER_TICK);

  const result: AdventPresentsResult = { personal: 0, fixed: 0, failed: 0 };
  for (const row of rows) {
    const where = and(eq(nagiAdventOrnaments.year, year), eq(nagiAdventOrnaments.did, row.did));
    try {
      const posts = await loadAdventPresentMaterial(year, row.did, now);
      const text = posts.length
        ? await writer({ displayName: row.displayName?.trim() || row.handle, posts })
        : undefined;
      await db
        .update(nagiAdventOrnaments)
        .set({
          presentTitleJa: text?.titleJa ?? null,
          presentTitleEn: text?.titleEn ?? null,
          presentCommentJa: text?.commentJa ?? null,
          presentCommentEn: text?.commentEn ?? null,
          presentWrittenAt: new Date(),
        })
        .where(where);
      if (text) result.personal += 1;
      else result.fixed += 1;
    } catch (error) {
      const attempts = (row.attempts ?? 0) + 1;
      const giveUp = attempts >= ADVENT_PRESENT_MAX_ATTEMPTS;
      console.error(`[ERROR][NAGI_ADVENT] present ${year} attempt ${attempts}:`, error);
      await db
        .update(nagiAdventOrnaments)
        .set({ presentAttempts: attempts, ...(giveUp ? { presentWrittenAt: new Date() } : {}) })
        .where(where);
      if (giveUp) result.fixed += 1;
      else result.failed += 1;
    }
  }
  return result;
}
