/**
 * 全肯定ニュースの動的枠に付ける「おすすめの理由：〜」を先に計算しておくワーカー。
 *
 * 2段構え:
 *  1. 関心抽出 … 本人の投稿からローカルLLMが具体テーマと広いジャンルを取り出し、
 *     プロフィール用の nagi.actor_interest_keywords と推薦用の
 *     nagi.actor_interest_genres に分けて入れる
 *  2. 突合     … 全承認済み記事をバッチに分け、関心ジャンルのどれに当たるかを
 *     ローカルLLMに判定させて nagi.news_reasons に置く
 *
 * リクエスト経路でLLMを呼ばないための前計算であることが要点。AppView は結果を読むだけ。
 *
 * ハッシュタグ由来のテーマ（source='hashtag'）も同じ表に入れる。本人が明示的に付けた語なので
 * LLM 抽出のテーマと併存させる。こちらは純SQLで、LLM の都合とは切り離してある。
 *
 * ## スケジューリングは「いつ試したか」で決める
 *
 * テーマの試行は themes_checked_at、突合の試行は news_reasons_attempted_at に書く。
 * 突合の完了は news_reasons_checked_at に分け、未完了でも他のユーザーへ順番を回す。
 * 「行が書けたか」で判定すると、テーマが1つも取れない人・記事が1件も無い状態が候補に残り続け、
 * BUSY_INTERVAL_MS の10秒間隔で永久に回る（本番で実際に起きた）。
 * LLM の当たり外れとスケジューリングは切り離しておくこと。
 */
import {
  activityAnalysisActiveNow,
  db,
  nagiActorInterestGenres,
  nagiActorInterestKeywords,
  nagiActors,
  nagiNewsReasons,
  outsideActivityAnalysisPauses,
} from "@bsky-affirmative-bot/database";
import {
  extractActorInterests,
  matchNewsToGenres,
  MAX_MATCH_ARTICLES,
  MIN_THEME_SOURCE_POSTS,
  MIN_THEME_SOURCE_TEXT_LENGTH,
  THEME_SOURCE_POSTS,
} from "@bsky-affirmative-bot/bot-brain";
import { eq, sql } from "drizzle-orm";
import { pruneInterestProbes } from "./interestProbes.js";

/** 1 tick で面倒を見るユーザー数。LLM 呼び出しが1人あたり最大2回走る。 */
const BATCH_SIZE = 4;
const BUSY_INTERVAL_MS = 10_000;
const IDLE_INTERVAL_MS = 5 * 60_000;
/** テーマを取り直す間隔。人の関心はそう速く変わらない。 */
const THEME_TTL_HOURS = 24;
/**
 * 突合をやり直す間隔。新しい記事が積まれるので、テーマより短くする。
 *
 * 新着記事に理由が付くのは最大でこの時間ぶん遅れる（ニュースの掲載自体が6時間スロットなので
 * 実質的に同じ周期）。未判定の記事は通常一覧には出るが、おすすめへの反映は判定完了後になる。
 */
const REASON_TTL_HOURS = 6;
/** 動的枠を出すのに必要な埋め込み済み投稿数（personalizedFeed.ts と揃える）。 */
const MIN_PROBE_POSTS = 5;
/** テーマとして扱うのに最低限必要なハッシュタグの使用回数。1回だけの語は癖ではない。 */
const MIN_HASHTAG_POSTS = 2;
const MAX_HASHTAG_THEMES = 8;
const LOG_PREFIX = "[nagi-theme]";
/**
 * テーマ抽出とニュース突合の対象にする活動期間（#408）。
 *
 * 離脱した人まで毎日テーマ抽出・6時間ごとに突合を受け続けていたので、直近の活動で絞る。
 * 期間外になっても既存のテーマ・ジャンル・理由は消さない（表示は残る）。戻ってきて投稿か
 * リアクションをすれば、TTL 切れとしてまた対象になる。
 */
const ACTIVITY_WINDOW = "1 month";

/**
 * 直近 ACTIVITY_WINDOW 以内に本人が投稿（こっそり・返信・削除済みも含む）またはリアクションしたか。
 *
 * 活動の有無だけを見るので、材料になる投稿かどうかは問わない。時刻は取り込んだ時刻と
 * レコードの createdAt の両方が期間内であることを求める。片方だけだと、後から照合で取り込んだ
 * 古い投稿や、createdAt を未来にした投稿で、いつまでも対象に残る。
 * 投稿側は nagi_posts_actor_idx (did, indexed_at) に乗る。
 */
const recentlyActive = sql`(
  exists (select 1 from nagi.posts rp
           where rp.did = a.did
             and rp.indexed_at >= now() - interval '${sql.raw(ACTIVITY_WINDOW)}'
             and rp.record_created_at >= now() - interval '${sql.raw(ACTIVITY_WINDOW)}')
  or exists (select 1 from nagi.reactions rr
              where rr.did = a.did
                and rr.indexed_at >= now() - interval '${sql.raw(ACTIVITY_WINDOW)}'
                and rr.created_at >= now() - interval '${sql.raw(ACTIVITY_WINDOW)}')
)`;

/**
 * 関心テーマの材料にしてよい投稿（#407）。アクティビティ解析を止めていた期間の投稿は、
 * 再開した後も材料にしない。alias は raw SQL 側の posts の別名。
 */
const analyzablePost = (alias: string) =>
  outsideActivityAnalysisPauses(sql.raw(`${alias}.did`), sql.raw(`${alias}.record_created_at`));

/**
 * テーマが未抽出、または TTL 切れのユーザー。
 * アクティビティ解析を止めている人（#407）は選ばない。
 *
 * 2つの条件が要る。動的枠自体が出ない人（埋め込み投稿が少ない）は対象にしても意味が無く、
 * 素材が足りない人（返信・こっそり・短文ばかり）は呼んでも必ず0件になるため。
 * 後者は refreshThemes / extractActorInterests と同じ数え方にしておくこと。
 * 加えて、直近に活動していない人は対象にしない（recentlyActive）。
 */
export async function actorsNeedingThemes(limit: number): Promise<string[]> {
  const rows = await db.execute<{ did: string }>(sql`
    select a.did
      from nagi.actors a
     where a.status = 'active'
       and ${activityAnalysisActiveNow(sql.raw("a.did"))}
       and (a.themes_checked_at is null
            or a.themes_checked_at < now() - interval '${sql.raw(String(THEME_TTL_HOURS))} hours')
       and ${recentlyActive}
       and (select count(*) from (
              select 1 from nagi.posts
               where did = a.did and deleted_at is null and embedding is not null
               limit ${MIN_PROBE_POSTS}) p) >= ${MIN_PROBE_POSTS}
       and (select count(*) from (
              select 1 from nagi.posts src
               where src.did = a.did
                 and src.deleted_at is null
                 and not src.kossori
                 and src.reply_parent_uri is null
                 and length(src.text) >= ${MIN_THEME_SOURCE_TEXT_LENGTH}
                 and ${analyzablePost("src")}
               limit ${MIN_THEME_SOURCE_POSTS}) s) >= ${MIN_THEME_SOURCE_POSTS}
     order by a.themes_checked_at asc nulls first
     limit ${limit}
  `);
  return rows.map((row) => row.did);
}

/**
 * ハッシュタグ由来のテーマ。本人が明示的に付けた語なので LLM 抽出と併存させる。
 * こっそり投稿は数えない（こっそりの中身が理由として画面に出るのは意図に反する）。
 */
async function refreshHashtagThemes(did: string): Promise<void> {
  await db.execute(sql`
    insert into nagi.actor_interest_keywords (did, keyword, source, post_count, updated_at)
    select ${did}, tag, 'hashtag', n, now()
      from (
        select tag, count(*)::int as n
          from nagi.posts p, unnest(p.tags) as tag
         where p.did = ${did} and p.deleted_at is null and not p.kossori
           and ${analyzablePost("p")}
         group by tag having count(*) >= ${MIN_HASHTAG_POSTS}
      ) counted
     order by n desc, tag asc
     limit ${MAX_HASHTAG_THEMES}
    on conflict (did, keyword) do nothing
  `);
}

/** 関心ジャンルが集合として同じか。並び順は LLM の気分で変わるので見ない。 */
export function sameGenres(previous: readonly string[], next: readonly string[]): boolean {
  const a = new Set(previous);
  const b = new Set(next);
  return a.size === b.size && [...a].every((genre) => b.has(genre));
}

export async function refreshThemes(
  did: string,
  extract: typeof extractActorInterests = extractActorInterests,
): Promise<{ themes: number; genresChanged: boolean }> {
  const posts = await db.execute<{ text: string }>(sql`
    select p.text from nagi.posts p
     where p.did = ${did}
       and p.deleted_at is null
       and not p.kossori
       and p.reply_parent_uri is null
       and ${analyzablePost("p")}
     order by p.indexed_at desc
     limit ${THEME_SOURCE_POSTS}
  `);
  const interests = await extract(posts.map((row) => row.text));
  let genresChanged = false;
  await db.transaction(async (tx) => {
    const previous = await tx
      .select({ genre: nagiActorInterestGenres.genre })
      .from(nagiActorInterestGenres)
      .where(eq(nagiActorInterestGenres.did, did));
    genresChanged = !sameGenres(
      previous.map((row) => row.genre),
      interests.genres,
    );
    // 取り直しなので古い行は消す（使わなくなったタグ・変わったテーマを落とす）。
    await tx
      .delete(nagiActorInterestKeywords)
      .where(eq(nagiActorInterestKeywords.did, did));
    if (interests.themes.length)
      await tx
        .insert(nagiActorInterestKeywords)
        .values(
          interests.themes.map((keyword) => ({
            did,
            keyword,
            source: "theme",
            updatedAt: new Date(),
          })),
        )
        // ハッシュタグと同じ語を抽出したときは、既にある hashtag 行を残す。
        .onConflictDoNothing();
    await tx
      .delete(nagiActorInterestGenres)
      .where(eq(nagiActorInterestGenres.did, did));
    if (interests.genres.length)
      await tx
        .insert(nagiActorInterestGenres)
        .values(
          interests.genres.map((genre) => ({
            did,
            genre,
            updatedAt: new Date(),
          })),
        );
    // ジャンルが変わったときだけ理由を作り直す。古い理由が残ると、もう無い語を出しかねない。
    //
    // 変わっていないのに消すと、24時間ごとに承認済みの全記事（2026-10-25 時点で1,392件）を
    // 1人ずつ判定し直すことになる。本番では1人1日47回の突合がこれで、取り直しの時刻が
    // 揃った11時台に GPU を68%占有していた。突合はジャンルと見出しだけで決まるので、
    // ジャンルが同じなら既存の判定はそのまま有効。新着記事は computeReasons が拾う。
    if (genresChanged) {
      await tx.delete(nagiNewsReasons).where(eq(nagiNewsReasons.did, did));
    }
    // themes が空でも「試した」印は付ける。付けないと次の tick でまた選ばれる。
    // 理由を消したときは突合を未実施へ戻す。試行日時は公平な順番を保つため残す。
    await tx
      .update(nagiActors)
      .set(
        genresChanged
          ? { themesCheckedAt: new Date(), newsReasonsCheckedAt: null }
          : { themesCheckedAt: new Date() },
      )
      .where(eq(nagiActors.did, did));
  });
  await refreshHashtagThemes(did);
  return {
    themes: interests.themes.length + interests.genres.length,
    genresChanged,
  };
}

/**
 * 突合が古い／未実施のユーザー。関心ジャンルを1つ以上持っていて、直近に活動した人だけが対象。
 * アクティビティ解析を止めている人（#407）は選ばない。
 */
export async function actorsNeedingReasons(limit: number): Promise<string[]> {
  const rows = await db.execute<{ did: string }>(sql`
    select a.did
      from nagi.actors a
     where a.status = 'active'
       and ${activityAnalysisActiveNow(sql.raw("a.did"))}
       and (a.news_reasons_checked_at is null
            or a.news_reasons_checked_at < now() - interval '${sql.raw(String(REASON_TTL_HOURS))} hours')
       and ${recentlyActive}
       and exists (select 1 from nagi.actor_interest_genres g where g.did = a.did)
     order by a.news_reasons_attempted_at asc nulls first, a.did asc
     limit ${limit}
  `);
  return rows.map((row) => row.did);
}

/** 全承認済みニュースを、未判定・記事更新分から1バッチずつ突合する。 */
export async function computeReasons(
  did: string,
  match: typeof matchNewsToGenres = matchNewsToGenres,
): Promise<{ matched: number; complete: boolean }> {
  const genreRows = await db
    .select({ genre: nagiActorInterestGenres.genre })
    .from(nagiActorInterestGenres)
    .where(eq(nagiActorInterestGenres.did, did));
  const genres = genreRows.map((row) => row.genre);
  if (!genres.length) return { matched: 0, complete: true };

  // 30件は全体の候補上限ではなく、1回のLLM呼び出しの上限。
  // 判定済みの不一致も保存し、次のtickでその先の記事へ進む。
  const pending = await db.execute<{ uri: string; title: string }>(sql`
    select n.uri, coalesce(a.snapshot_title_ja, n.title_ja) as title
      from nagi.news n
      join nagi.news_approvals a
        on a.news_uri = n.uri and a.news_cid = n.cid and a.status = 'approved'
      left join nagi.news_reasons r on r.news_uri = n.uri and r.did = ${did}
     where n.deleted_at is null
       and a.hidden_at is null
       and (r.news_uri is null or r.updated_at < a.reviewed_at)
     order by coalesce(a.snapshot_created_at, n.record_created_at) desc, n.indexed_at desc, n.uri desc
     limit ${MAX_MATCH_ARTICLES + 1}
  `);
  const articles = pending.slice(0, MAX_MATCH_ARTICLES);
  if (!articles.length) return { matched: 0, complete: true };

  const matches = await match(
    genres,
    articles.map((row) => row.title),
  );
  const now = new Date();
  // 当たらなかったものも NULL で残す。「判定済み」と「未判定」を区別しないと毎回引き直す。
  await db
    .insert(nagiNewsReasons)
    .values(
      articles.map((row, i) => ({
        did,
        newsUri: row.uri,
        genre: matches[i] ?? null,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [nagiNewsReasons.did, nagiNewsReasons.newsUri],
      set: {
        genre: sql`excluded.genre`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
  return {
    matched: matches.filter(Boolean).length,
    complete: pending.length <= MAX_MATCH_ARTICLES,
  };
}

/**
 * 突合を1人ぶん実行する。開始時に試行日時を更新し、未完了・失敗でも順番を回す。
 * 完了日時は全件終了時だけ更新する。空の結果も完了扱いだが、例外時は持ち越す。
 */
export async function refreshReasons(
  did: string,
  match: typeof matchNewsToGenres = matchNewsToGenres,
): Promise<{ matched: number; complete: boolean }> {
  await db
    .update(nagiActors)
    .set({ newsReasonsAttemptedAt: new Date() })
    .where(eq(nagiActors.did, did));
  const result = await computeReasons(did, match);
  if (result.complete) {
    await db
      .update(nagiActors)
      .set({ newsReasonsCheckedAt: new Date() })
      .where(eq(nagiActors.did, did));
  }
  return result;
}

let running = false;

export function startNagiThemeWorker() {
  if (running) return;
  running = true;

  /**
   * 一致があった、または未処理の記事が残る場合に短い間隔で続行する。
   * 空振りが busy を維持すると、間隔が10秒に張り付いたまま何も進まなくなる。
   */
  const tick = async (): Promise<number> => {
    let worked = 0;
    for (const did of await actorsNeedingThemes(BATCH_SIZE)) {
      try {
        const result = await refreshThemes(did);
        console.info(LOG_PREFIX, { event: "themes", did, ...result });
        if (result.themes > 0) worked++;
      } catch (error) {
        // Ollama 不通など。テーマが無ければ理由が出ないだけで、推薦自体は動く。
        console.error(`[ERROR]${LOG_PREFIX} themes did=${did}`, error);
      }
    }
    try {
      // おすすめの興味の材料を、Nagi 投稿で測れるようになった人から Bluesky 由来の分を消す。
      // 消すだけなので worked には数えない（空振りの間隔を詰めない）。
      const pruned = await pruneInterestProbes();
      if (pruned > 0) console.info(LOG_PREFIX, { event: "probes-pruned", actors: pruned });
    } catch (error) {
      console.error(`[ERROR]${LOG_PREFIX} probes`, error);
    }
    for (const did of await actorsNeedingReasons(BATCH_SIZE)) {
      try {
        const result = await refreshReasons(did);
        console.info(LOG_PREFIX, { event: "reasons", did, ...result });
        if (result.matched > 0 || !result.complete) worked++;
      } catch (error) {
        console.error(`[ERROR]${LOG_PREFIX} reasons did=${did}`, error);
      }
    }
    return worked;
  };

  const loop = async () => {
    let worked = 0;
    try {
      worked = await tick();
    } catch (error) {
      console.error(`[ERROR]${LOG_PREFIX}`, error);
    }
    setTimeout(
      () => void loop(),
      worked > 0 ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS,
    );
  };

  void loop();
}
