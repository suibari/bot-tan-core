import {
  computeWrappedStats,
  localParts,
  wrappedPeriodStart,
  wrappedSnapshotAt,
  type InteractionEvent,
  type WrappedPostInput,
  type WrappedStats,
} from "@bsky-affirmative-bot/shared-configs";
import { and, asc, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { outsideActivityAnalysisPauses } from "./activityAnalysis.js";
import { db } from "./db.js";
import {
  nagiDiaryDayPreferences,
  nagiPostMoods,
  nagiPosts,
  nagiProfiles,
  nagiReactions,
} from "./nagiSchema.js";

/**
 * ふりかえり（nagi_client openspec SEASON-04/05）の材料の読み取りと集計。
 *
 * 本番の生成（nagi_bot_server の NagiWrappedFeature）と、運営者だけの公開前プレビュー
 * （nagi_appview の getWrapped preview）が同じ条件で数えるよう、ここに1つだけ置く。
 * 読み取りだけで、書き込みはしない。
 */

const DEFAULT_TIMEZONE = "Asia/Tokyo";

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
    outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt),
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
          outsideActivityAnalysisPauses(nagiReactions.did, nagiReactions.createdAt),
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
          // アクティビティ解析を止めていた期間（#407）の投稿・リアクションは、再開した後も数えない。
          outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt),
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
          outsideActivityAnalysisPauses(nagiReactions.did, nagiReactions.createdAt),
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
