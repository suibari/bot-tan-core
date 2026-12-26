import {
  activityAnalysisActiveNow,
  buildWrappedStats,
  db,
  loadWrappedMaterial,
  nagiRegistrations,
  nagiWrappedResults,
  type WrappedMaterial,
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
  localParts,
  selectBuzzwordPosts,
  wrappedSnapshotAt,
  type WrappedBuzzword,
  type WrappedBuzzwordInput,
  type WrappedStats,
} from "@bsky-affirmative-bot/shared-configs";
import { and, eq, notExists, sql } from "drizzle-orm";

// 材料の読み取りと集計は、運営者のプレビュー（nagi_appview）と共有するため database にある。
export { buildWrappedStats, loadWrappedMaterial, wrappedRange, type WrappedMaterial } from "@bsky-affirmative-bot/database";

/**
 * ふりかえり（nagi_client openspec SEASON-04/05）。
 *
 * 12/25 24:00 JST を過ぎたら、その年に公開投稿のある登録者ぶんの集計を作り（sweep）、
 * 1件ずつ botたんの総評を書く。集計は作った時点で固定し、作り直さない。
 */

/** 1か月から総評の材料に渡す抜粋の数と長さ。 */
const EXCERPTS_PER_MONTH = 6;
const EXCERPT_MAX_CHARS = 140;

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
 * 総評の材料と一緒に固定する保存形。流行語大賞の材料の投稿（SEASON-25）も同じ時点で選んで入れる。
 * 総評の生成（generateWrappedReview）は buzzword を読まない。
 */
export type StoredWrappedReviewInput = WrappedReviewInput & { buzzword?: WrappedBuzzwordInput };

export function buildStoredReviewInput(material: WrappedMaterial, stats: WrappedStats, year: number): StoredWrappedReviewInput {
  return {
    ...buildWrappedReviewInput(material, stats, year),
    buzzword: selectBuzzwordPosts({
      posts: material.posts,
      weeks: stats.weeks,
      timeZone: material.timeZone,
      japanese: material.japanese,
    }),
  };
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
      and(
        notExists(
          db
            .select({ one: sql`1` })
            .from(nagiWrappedResults)
            .where(and(eq(nagiWrappedResults.did, nagiRegistrations.did), eq(nagiWrappedResults.year, year))),
        ),
        // アクティビティ解析を止めている人（#407）の集計は作らない。再開したら、その時点で作る。
        activityAnalysisActiveNow(nagiRegistrations.did),
      ),
    )
    .limit(limit);
  let created = 0;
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
        reviewInput: stats.postCount ? buildStoredReviewInput(material, stats, year) : null,
        state: stats.postCount === 0 ? "empty" : "pending",
      })
      .onConflictDoNothing();
    if (stats.postCount > 0) created += 1;
  }
  return created;
}

/**
 * 流行語大賞を選ぶ（SEASON-25）。生成に失敗しても総評は止めず、空配列（欄を出さない）にする。
 * 頻度だけの機械的な大賞には落とさない。本番の保存（writeWrappedBuzzwords）と運営者のプレビュー
 * （generateWrappedPreviewTexts）が同じものを使う。
 */
export async function selectWrappedBuzzwords(
  input: StoredWrappedReviewInput,
  generate: typeof generateWrappedBuzzwords = generateWrappedBuzzwords,
): Promise<WrappedBuzzword[]> {
  if (!input.buzzword?.posts?.length) return [];
  try {
    return await generate(input.buzzword);
  } catch (error) {
    console.error("[NAGI_WRAPPED] buzzword generation failed:", error);
    return [];
  }
}

/** 流行語大賞を選んで保存する。総評より先に一度だけ作り、総評の再試行では作り直さない。 */
async function writeWrappedBuzzwords(did: string, year: number, input: StoredWrappedReviewInput): Promise<void> {
  const buzzwords = await selectWrappedBuzzwords(input);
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

/** 運営者のプレビューで仮に書いた総評と流行語大賞。保存しない（wrappedPreviewCache.ts のメモリにだけ置く）。 */
export type WrappedPreviewTexts = {
  review?: string;
  reviewLang?: "ja" | "en";
  buzzwords: WrappedBuzzword[];
};

/** テストで LLM の呼び出しを差し替えるための口。既定は本番と同じ生成。 */
export type WrappedTextGenerators = {
  review: typeof generateWrappedReview;
  buzzwords: typeof generateWrappedBuzzwords;
};

/**
 * 運営者の公開前プレビュー（docs/seasonal-preview.md）の総評と流行語大賞。**何も書かない。**
 *
 * 材料（loadWrappedMaterial → buildWrappedStats → buildStoredReviewInput）も生成（selectWrappedBuzzwords →
 * generateWrappedReview）も本番の writeWrappedReview と同じ関数を通し、プロンプトと選び方を二重に持たない。
 * 違いは保存しないことと、総評の再試行（本番は最大5回のバックオフ）をしないことだけ。総評が書けなければ投げる。
 */
export async function generateWrappedPreviewTexts(
  did: string,
  year: number,
  generators: WrappedTextGenerators = { review: generateWrappedReview, buzzwords: generateWrappedBuzzwords },
): Promise<WrappedPreviewTexts> {
  const material = await loadWrappedMaterial(did, year);
  const stats = buildWrappedStats(material, year, did);
  if (!stats.postCount) return { buzzwords: [] };
  const input = buildStoredReviewInput(material, stats, year);
  const buzzwords = await selectWrappedBuzzwords(input, generators.buzzwords);
  const review = await generators.review(input);
  return { review, reviewLang: input.japanese ? "ja" : "en", buzzwords };
}
