import { config } from "../config.js";

/**
 * Bluesky の過去投稿から感情グラフの初期表示を作る（nagi_client#365）ための、本人の投稿の取得。
 *
 * 公開 AppView の app.bsky.feed.getAuthorFeed（filter=posts_with_replies）を読む。
 * PDS の listRecords ではなく AppView を読むのは、モデレーションラベルを見て除外するため
 * （オーナー決定: ラベル付き投稿は除外）。認証は要らない（本人の公開投稿だけを読む）。
 */

/** 対象期間（オーナー決定 2026-12-09）。 */
export const BLUESKY_MOOD_WINDOW_DAYS = 90;
/** 対象件数の上限（同上）。 */
export const BLUESKY_MOOD_MAX_POSTS = 300;
/** これ未満なら作らない（同上、目安5件）。 */
export const BLUESKY_MOOD_MIN_POSTS = 5;

/** 1ページ100件 × 最大10ページ。リポストばかりの人で延々とページを繰らないための上限。 */
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;
const FETCH_TIMEOUT_MS = 15_000;
/** 未来の createdAt（時計ずれ・偽装）は弾く。 */
const FUTURE_SKEW_MS = 5 * 60_000;

export type BlueskyMoodPost = { uri: string; createdAt: Date; text: string };

/** getAuthorFeed の feed の1項目のうち、ここで読む部分。 */
type FeedItem = {
  post?: {
    uri?: unknown;
    author?: { did?: unknown };
    record?: unknown;
    labels?: unknown;
    indexedAt?: unknown;
  };
  reason?: unknown;
};

/** Nagi からのクロスポストを除くための目印（Nagi の投稿レコードの crosspost）。 */
export type CrosspostExclusion = {
  /** クロスポストで作られた Bluesky 投稿（root・tail）の URI。 */
  uris: Set<string>;
  /** 分割クロスポストのスレッドの先頭。途中の投稿は URI が残っていないので、返信の root で弾く。 */
  threadRoots: Set<string>;
};

export class BlueskyFetchError extends Error {
  constructor(
    message: string,
    /** 再試行しても直らない（アカウントが無い等）なら true。 */
    public permanent: boolean,
  ) {
    super(message);
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

function parseTime(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function hasLabels(post: FeedItem["post"], record: Record<string, unknown>): boolean {
  if (Array.isArray(post?.labels) && post.labels.length > 0) return true;
  // セルフラベルは AppView の labels にも載るが、念のためレコード側も見る。
  const selfLabels = asRecord(record.labels)?.values;
  return Array.isArray(selfLabels) && selfLabels.length > 0;
}

/**
 * 1ページ分の feed から対象の投稿を選ぶ。本人の投稿（返信・引用を含む）だけで、
 * リポスト・ラベル付き・期間外・Nagi からのクロスポストは除く。
 */
export function selectBlueskyMoodPosts(
  feed: readonly unknown[],
  opts: { did: string; since: Date; now: Date; crossposts?: CrosspostExclusion },
): BlueskyMoodPost[] {
  const posts: BlueskyMoodPost[] = [];
  for (const raw of feed) {
    const item = raw as FeedItem;
    if (item.reason) continue; // リポスト（とピン留め）
    const post = item.post;
    if (!post || post.author?.did !== opts.did) continue;
    if (typeof post.uri !== "string" || !post.uri.startsWith(`at://${opts.did}/app.bsky.feed.post/`))
      continue;
    const record = asRecord(post.record);
    if (!record) continue;
    if (hasLabels(post, record)) continue;
    const createdAt = parseTime(record.createdAt);
    if (!createdAt) continue;
    if (createdAt < opts.since || createdAt.getTime() > opts.now.getTime() + FUTURE_SKEW_MS)
      continue;
    if (opts.crossposts?.uris.has(post.uri)) continue;
    const replyRoot = asRecord(asRecord(record.reply)?.root)?.uri;
    if (typeof replyRoot === "string" && opts.crossposts?.threadRoots.has(replyRoot)) continue;
    const text = typeof record.text === "string" ? record.text.trim() : "";
    // 本文の無い投稿（画像だけ等）は採点できない（画像はモデルに渡さない）。件数にも数えない。
    if (!text) continue;
    posts.push({ uri: post.uri, createdAt, text });
  }
  return posts;
}

/** ページの最後の項目の indexedAt。フィードはこの順に並ぶので、期間より古ければそこで止める。 */
function oldestIndexedAt(feed: readonly unknown[]): Date | undefined {
  for (let i = feed.length - 1; i >= 0; i -= 1) {
    const at = parseTime((feed[i] as FeedItem).post?.indexedAt);
    if (at) return at;
  }
  return undefined;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * 本人の対象投稿を新しい順に最大300件取る。since より古いページに入ったら止める。
 */
export async function fetchBlueskyMoodPosts(
  did: string,
  opts: { since: Date; now: Date; crossposts?: CrosspostExclusion; fetchImpl?: FetchLike },
): Promise<BlueskyMoodPost[]> {
  const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const posts: BlueskyMoodPost[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${config.blueskyPublicApiUrl}/xrpc/app.bsky.feed.getAuthorFeed`);
    url.searchParams.set("actor", did);
    url.searchParams.set("filter", "posts_with_replies");
    url.searchParams.set("limit", String(PAGE_LIMIT));
    url.searchParams.set("includePins", "false");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetchImpl(url.toString(), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
      await response.body?.cancel().catch(() => {});
      // 400 はアカウントが無い・停止・ブロック等。何度叩いても変わらない。
      throw new BlueskyFetchError(
        `getAuthorFeed HTTP ${response.status}${body?.error ? ` ${body.error}` : ""}`,
        response.status === 400,
      );
    }
    const data = (await response.json()) as { feed?: unknown; cursor?: unknown };
    const feed = Array.isArray(data.feed) ? data.feed : [];
    for (const post of selectBlueskyMoodPosts(feed, { did, ...opts })) {
      if (seen.has(post.uri)) continue;
      seen.add(post.uri);
      posts.push(post);
      if (posts.length >= BLUESKY_MOOD_MAX_POSTS) return posts;
    }
    const oldest = oldestIndexedAt(feed);
    if (!feed.length || typeof data.cursor !== "string" || (oldest && oldest < opts.since))
      break;
    cursor = data.cursor;
  }
  return posts;
}
