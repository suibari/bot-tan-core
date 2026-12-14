import {
  db,
  nagiDiaryDayPreferences,
  nagiPostMoods,
  nagiPosts,
  nagiProfiles,
  nagiReactions,
  nagiRegistrations,
  nagiWrappedResults,
} from "@bsky-affirmative-bot/database";
import {
  NAGI_WRAPPED_PROMPT_VERSION,
  generateWrappedBuzzwords,
  generateWrappedReview,
  type WrappedReviewInput,
  type WrappedReviewMonth,
} from "@bsky-affirmative-bot/bot-brain";
import {
  WRAPPED_MIN_POSTS_FOR_REVIEW,
  buildBuzzwordBackground,
  computeWrappedStats,
  localParts,
  pickBuzzwordCandidates,
  wrappedPeriodStart,
  wrappedSnapshotAt,
  type BuzzwordBackground,
  type InteractionEvent,
  type WrappedBuzzwordInput,
  type WrappedPostInput,
  type WrappedStats,
} from "@bsky-affirmative-bot/shared-configs";
import { and, asc, eq, gte, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * ふりかえり（nagi_client openspec SEASON-04/05）。
 *
 * 12/25 24:00 JST を過ぎたら、その年に公開投稿のある登録者ぶんの集計を作り（sweep）、
 * 1件ずつ botたんの総評を書く。集計は作った時点で固定し、作り直さない。
 */

const DEFAULT_TIMEZONE = "Asia/Tokyo";
/** 1か月から総評の材料に渡す抜粋の数と長さ。 */
const EXCERPTS_PER_MONTH = 6;
const EXCERPT_MAX_CHARS = 140;

export type WrappedMaterial = {
  displayName: string;
  japanese: boolean;
  timeZone: string;
  posts: Array<WrappedPostInput & { uri: string }>;
  reactions: Array<{ emoji: string; emojiUri: string | null }>;
  /** 本人から他の人への関わり（よく関わった人）。総評の材料には渡さない（SEASON-05）。 */
  interactions: InteractionEvent[];
};

/** 投稿そのもの、またはそのスレッドのルートがこっそりでないこと。 */
type KossoriColumns = { kossori: AnyPgColumn; replyRootUri: AnyPgColumn };
function notKossori(post: KossoriColumns, root: { kossori: AnyPgColumn }) {
  return and(
    eq(post.kossori, false),
    or(isNull(post.replyRootUri), eq(sql`coalesce(${root.kossori}, false)`, false)),
  );
}

/**
 * よく関わった人の材料（SEASON-04）。リアクション・返信・引用を数え、日記の「関わった人」と同じ
 * 数え方にする。相手の投稿がこっそり（スレッド）なら数えない。こっそりの作者を名前つきで出さないため。
 */
async function loadWrappedInteractions(did: string, from: Date, until: Date): Promise<InteractionEvent[]> {
  const target = alias(nagiPosts, "target");
  const targetRoot = alias(nagiPosts, "target_root");
  const ownRoot = alias(nagiPosts, "own_root");
  const ownPublic = and(
    eq(nagiPosts.did, did),
    isNull(nagiPosts.deletedAt),
    eq(nagiPosts.appviewOnly, false),
    notKossori(nagiPosts, ownRoot),
    gte(nagiPosts.recordCreatedAt, from),
    lt(nagiPosts.recordCreatedAt, until),
  );
  const [reactionRows, replyRows, quoteRows] = await Promise.all([
    db
      .select({ targetDid: target.did, at: nagiReactions.createdAt })
      .from(nagiReactions)
      .innerJoin(target, eq(target.uri, nagiReactions.subjectUri))
      .leftJoin(targetRoot, eq(targetRoot.uri, target.replyRootUri))
      .where(
        and(
          eq(nagiReactions.did, did),
          ne(target.did, did),
          notKossori(target, targetRoot),
          gte(nagiReactions.createdAt, from),
          lt(nagiReactions.createdAt, until),
        ),
      ),
    db
      .select({ targetDid: target.did, at: nagiPosts.recordCreatedAt })
      .from(nagiPosts)
      .leftJoin(ownRoot, eq(ownRoot.uri, nagiPosts.replyRootUri))
      .innerJoin(target, eq(target.uri, nagiPosts.replyParentUri))
      .where(and(ownPublic, ne(target.did, did))),
    db
      .select({ targetDid: target.did, at: nagiPosts.recordCreatedAt })
      .from(nagiPosts)
      .leftJoin(ownRoot, eq(ownRoot.uri, nagiPosts.replyRootUri))
      .innerJoin(target, eq(target.uri, nagiPosts.quoteUri))
      .leftJoin(targetRoot, eq(targetRoot.uri, target.replyRootUri))
      .where(and(ownPublic, ne(target.did, did), notKossori(target, targetRoot))),
  ]);
  return [...reactionRows, ...replyRows, ...quoteRows];
}

/**
 * その年の公開投稿（SEASON-04）。こっそり投稿は、スレッドのルートが持つ kossori で判定する
 * （返信の行の kossori は false のままなので、ルートを見ないとこっそりスレッドへの返信が混ざる）。
 */
export async function loadWrappedMaterial(did: string, year: number): Promise<WrappedMaterial> {
  const from = wrappedPeriodStart(year);
  const until = wrappedSnapshotAt(year);
  const root = alias(nagiPosts, "root");
  const [posts, reactions, interactions, [pref], [profile]] = await Promise.all([
    db
      .select({
        uri: nagiPosts.uri,
        text: nagiPosts.text,
        facets: nagiPosts.facets,
        langs: nagiPosts.langs,
        createdAt: nagiPosts.recordCreatedAt,
        valence: sql<number | null>`coalesce(${nagiPostMoods.userValence}, case when ${nagiPostMoods.expressive} then ${nagiPostMoods.valence} end)`,
      })
      .from(nagiPosts)
      .leftJoin(root, eq(root.uri, nagiPosts.replyRootUri))
      .leftJoin(nagiPostMoods, eq(nagiPostMoods.postUri, nagiPosts.uri))
      .where(
        and(
          eq(nagiPosts.did, did),
          isNull(nagiPosts.deletedAt),
          eq(nagiPosts.kossori, false),
          eq(nagiPosts.appviewOnly, false),
          or(isNull(nagiPosts.replyRootUri), eq(sql`coalesce(${root.kossori}, false)`, false)),
          gte(nagiPosts.recordCreatedAt, from),
          lt(nagiPosts.recordCreatedAt, until),
        ),
      )
      .orderBy(asc(nagiPosts.recordCreatedAt)),
    db
      .select({ emoji: nagiReactions.emoji, emojiUri: nagiReactions.emojiUri })
      .from(nagiReactions)
      .where(
        and(
          eq(nagiReactions.did, did),
          gte(nagiReactions.createdAt, from),
          lt(nagiReactions.createdAt, until),
        ),
      ),
    loadWrappedInteractions(did, from, until),
    db
      .select({ manual: nagiDiaryDayPreferences.manualTimezone, detected: nagiDiaryDayPreferences.detectedTimezone })
      .from(nagiDiaryDayPreferences)
      .where(eq(nagiDiaryDayPreferences.did, did))
      .limit(1),
    db.select({ displayName: nagiProfiles.displayName }).from(nagiProfiles).where(eq(nagiProfiles.did, did)).limit(1),
  ]);
  const langs = [...posts].reverse().find((p) => Array.isArray(p.langs) && (p.langs as string[]).length)?.langs as
    | string[]
    | undefined;
  return {
    displayName: profile?.displayName || "あなた",
    japanese: !langs?.length || langs[0].startsWith("ja"),
    timeZone: pref?.manual || pref?.detected || DEFAULT_TIMEZONE,
    posts: posts.map((p) => ({
      uri: p.uri,
      text: p.text,
      facets: p.facets,
      createdAt: p.createdAt,
      valence: p.valence === null ? null : Number(p.valence),
    })),
    reactions,
    interactions,
  };
}

/** 集計の期間（本人のタイムゾーン）。年の途中で始めた人は最初の投稿の日から。 */
export function wrappedRange(material: WrappedMaterial, year: number): { from: string; to: string } {
  const first = material.posts[0];
  const yearStart = `${year}-01-01`;
  const firstDate = first ? localParts(first.createdAt, material.timeZone).date : yearStart;
  return { from: firstDate > yearStart ? firstDate : yearStart, to: `${year}-12-25` };
}

export function buildWrappedStats(material: WrappedMaterial, year: number, did: string): WrappedStats {
  return computeWrappedStats({
    posts: material.posts,
    reactions: material.reactions,
    interactions: material.interactions,
    selfDid: did,
    timeZone: material.timeZone,
    ...wrappedRange(material, year),
  });
}

function moodWord(values: number[], japanese: boolean): string | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (japanese) return median >= 2 ? "うれしいことが多め" : median >= 0.5 ? "おだやか" : median > -0.5 ? "いつもどおり" : "ちょっとお疲れ気味";
  return median >= 2 ? "mostly happy" : median >= 0.5 ? "calm" : median > -0.5 ? "steady" : "a little tired";
}

function peakTime(hours: number[], japanese: boolean): string {
  const hour = hours.indexOf(Math.max(...hours));
  if (japanese) {
    const label = hour < 4 ? "深夜" : hour < 11 ? "朝" : hour < 17 ? "昼" : "夜";
    return `${label}${hour % 12 === 0 ? 12 : hour % 12}時ごろ`;
  }
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `around ${h} ${hour < 12 ? "AM" : "PM"}`;
}

/** 本文だけの抜粋。URL だけの投稿や極端に短い投稿は材料にしない。 */
function excerpt(text: string): string | undefined {
  const clean = text.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  if ([...clean].length < 8) return undefined;
  const chars = [...clean];
  return chars.length > EXCERPT_MAX_CHARS ? `${chars.slice(0, EXCERPT_MAX_CHARS).join("")}…` : clean;
}

/** 総評の材料。月ごとに、気分の大きく動いた投稿を中心に数件選ぶ。 */
export function buildWrappedReviewInput(material: WrappedMaterial, stats: WrappedStats, year: number): WrappedReviewInput {
  const byMonth = new Map<string, WrappedMaterial["posts"]>();
  for (const post of material.posts) {
    const month = localParts(post.createdAt, material.timeZone).date.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), post]);
  }
  const months: WrappedReviewMonth[] = [...byMonth.entries()].map(([month, posts]) => {
    const ranked = [...posts].sort(
      (a, b) => Math.abs(b.valence ?? 0) - Math.abs(a.valence ?? 0) || a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const excerpts: string[] = [];
    for (const post of ranked) {
      const text = excerpt(post.text);
      if (text && !excerpts.includes(text)) excerpts.push(text);
      if (excerpts.length >= EXCERPTS_PER_MONTH) break;
    }
    const word = moodWord(posts.flatMap((p) => (p.valence === null ? [] : [p.valence])), material.japanese);
    return { month, excerpts, ...(word ? { moodWord: word } : {}) };
  });
  return {
    displayName: material.displayName,
    year,
    japanese: material.japanese,
    months: months.filter((m) => m.excerpts.length),
    words: stats.words.map((w) => w.term),
    emojis: stats.emojis.map((e) => e.emoji),
    peakTime: peakTime(stats.hours, material.japanese),
    brief: stats.postCount < WRAPPED_MIN_POSTS_FOR_REVIEW,
  };
}

/**
 * 総評の材料と一緒に固定する保存形。流行語大賞の候補（SEASON-18）も同じ時点で作って入れる。
 * 総評の生成（generateWrappedReview）は buzzword を読まない。
 */
export type StoredWrappedReviewInput = WrappedReviewInput & { buzzword?: WrappedBuzzwordInput };

export function buildStoredReviewInput(
  material: WrappedMaterial,
  stats: WrappedStats,
  year: number,
  background?: BuzzwordBackground,
): StoredWrappedReviewInput {
  return {
    ...buildWrappedReviewInput(material, stats, year),
    buzzword: pickBuzzwordCandidates({
      posts: material.posts,
      weeks: stats.weeks,
      timeZone: material.timeZone,
      japanese: material.japanese,
      background,
    }),
  };
}

/**
 * 流行語大賞の「珍しさ」の物差し（SEASON-18）。その年の全員の公開投稿から、言葉ごとの利用者数を数える。
 * 期間は固定後なので結果は変わらない。sweep のたびに作り直さないよう、プロセスの中で年ごとに持つ。
 * 2026-12 時点で全員ぶんの公開投稿は1.4万件ほどで、1回の計算は数秒で済む。
 */
const backgroundCache = new Map<number, Promise<BuzzwordBackground>>();

export async function loadBuzzwordBackground(year: number): Promise<BuzzwordBackground> {
  const root = alias(nagiPosts, "root");
  const rows = await db
    .select({ did: nagiPosts.did, text: nagiPosts.text })
    .from(nagiPosts)
    .leftJoin(root, eq(root.uri, nagiPosts.replyRootUri))
    .where(
      and(
        isNull(nagiPosts.deletedAt),
        eq(nagiPosts.kossori, false),
        eq(nagiPosts.appviewOnly, false),
        or(isNull(nagiPosts.replyRootUri), eq(sql`coalesce(${root.kossori}, false)`, false)),
        gte(nagiPosts.recordCreatedAt, wrappedPeriodStart(year)),
        lt(nagiPosts.recordCreatedAt, wrappedSnapshotAt(year)),
      ),
    );
  return buildBuzzwordBackground(rows);
}

function cachedBuzzwordBackground(year: number): Promise<BuzzwordBackground> {
  let cached = backgroundCache.get(year);
  if (!cached) {
    cached = loadBuzzwordBackground(year);
    // 失敗したら次の sweep で作り直す。
    cached.catch(() => backgroundCache.delete(year));
    backgroundCache.set(year, cached);
  }
  return cached;
}

/**
 * スナップショットを過ぎた年について、まだ行の無い登録者の集計を作る。
 * その年に公開投稿が1件も無い人には作らない（タブは「まとめているところ」のまま）。
 */
export async function sweepWrapped(year: number, now: Date, limit: number): Promise<number> {
  if (now.getTime() < wrappedSnapshotAt(year).getTime()) return 0;
  const candidates = await db
    .select({ did: nagiRegistrations.did })
    .from(nagiRegistrations)
    .where(
      notExists(
        db
          .select({ one: sql`1` })
          .from(nagiWrappedResults)
          .where(and(eq(nagiWrappedResults.did, nagiRegistrations.did), eq(nagiWrappedResults.year, year))),
      ),
    )
    .limit(limit);
  let created = 0;
  const background = candidates.length ? await cachedBuzzwordBackground(year) : undefined;
  for (const { did } of candidates) {
    const material = await loadWrappedMaterial(did, year);
    const stats = buildWrappedStats(material, year, did);
    // 投稿の無い人は「対象外」として行だけ作り、毎回の sweep で拾い直さない。
    await db
      .insert(nagiWrappedResults)
      .values({
        did,
        year,
        stats,
        reviewInput: stats.postCount ? buildStoredReviewInput(material, stats, year, background) : null,
        state: stats.postCount === 0 ? "empty" : "pending",
      })
      .onConflictDoNothing();
    if (stats.postCount > 0) created += 1;
  }
  return created;
}

/**
 * 流行語大賞を選んで保存する（SEASON-18）。総評より先に一度だけ作り、総評の再試行では作り直さない。
 * 生成に失敗しても総評は止めず、空配列（欄を出さない）にする。頻度だけの機械的な大賞には落とさない。
 */
async function writeWrappedBuzzwords(did: string, year: number, input: StoredWrappedReviewInput): Promise<void> {
  let buzzwords: unknown[] = [];
  if (input.buzzword?.candidates.length) {
    try {
      buzzwords = await generateWrappedBuzzwords(input.buzzword);
    } catch (error) {
      console.error("[NAGI_WRAPPED] buzzword generation failed:", error);
    }
  }
  await db
    .update(nagiWrappedResults)
    .set({ buzzwords, updatedAt: new Date() })
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)));
}

/** 1人ぶんの流行語大賞と総評を書く。材料は集計と同時に固定したものを使う。 */
export async function writeWrappedReview(did: string, year: number): Promise<void> {
  const [row] = await db
    .select({ reviewInput: nagiWrappedResults.reviewInput, buzzwords: nagiWrappedResults.buzzwords })
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)))
    .limit(1);
  if (!row?.reviewInput) throw new Error("wrapped review input missing");
  const input = row.reviewInput as StoredWrappedReviewInput;
  if (row.buzzwords === null) await writeWrappedBuzzwords(did, year, input);
  const review = await generateWrappedReview(input);
  await db
    .update(nagiWrappedResults)
    .set({
      review,
      reviewLang: input.japanese ? "ja" : "en",
      promptVersion: NAGI_WRAPPED_PROMPT_VERSION,
      state: "ready",
      leaseExpiresAt: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)));
}
