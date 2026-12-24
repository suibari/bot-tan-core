import {
  classifyImageCategory,
  creativeTextCue,
  isCreativeCategory,
  isHeavyDisclosure,
  isHomeDigestImageRouteLocal,
} from "@bsky-affirmative-bot/bot-brain/home-digest";
import {
  isHomeDigestSummaryRouteLocal,
  summarizeDigestItem,
  type DigestSummaryInput,
} from "@bsky-affirmative-bot/bot-brain/home-digest-summary";
import { isOllamaConfigured } from "@bsky-affirmative-bot/bot-brain/ollama-chat";
import {
  db,
  isActivityAnalysisPaused,
  nagiActorInterestProbes,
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
import { hasContentWarning } from "../../util/contentWarning.js";
import { resolvePdsUrl } from "../../util/pds.js";
import {
  groupFeatures,
  groupPosts,
  notifiesViewer,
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

function toDigestPost(row: PostRow): DigestPost {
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
  const all = await selectHomeDigestCandidates({
    viewerDid,
    after: rangeStart,
    until,
    limit: HOME_DIGEST_CANDIDATE_LIMIT,
  });
  // 通知で見られる投稿（返信・メンション）は載せない。未読の件数にも数えない（オーナー決定 2026-12-24）。
  const rows = all.filter((row) => !notifiesViewer(row.post, viewerDid));
  if (all.length >= HOME_DIGEST_CANDIDATE_LIMIT)
    console.warn(`[WARN][HOME_DIGEST] candidates reached the limit (${HOME_DIGEST_CANDIDATE_LIMIT}); older posts are left out`);
  return { rows, rangeStart, until };
}

/** 伏せる投稿（警告・伏せ字・ラベル・こっそり）。本文をまとめに出さないので、1文にもしない。 */
function maskedPost(row: PostRow): boolean {
  const post = row.post;
  return (
    post.kossori ||
    (post.recordJson as any)?.cwRestricted === true ||
    hasContentWarning(post.text) ||
    post.moderationLabels.length > 0 ||
    post.selfLabels.length > 0
  );
}

function linkCardsOf(row: PostRow): DigestSummaryInput["posts"][number]["links"] {
  const cards = (row.post.recordJson as any)?.linkCards;
  if (!Array.isArray(cards)) return [];
  return cards.flatMap((card: any) => {
    if (typeof card?.uri !== "string" || typeof card?.title !== "string") return [];
    try {
      const host = new URL(card.uri).host;
      return [{ title: card.title, host, ...(typeof card.description === "string" ? { description: card.description } : {}) }];
    } catch {
      return [];
    }
  });
}

/**
 * 選んだ個に botたんの1文を付ける（2026-12-24 オーナー決定）。作れなかった個は今の形のまま。
 * - Ollama が無い・ルートがローカルでないときは付けない。
 * - 同じ投稿の組を前の要約で書いていれば、それを使い回す（作り直しのたびに書き直さない）。
 * - 1文にするのは代表の作者の投稿だけ（人をまたぐ個は、代表の人の分を伝える）。
 * - いまアクティビティ解析を止めている作者、伏せる投稿を含む個には付けない。
 */
async function addSummaries(
  items: HomeDigestStoredItem[],
  rowsByUri: ReadonlyMap<string, PostRow>,
  previous: readonly HomeDigestStoredItem[],
  now: Date,
): Promise<void> {
  if (!items.length || !isOllamaConfigured() || !isHomeDigestSummaryRouteLocal()) return;
  const keyOf = (item: HomeDigestStoredItem) => item.postUris.join(" ");
  const reusable = new Map(previous.filter((item) => item.summary).map((item) => [keyOf(item), item.summary!]));
  const avoid: string[] = [];
  for (const item of items) {
    const reused = reusable.get(keyOf(item));
    if (reused) {
      item.summary = reused;
      avoid.push(reused.ending);
    }
  }
  const pending = items.filter((item) => !item.summary);
  if (!pending.length) return;
  const paused = await pausedActivityAnalysisDids([...new Set(pending.flatMap((item) => item.authorDids))]);
  const parentUris = [
    ...new Set(
      pending.flatMap((item) => item.postUris.map((uri) => rowsByUri.get(uri)?.post.replyParentUri).filter((uri): uri is string => !!uri)),
    ),
  ];
  const parents = parentUris.length
    ? await db
        .select({ uri: nagiPosts.uri, text: nagiPosts.text, kossori: nagiPosts.kossori, recordJson: nagiPosts.recordJson })
        .from(nagiPosts)
        .where(and(inArray(nagiPosts.uri, parentUris), isNull(nagiPosts.deletedAt)))
    : [];
  // 返信先は意味を取るためだけに渡す。こっそり・伏せた返信先は渡さない。
  const parentText = new Map(
    parents
      .filter((p) => !p.kossori && (p.recordJson as any)?.cwRestricted !== true && !hasContentWarning(p.text))
      .map((p) => [p.uri, p.text]),
  );
  for (const item of pending) {
    const representative = rowsByUri.get(item.representativeUri);
    if (!representative) continue;
    const author = representative.post.did;
    const rows = item.postUris.map((uri) => rowsByUri.get(uri)).filter((row): row is PostRow => row?.post.did === author);
    if (!rows.length || paused.has(author) || rows.some(maskedPost)) continue;
    const input: DigestSummaryInput = {
      authorName: representative.profile?.displayName || representative.actor?.handle || "",
      heavy: item.heavy,
      posts: rows.map((row) => ({
        text: row.post.text,
        at: row.post.indexedAt,
        parentText: row.post.replyParentUri ? (parentText.get(row.post.replyParentUri) ?? null) : null,
        links: linkCardsOf(row),
        images: Array.isArray(row.post.embedImages) ? row.post.embedImages.length : 0,
      })),
    };
    if (!input.authorName) continue;
    try {
      const summary = await summarizeDigestItem(input, { now, avoid });
      if (!summary) continue;
      item.summary = { body: summary.body, ending: summary.ending };
      avoid.push(summary.ending);
    } catch (error) {
      console.warn("[WARN][HOME_DIGEST] summary failed", error instanceof Error ? error.message : error);
    }
  }
}

/** 候補から要約の中身を作る。候補が無ければ空。previous は作り直す前の要約（1文の使い回しに使う）。 */
export async function buildHomeDigestItems(
  viewerDid: string,
  candidates: HomeDigestCandidates,
  options: { previous?: readonly HomeDigestStoredItem[]; now?: Date } = {},
): Promise<HomeDigestStoredItem[]> {
  const { rows, rangeStart } = candidates;
  if (!rows.length) return [];
  const rowsByUri = new Map(rows.map((row) => [row.post.uri, row]));
  const posts = rows.map((row) => toDigestPost(row));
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
    const section = reservedSection(group, postsByUri);
    if (section) reserved.set(group.id, section);
  }
  const items = toStoredItems(selectDigestGroups(groups, features, reserved));
  await addSummaries(items, rowsByUri, options.previous ?? [], options.now ?? new Date());
  return items;
}
