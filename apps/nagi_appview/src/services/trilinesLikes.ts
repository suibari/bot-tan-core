import { TRILINES } from "@bsky-affirmative-bot/nagi-lexicon";

/**
 * 3行日記に TriLinesAt の♡（like レコード）が1件以上付いているかを Constellation で調べる。
 *
 * - 照会は `blue.microcosm.links.getBacklinksCount`（`{ total: number }` を返す）。
 *   like の `subject.uri` が日記の AT URI を指しているレコードを数える。
 * - 旧コレクション `blue.trilinesat.like` も同じ照会を1本足すだけなので一緒に数える
 *   （TriLinesAt の getEntryLikes と同じ扱い）。
 * - 自分の日記への自分の♡も除外しない（件数だけを見る）。
 * - 「ある」は長く、「無い」は短くキャッシュする。照会に失敗したら undefined を返し、
 *   キャッシュもしない（投稿表示は止めない）。
 */
export const CONSTELLATION_ORIGIN = "https://constellation.microcosm.blue";
/** TriLinesAt が読み取り専用で数え続けている旧 NSID の like。 */
export const LEGACY_TRILINES_LIKE = "blue.trilinesat.like";
export const TRILINES_LIKE_COLLECTIONS = [
  TRILINES.like,
  LEGACY_TRILINES_LIKE,
] as const;

/** ♡は外されることが少ないので長め。 */
export const LIKED_TTL_MS = 6 * 60 * 60_000;
/** まだ♡が無い日記は、付いたらすぐ出したいので短め。 */
export const NOT_LIKED_TTL_MS = 3 * 60_000;
/** 投稿ビューの組み立てを待たせる上限。超えたらラベルなしで返す。 */
export const LOOKUP_TIMEOUT_MS = 1_500;
const MAX_CACHE_ENTRIES = 5_000;

type FetchLike = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export function backlinksCountUrl(subject: string, collection: string): string {
  const url = new URL("/xrpc/blue.microcosm.links.getBacklinksCount", CONSTELLATION_ORIGIN);
  url.searchParams.set("subject", subject);
  url.searchParams.set("source", `${collection}:subject.uri`);
  return url.toString();
}

export function createTrilinesLikeLookup(
  deps: {
    fetch?: FetchLike;
    now?: () => number;
    timeoutMs?: number;
  } = {},
) {
  const fetchImpl: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const cache = new Map<string, { liked: boolean; expiresAt: number }>();
  const inFlight = new Map<string, Promise<boolean | undefined>>();

  async function countIn(uri: string, collection: string): Promise<number> {
    const res = await fetchImpl(backlinksCountUrl(uri, collection), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`constellation ${res.status}`);
    const total = ((await res.json()) as { total?: unknown } | null)?.total;
    if (typeof total !== "number" || !Number.isFinite(total))
      throw new Error("constellation: invalid total");
    return total;
  }

  async function lookupOne(uri: string): Promise<boolean | undefined> {
    const results = await Promise.allSettled(
      TRILINES_LIKE_COLLECTIONS.map((collection) => countIn(uri, collection)),
    );
    // どちらか一方でも♡があれば、もう片方の失敗にかかわらず「ある」と言える。
    let liked: boolean | undefined = results.some(
      (r) => r.status === "fulfilled" && r.value > 0,
    );
    if (!liked && results.some((r) => r.status === "rejected")) liked = undefined;
    if (liked === undefined) return undefined;
    if (cache.size >= MAX_CACHE_ENTRIES) {
      // 挿入順で最も古いものから捨てる。
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.delete(uri);
    cache.set(uri, {
      liked,
      expiresAt: now() + (liked ? LIKED_TTL_MS : NOT_LIKED_TTL_MS),
    });
    return liked;
  }

  function lookup(uri: string): Promise<boolean | undefined> {
    const cached = cache.get(uri);
    if (cached && cached.expiresAt > now()) return Promise.resolve(cached.liked);
    const pending = inFlight.get(uri);
    if (pending) return pending;
    const promise = lookupOne(uri)
      .catch(() => undefined)
      .finally(() => inFlight.delete(uri));
    inFlight.set(uri, promise);
    return promise;
  }

  /** 日記の URI ごとの♡有無。照会できなかった URI は入らない。 */
  async function getLikedMap(uris: string[]): Promise<Map<string, boolean>> {
    const unique = [
      ...new Set(uris.filter((uri) => uri.split("/")[3] === TRILINES.diary)),
    ];
    const entries = await Promise.all(
      unique.map(async (uri) => [uri, await lookup(uri)] as const),
    );
    const map = new Map<string, boolean>();
    for (const [uri, liked] of entries) if (liked !== undefined) map.set(uri, liked);
    return map;
  }

  return { lookup, getLikedMap, clear: () => cache.clear() };
}

const defaultLookup = createTrilinesLikeLookup();
export const getTrilinesLikedMap = defaultLookup.getLikedMap;
