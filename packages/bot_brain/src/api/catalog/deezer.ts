import { catalogRequesterFor } from "./request.js";
import { catalogImageUrl, type CatalogTrack } from "./types.js";

// Deezer の公開APIは「5秒に50回」。余裕を見て各プロセスで200msに1回までにする。
const DEEZER_INTERVAL_MS = 200;
const SEARCH_CACHE_MS = 24 * 60 * 60 * 1_000;

const deezerRequesters = catalogRequesterFor({
  service: "deezer",
  intervalMs: DEEZER_INTERVAL_MS,
  // 制限超過も 200 の本文 `{ error: { code: 4 } }` で返る。
  bodyError: (body) => {
    const error = (body as { error?: { code?: number; type?: string } } | null)?.error;
    if (!error) return null;
    return error.code === 4 ? "rate_limit" : `${error.type ?? "unknown"}_${error.code ?? "?"}`;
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
  const tracks = (body.data ?? []).flatMap((item, index): CatalogTrack[] => {
    const title = item.title?.trim();
    const artist = item.artist?.name?.trim();
    if (!title || !artist) return [];
    const imageUrl = catalogImageUrl(item.album?.cover_xl || item.album?.cover_big);
    return [{
      title, artist, rank: index + 1,
      ...(item.album?.title?.trim() ? { album: item.album.title.trim() } : {}),
      ...(imageUrl ? { imageUrl } : {}),
    }];
  });
  if (!options.fetchImpl) searchCache.set(url, { expiresAt: Date.now() + SEARCH_CACHE_MS, value: tracks });
  return tracks;
}
