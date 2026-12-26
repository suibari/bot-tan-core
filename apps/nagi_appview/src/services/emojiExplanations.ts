import { db, nagiEmojis, nagiReactions } from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_ITEM,
  type EmojiExplanationVersions,
  type EmojiExplanationView,
  type EmojiGuideItem,
  type EmojiGuideView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { refreshingValue } from "../util/refreshingValue.js";
import { activeAuthorVisibility } from "../queries/postVisibility.js";
import { emojiColumns, emojiView, listedEmoji, suggestableEmoji, type EmojiRow } from "./emoji.js";

/** lexicon の maxLength と同じ。 */
export const EMOJI_EXPLANATION_QUERY_LIMIT = 50;
export const EMOJI_GUIDE_DEFAULT_LIMIT = 30;
/**
 * lexicon の popularLimit の maximum と同じ。クライアントは100件を求める（nagi_client #481）。
 * 残りはミュートと新着との重複で減る分の余裕。集計と順位付けの量は件数で変わらない。
 * POPULAR_VISIBILITY_BATCH 以下に保つと、出せるかの確認はふつう1回の問い合わせで済む。
 */
export const EMOJI_GUIDE_MAX_LIMIT = 120;
export const EMOJI_GUIDE_RECENT_DEFAULT = 6;
export const EMOJI_GUIDE_RECENT_MAX = 12;
/** 新着から解説のある絵文字を先に選ぶため、新しい順に件数の何倍まで見るか。 */
const RECENT_CANDIDATE_FACTOR = 3;
/** よく使われているかを数える期間。 */
const POPULAR_WINDOW_DAYS = 90;
/**
 * 使った人の数を数え直す間隔。90日の窓なので、10分遅れても選ばれる絵文字はほとんど変わらない。
 * 期限を過ぎた最初の呼び出しは前の結果で返し、裏で数え直す。
 */
export const EMOJI_USAGE_REFRESH_MS = 10 * 60_000;
/** 数え直しに失敗したら、このあいだは前の結果を使い続け、数え直さない。 */
export const EMOJI_USAGE_RETRY_MS = 60_000;
/** 出せるか（allow・全体非表示でない）を一度に確かめる候補の数。 */
const POPULAR_VISIBILITY_BATCH = 200;

/**
 * いまの画像について書いた解説があるか。画像が差し替わった（cid が変わった）絵文字は、
 * 作り直すまで解説が無いものとして扱う（古い絵柄の説明を出さない）。
 * えもじずかんのコメントの表示条件（queries/emojiComments.ts）もこれを使う。
 */
export const explained = and(
  isNotNull(nagiEmojis.explanationShortJa),
  isNotNull(nagiEmojis.explanationShortEn),
  isNotNull(nagiEmojis.explanationLongJa),
  isNotNull(nagiEmojis.explanationLongEn),
  eq(nagiEmojis.explanationCid, nagiEmojis.cid),
  // 作者が停止・凍結されている絵文字の解説は返さない（#330 の状態、2026-12-22 オーナー決定、bot-tan-core #384）。
  // botたんの PDS の解説レコード（emojiExplanationRecords.ts）と同じ条件にそろえる。
  activeAuthorVisibility(nagiEmojis.did),
)!;

/**
 * 解説を外へ出してよい絵文字（API と、botたんの PDS の解説レコードの共通の条件、docs/emoji-explanation-records.md 4節）。
 * 判定が allow・作者のアカウントが有効・今の画像について書いた解説がある。
 */
export const publishableExplanation = and(suggestableEmoji, explained)!;

const explanationColumns = {
  shortJa: nagiEmojis.explanationShortJa,
  shortEn: nagiEmojis.explanationShortEn,
  longJa: nagiEmojis.explanationLongJa,
  longEn: nagiEmojis.explanationLongEn,
};

type ExplanationColumns = { shortJa: string | null; shortEn: string | null; longJa: string | null; longEn: string | null };

/** 4列が揃っているときだけ解説として返す（explained と同じ条件）。 */
function explanationVersions(row: ExplanationColumns): EmojiExplanationVersions | undefined {
  if (!row.shortJa || !row.shortEn || !row.longJa || !row.longEn) return undefined;
  return { short: { ja: row.shortJa, en: row.shortEn }, long: { ja: row.longJa, en: row.longEn } };
}

function parseUris(raw: unknown): string[] {
  const values = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
  if (!values.length || values.length > EMOJI_EXPLANATION_QUERY_LIMIT)
    throw new ApiError(
      400,
      "invalid_request",
      `uris must have 1-${EMOJI_EXPLANATION_QUERY_LIMIT} items`,
    );
  if (values.some((uri) => !uri.startsWith("at://") || uri.split("/")[3] !== BLUEMOJI_ITEM))
    throw new ApiError(400, "invalid_request", "Invalid Bluemoji URI");
  return [...new Set(values)];
}

/**
 * 渡した絵文字のうち、解説がある絵文字の解説を返す。解説を返すのは、いまの判定が allow
 * （候補に出せる）で、全体非表示でなく、作者のアカウントが有効な絵文字だけ（API-17・API-19、#330）。それ以外と解説の無い
 * 絵文字は応答に含めない。クライアントは含まれない絵文字を「解説なし」として :名前: だけを出す。
 * 出典の botたんの解説レコードを取り込んでいれば、その uri と cid を record に添える（#385）。
 */
export async function getEmojiExplanations(
  raw: unknown,
): Promise<{ explanations: EmojiExplanationView[] }> {
  const uris = parseUris(raw);
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      ...explanationColumns,
      recordUri: nagiEmojis.explanationRecordUri,
      recordCid: nagiEmojis.explanationRecordCid,
    })
    .from(nagiEmojis)
    .where(and(inArray(nagiEmojis.uri, uris), publishableExplanation));
  return {
    explanations: rows.flatMap(({ recordUri, recordCid, ...row }) => {
      const versions = explanationVersions(row);
      if (!versions) return [];
      // 出典の解説レコード（#385）。取り込んだレコードが公開の列と同じ中身のときだけ覚えている。
      const record = recordUri && recordCid ? { record: { uri: recordUri, cid: recordCid } } : {};
      return [{ uri: row.uri, ...record, ...versions }];
    }),
  };
}

function parseLimit(raw: unknown, fallback: number, max: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > max)
    throw new ApiError(400, "invalid_request", `${name} must be 1-${max}`);
  return limit;
}

export type EmojiGuideLimits = { recent: number; popular: number };

export function parseGuideLimits(query: { recentLimit?: unknown; popularLimit?: unknown }): EmojiGuideLimits {
  return {
    recent: parseLimit(query.recentLimit, EMOJI_GUIDE_RECENT_DEFAULT, EMOJI_GUIDE_RECENT_MAX, "recentLimit"),
    popular: parseLimit(query.popularLimit, EMOJI_GUIDE_DEFAULT_LIMIT, EMOJI_GUIDE_MAX_LIMIT, "popularLimit"),
  };
}

export type GuideRow = EmojiRow & ExplanationColumns & { hasExplanation: boolean };

/** ずかんの1件（絵文字と、あれば解説）を組み立てるのに要る列。えもじずかんの詳細（emojiCard.ts）も使う。 */
export const guideColumns = {
  ...emojiColumns,
  ...explanationColumns,
  hasExplanation: sql<boolean>`coalesce(${explained}, false)`,
};

export function guideItem({ shortJa, shortEn, longJa, longEn, hasExplanation, ...row }: GuideRow): EmojiGuideItem[] {
  const emoji = emojiView(row);
  if (!emoji) return [];
  const explanation = hasExplanation ? explanationVersions({ shortJa, shortEn, longJa, longEn }) : undefined;
  return [explanation ? { emoji, explanation } : { emoji }];
}

/** 並びから順位を読み取れないよう、返す前に混ぜる。 */
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/**
 * 登録した時刻。レコードの createdAt は書き手が決めるので、未来や取り込みより後の値は取り込んだ時刻で抑える。
 */
const registeredAt = sql`least(${nagiEmojis.createdAt}, ${nagiEmojis.indexedAt})`;

export type EmojiUsage = { uri: string; users: number; uses: number };

/**
 * 直近90日のリアクションを絵文字ごとに数える（使った人の数と回数）。絵文字の表とは結ばない。
 * 結ぶと、emojis 側の条件で行数の見積もりが1行に潰れ、この集計を絵文字の数だけやり直す計画になる
 * （本番で約7.5秒。nagi_client #481）。出せるかどうかは、ここではなく表示のたびに確かめる。
 */
export async function loadEmojiUsage(now = Date.now()): Promise<EmojiUsage[]> {
  const since = new Date(now - POPULAR_WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({
      uri: nagiReactions.emojiUri,
      users: sql<number>`count(distinct ${nagiReactions.did})::int`,
      uses: sql<number>`count(*)::int`,
    })
    .from(nagiReactions)
    .where(and(isNotNull(nagiReactions.emojiUri), gte(nagiReactions.createdAt, since)))
    .groupBy(nagiReactions.emojiUri);
  return rows.flatMap((row) => (row.uri ? [{ uri: row.uri, users: Number(row.users), uses: Number(row.uses) }] : []));
}

/**
 * 絵文字ごとの使われ方の集計。API のプロセスごとに持ち、EMOJI_USAGE_REFRESH_MS ごとに数え直す。
 * 持つのは数だけで、判定・全体非表示は表示のたびに確かめるので、外した絵文字はすぐ出なくなる。
 */
export const emojiUsage = refreshingValue({
  ttlMs: EMOJI_USAGE_REFRESH_MS,
  retryMs: EMOJI_USAGE_RETRY_MS,
  load: loadEmojiUsage,
  onBackgroundError: (error) => console.error("[ERROR][EMOJI_GUIDE] usage refresh failed", error),
});

/**
 * 使った人の多い順、同じなら使った回数の多い順に並べ、それも同じなら無作為にする
 * （もとの `order by users desc, uses desc, random()` と同じ）。exclude は新着に出した絵文字。
 */
export function rankEmojiUsage(usage: readonly EmojiUsage[], exclude: ReadonlySet<string>): string[] {
  return shuffle(usage.filter((item) => !exclude.has(item.uri)))
    .sort((a, b) => b.users - a.users || b.uses - a.uses)
    .map((item) => item.uri);
}

/** 並べた候補を前から見て、いま出せる（allow・全体非表示でない・作者が直近に活動している）絵文字を limit 件まで選ぶ。 */
async function pickPopular(ranked: readonly string[], limit: number): Promise<string[]> {
  const chosen: string[] = [];
  for (let i = 0; i < ranked.length && chosen.length < limit; i += POPULAR_VISIBILITY_BATCH) {
    const batch = ranked.slice(i, i + POPULAR_VISIBILITY_BATCH);
    const rows = await db
      .select({ uri: nagiEmojis.uri })
      .from(nagiEmojis)
      .where(and(inArray(nagiEmojis.uri, batch), listedEmoji));
    const visible = new Set(rows.map((row) => row.uri));
    chosen.push(...batch.filter((uri) => visible.has(uri)).slice(0, limit - chosen.length));
  }
  return chosen;
}

/**
 * えもじずかん（nagi_client #481）。上に最近登録された絵文字、下によく使われている絵文字を返す。
 * 使われた回数や順位は持たせない（Nagi は数を比べさせない）。よく使われている絵文字は、
 * 直近90日のリアクションで使った人の数が多い順に選び、選んだ後は無作為に並べる。
 * 数えた結果は emojiUsage に持ち、表示のたびには数えない（数え直しは10分ごと）。
 * 新着は、新しい順に多めに取って解説のある絵文字を先に選び、新しい順に並べる。
 * 両方に入る絵文字は新着にだけ出す。判定が allow の絵文字だけを返す（API-17・API-19）。
 * 作者が直近に活動していない絵文字は、新着にもよく使われているにも出さない（listedEmoji、#426）。
 * ミュートは本人の設定なので、認証なしで呼ぶこの API では除かず、クライアントが除く（PROFILE-05）。
 */
export async function getEmojiGuide(
  limits: EmojiGuideLimits = { recent: EMOJI_GUIDE_RECENT_DEFAULT, popular: EMOJI_GUIDE_DEFAULT_LIMIT },
  now = Date.now(),
): Promise<EmojiGuideView> {
  const [recentRows, usage]: [GuideRow[], EmojiUsage[]] = await Promise.all([
    db
      .select(guideColumns)
      .from(nagiEmojis)
      .where(listedEmoji)
      .orderBy(desc(registeredAt), desc(nagiEmojis.uri))
      .limit(limits.recent * RECENT_CANDIDATE_FACTOR),
    emojiUsage.get(now),
  ]);
  // 解説のある絵文字を先に選ぶ（並べるのは新しい順のまま）。
  const picked = new Set(
    [...recentRows.filter((row) => row.hasExplanation), ...recentRows.filter((row) => !row.hasExplanation)]
      .slice(0, limits.recent)
      .map((row) => row.uri),
  );
  const recent = recentRows.filter((row) => picked.has(row.uri)).flatMap(guideItem);

  const chosen = await pickPopular(rankEmojiUsage(usage, picked), limits.popular);
  const popularRows: GuideRow[] = chosen.length
    ? await db.select(guideColumns).from(nagiEmojis).where(and(inArray(nagiEmojis.uri, chosen), listedEmoji))
    : [];
  return { recent, popular: shuffle(popularRows.flatMap(guideItem)) };
}
