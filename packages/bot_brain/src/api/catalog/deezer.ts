import { catalogRequesterFor } from "./request.js";
import { catalogImageUrl, catalogText, type CatalogTrack } from "./types.js";

// Deezer の公開APIは「5秒に50回」。余裕を見て各プロセスで200msに1回までにする。
const DEEZER_INTERVAL_MS = 200;
const SEARCH_CACHE_MS = 24 * 60 * 60 * 1_000;

const deezerRequesters = catalogRequesterFor({
  service: "deezer",
  intervalMs: DEEZER_INTERVAL_MS,
  // 制限超過も 200 の本文 `{ error: { code: 4 } }` で返る。
  bodyError: (body) => {
    const error = (body as { error?: { code?: number } } | null)?.error;
    if (!error) return null;
    return error.code === 4 ? "rate_limit" : Number.isSafeInteger(error.code) ? `code_${error.code}` : "unknown";
  },
});
export const deezerRequester = deezerRequesters.production;

const searchCache = new Map<string, { expiresAt: number; value: CatalogTrack[] }>();

interface DeezerSearchResponse {
  data?: Array<{
    title?: string;
    artist?: { name?: string };
    album?: { title?: string; cover_xl?: string; cover_big?: string };
  }>;
}

/** 曲を検索する。ジャケットの照合で iTunes の取りこぼしを補う。 */
export async function searchDeezerTracks(
  query: string,
  options: { limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<CatalogTrack[]> {
  const normalized = query.trim();
  if (!normalized) return [];
  const limit = Math.min(50, Math.max(1, options.limit ?? 25));
  const url = `https://api.deezer.com/search?${new URLSearchParams({ q: normalized, limit: String(limit) })}`;
  if (!options.fetchImpl) {
    const hit = searchCache.get(url);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
  }
  const body = await deezerRequesters.forFetch(options.fetchImpl)<DeezerSearchResponse>("search.track", url, options.fetchImpl);
  const entries = Array.isArray(body.data) ? body.data.slice(0, limit) : [];
  const tracks = entries.flatMap((item, index): CatalogTrack[] => {
    const title = catalogText(item?.title);
    const artist = catalogText(item?.artist?.name);
    if (!title || !artist) return [];
    const imageUrl = catalogImageUrl(item.album?.cover_xl || item.album?.cover_big);
    const album = catalogText(item.album?.title);
    return [{
      title, artist, rank: index + 1,
      ...(album ? { album } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    }];
  });
  if (!options.fetchImpl) searchCache.set(url, { expiresAt: Date.now() + SEARCH_CACHE_MS, value: tracks });
  return tracks;
}
