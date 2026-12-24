import {
  classifyImageCategory,
  creativeTextCue,
  isCreativeCategory,
  isHeavyDisclosure,
  isHomeDigestImageRouteLocal,
} from "@bsky-affirmative-bot/bot-brain/home-digest";
import { isOllamaConfigured } from "@bsky-affirmative-bot/bot-brain/ollama-chat";
import {
  db,
  isActivityAnalysisPaused,
  nagiActorInterestProbes,
  nagiActors,
  nagiPosts,
  nagiReactions,
  outsideActivityAnalysisPauses,
  pausedActivityAnalysisDids,
} from "@bsky-affirmative-bot/database";
import { bytes } from "@bsky-affirmative-bot/nagi-linkcard";
import { nagiPostMedia } from "@bsky-affirmative-bot/nagi-lexicon";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { selectHomeDigestCandidates, type PostRow } from "../../queries/timeline.js";
import { resolvePdsUrl } from "../../util/pds.js";
import {
  groupFeatures,
  groupPosts,
  reservedSection,
  selectDigestGroups,
  toStoredItems,
  type DigestPost,
  type GroupFeatures,
  type HomeDigestSection,
  type HomeDigestStoredItem,
} from "./select.js";

const DAY = 86_400_000;
/**
 * 1回の要約で読む投稿の上限。範囲は「最後に見たところから今まで」で区切らないので、
 * 何日も開かない人でもここまでは全部から選ぶ。評価では3日で最大約400件だった。
 * 超えたら新しい側を残し、件数だけをログに出す。
 */
export const HOME_DIGEST_CANDIDATE_LIMIT = 3000;
/** 1回の要約で画像モデルに見せる上限。評価では画像付きの1割強しか本文の語に当たらなかった。 */
const MAX_IMAGE_CLASSIFICATIONS = 8;
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * 画像の判定結果。投稿の URI と画像の CID ごとに覚える。再起動で消えるだけで、次の要約で作り直す。
 * 判定の結果は種類（creative か否か）だけで、本文や画像は持たない。
 */
const creativeCache = new Map<string, boolean>();
const CREATIVE_CACHE_LIMIT = 5_000;
function rememberCreative(key: string, value: boolean) {
  if (creativeCache.size >= CREATIVE_CACHE_LIMIT) {
    const oldest = creativeCache.keys().next().value;
    if (oldest !== undefined) creativeCache.delete(oldest);
  }
  creativeCache.set(key, value);
}

const didOf = (uri: string | null | undefined) => uri?.replace(/^at:\/\//, "").split("/")[0];

/** facet のリンクと外部リンク埋め込みの URL。 */
export function extractLinks(facets: unknown, embed: unknown): string[] {
  const links = new Set<string>();
  if (Array.isArray(facets)) {
    for (const facet of facets as any[]) {
      for (const feature of facet?.features ?? []) {
        if (typeof feature?.uri === "string" && /^https?:\/\//.test(feature.uri)) links.add(feature.uri);
      }
    }
  }
  const visit = (value: any) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.external?.uri === "string" && /^https?:\/\//.test(value.external.uri)) links.add(value.external.uri);
    if (value.media) visit(value.media);
  };
  visit(embed);
  return [...links];
}

/** facet のメンション先に閲覧者がいるか。 */
export function mentionsDid(facets: unknown, did: string): boolean {
  if (!Array.isArray(facets)) return false;
  return (facets as any[]).some((facet) =>
    (facet?.features ?? []).some(
      (feature: any) => feature?.did === did && String(feature?.$type ?? "").endsWith("#mention"),
    ),
  );
}

/**
 * 本文に `@handle` と書かれているか。ほかのアプリから届く投稿（贈り物の通知など）は、
 * メンションの facet を付けずに本文へ `@handle` だけを書くことがある（評価で見つかった）。
 */
export function mentionsHandleInText(text: string, handle: string | null | undefined): boolean {
  if (!handle) return false;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w.@-])@${escaped}(?![\\w-]|\\.[\\w])`, "i").test(text);
}

function toDigestPost(row: PostRow, viewerDid: string, viewerHandle: string | null): DigestPost {
  const post = row.post;
  const embed = (post.recordJson as any)?.embed;
  const images = Array.isArray(post.embedImages) ? post.embedImages.length : 0;
  return {
    uri: post.uri,
    did: post.did,
    text: post.text,
    indexedAt: post.indexedAt,
    replyRootUri: post.replyRootUri,
    replyParentUri: post.replyParentUri,
    quoteUri: post.quoteUri,
    images,
    video: post.embedVideo != null,
    links: extractLinks(post.facets, embed),
    embedding: Array.isArray(post.embedding) ? (post.embedding as number[]) : null,
    mentionsViewer: mentionsDid(post.facets, viewerDid) || mentionsHandleInText(post.text, viewerHandle),
  };
}

/** 最初の画像の blob。取れなければ undefined（創作物とは判定しない）。 */
async function loadFirstImage(row: PostRow): Promise<{ buffer: Buffer; mimeType: string; key: string } | undefined> {
  const { images } = nagiPostMedia((row.post.recordJson as any)?.embed);
  const image = images[0]?.image;
  const cid = image?.ref?.$link;
  const mimeType = typeof image?.mimeType === "string" ? image.mimeType : "image/jpeg";
  if (typeof cid !== "string" || !mimeType.startsWith("image/")) return undefined;
  const key = `${row.post.uri} ${cid}`;
  const url = await resolvePdsUrl(row.post.did);
  url.pathname = "/xrpc/com.atproto.sync.getBlob";
  url.searchParams.set("did", row.post.did);
  url.searchParams.set("cid", cid);
  const response = await safeFetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    return undefined;
  }
  return { buffer: Buffer.from(await bytes(response, MAX_IMAGE_BYTES)), mimeType, key };
}

/**
 * 創作物の判定（本文の語 ∧ 画像の種類）。評価で決めた組み合わせ（適合率 0.82・再現率 0.74）。
 * - 本文の語に当たらない投稿は画像を開かない。
 * - いまアクティビティ解析を止めている作者の画像は開かない（本文の語だけでは創作物にしない）。
 * - Ollama が無い・ルートがローカルでないときは判定しない（別枠に入らず、本枠で競う）。
 */
async function markCreative(posts: DigestPost[], rows: Map<string, PostRow>): Promise<void> {
  const cued = posts.filter((post) => post.images > 0 && creativeTextCue(post.text));
  if (!cued.length) return;
  if (!isOllamaConfigured() || !isHomeDigestImageRouteLocal()) return;
  const paused = await pausedActivityAnalysisDids(cued.map((post) => post.did));
  let budget = MAX_IMAGE_CLASSIFICATIONS;
  for (const post of cued) {
    if (paused.has(post.did)) continue;
    const row = rows.get(post.uri)!;
    const cid = nagiPostMedia((row.post.recordJson as any)?.embed).images[0]?.image?.ref?.$link;
    const cached = creativeCache.get(`${post.uri} ${cid}`);
    if (cached !== undefined) {
      post.creative = cached;
      continue;
    }
    if (budget <= 0) continue;
    budget -= 1;
    try {
      const image = await loadFirstImage(row);
      if (!image) continue;
      const category = await classifyImageCategory(image);
      if (category === null) continue;
      post.creative = isCreativeCategory(category);
      rememberCreative(image.key, post.creative);
    } catch (error) {
      console.warn("[WARN][HOME_DIGEST] image classification failed", error instanceof Error ? error.message : error);
    }
  }
}

/**
 * 珍しさの材料。範囲の開始より前30日の、作者ごとの投稿数。
 * こっそりのスレッドと、止めていた期間の投稿は数えない（時刻の比較は列どうしと型付きの演算子だけ）。
 */
async function priorPostCounts(dids: string[], rangeStart: Date): Promise<Map<string, number>> {
  if (!dids.length) return new Map();
  const rows = await db
    .select({ did: nagiPosts.did, count: sql<number>`count(*)::int` })
    .from(nagiPosts)
    .where(
      and(
        inArray(nagiPosts.did, dids),
        isNull(nagiPosts.deletedAt),
        gte(nagiPosts.indexedAt, new Date(rangeStart.getTime() - 30 * DAY)),
        lt(nagiPosts.indexedAt, rangeStart),
        sql`not exists (
          select 1 from nagi.posts as thread_root
          where thread_root.uri = coalesce(${nagiPosts.replyRootUri}, ${nagiPosts.uri}) and thread_root.kossori
        )`,
        outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt),
      ),
    )
    .groupBy(nagiPosts.did);
  return new Map(rows.map((row) => [row.did, row.count]));
}

/**
 * やり取りの履歴。範囲の開始より前90日の、閲覧者から作者へのリアクション・返信・引用の数。
 * リアクションの「数」は材料にしない決定（#423）だが、これは閲覧者本人が反応した回数で、人気ではない。
 */
async function interactionCounts(viewerDid: string, dids: string[], rangeStart: Date): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!dids.length) return counts;
  const since = new Date(rangeStart.getTime() - 90 * DAY);
  // at://<did>/<collection>/<rkey> の <did>。
  const subjectAuthor = sql<string>`split_part(${nagiReactions.subjectUri}, '/', 3)`;
  const [reactions, posts] = await Promise.all([
    db
      .select({ did: subjectAuthor, count: sql<number>`count(*)::int` })
      .from(nagiReactions)
      .where(
        and(
          eq(nagiReactions.did, viewerDid),
          gte(nagiReactions.createdAt, since),
          lt(nagiReactions.createdAt, rangeStart),
          sql`${subjectAuthor} = any(${sql.param(dids)}::text[])`,
        ),
      )
      .groupBy(subjectAuthor),
    db
      .select({ parent: nagiPosts.replyParentUri, quote: nagiPosts.quoteUri })
      .from(nagiPosts)
      .where(
        and(
          eq(nagiPosts.did, viewerDid),
          isNull(nagiPosts.deletedAt),
          gte(nagiPosts.indexedAt, since),
          lt(nagiPosts.indexedAt, rangeStart),
        ),
      ),
  ]);
  const wanted = new Set(dids);
  for (const row of reactions) counts.set(row.did, (counts.get(row.did) ?? 0) + row.count);
  for (const row of posts) {
    for (const did of new Set([didOf(row.parent), didOf(row.quote)])) {
      if (did && wanted.has(did)) counts.set(did, (counts.get(did) ?? 0) + 1);
    }
  }
  return counts;
}

/** 興味の材料。閲覧者がアクティビティ解析を止めていれば使わない（並び順が時刻と点数だけになる）。 */
async function viewerProbes(viewerDid: string): Promise<number[][]> {
  if (await isActivityAnalysisPaused(viewerDid)) return [];
  const rows = await db
    .select({ embedding: nagiActorInterestProbes.embedding })
    .from(nagiActorInterestProbes)
    .where(eq(nagiActorInterestProbes.did, viewerDid));
  return rows.map((row) => row.embedding as number[]);
}

export type HomeDigestCandidates = { rows: PostRow[]; rangeStart: Date; until: Date };

/** 範囲 (rangeStart, until] の材料を引く。止めていた期間に書かれた投稿は外す（#407）。 */
export async function loadHomeDigestCandidates(
  viewerDid: string,
  rangeStart: Date,
  until: Date,
): Promise<HomeDigestCandidates> {
  const rows = await selectHomeDigestCandidates({
    viewerDid,
    after: rangeStart,
    until,
    limit: HOME_DIGEST_CANDIDATE_LIMIT,
  });
  if (rows.length >= HOME_DIGEST_CANDIDATE_LIMIT)
    console.warn(`[WARN][HOME_DIGEST] candidates reached the limit (${HOME_DIGEST_CANDIDATE_LIMIT}); older posts are left out`);
  return { rows, rangeStart, until };
}

/** 候補から要約の中身を作る。候補が無ければ空。 */
export async function buildHomeDigestItems(
  viewerDid: string,
  candidates: HomeDigestCandidates,
): Promise<HomeDigestStoredItem[]> {
  const { rows, rangeStart } = candidates;
  if (!rows.length) return [];
  const [viewer] = await db
    .select({ handle: nagiActors.handle })
    .from(nagiActors)
    .where(eq(nagiActors.did, viewerDid))
    .limit(1);
  const rowsByUri = new Map(rows.map((row) => [row.post.uri, row]));
  const posts = rows.map((row) => toDigestPost(row, viewerDid, viewer?.handle ?? null));
  const authors = [...new Set(posts.map((post) => post.did))];
  const [prior, interactions, probes] = await Promise.all([
    priorPostCounts(authors, rangeStart),
    interactionCounts(viewerDid, authors, rangeStart),
    viewerProbes(viewerDid),
    markCreative(posts, rowsByUri),
  ]);
  const postsByUri = new Map(posts.map((post) => [post.uri, post]));
  const groups = groupPosts(posts, isHeavyDisclosure);
  const features = new Map<string, GroupFeatures>();
  const reserved = new Map<string, Exclude<HomeDigestSection, "main">>();
  for (const group of groups) {
    features.set(
      group.id,
      groupFeatures(group, { rangeStart, postsByUri, priorPostCounts: prior, interactionCounts: interactions, probes }),
    );
    const section = reservedSection(group, postsByUri, viewerDid);
    if (section) reserved.set(group.id, section);
  }
  return toStoredItems(selectDigestGroups(groups, features, reserved));
}
