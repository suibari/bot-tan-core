import { catalogRequesterFor } from "./request.js";
import { catalogImageUrl, catalogText, type CatalogTrack } from "./types.js";

// Apple は「おおむね1分20回」としか公表していない（iTunes Search API）。
// 同じIPの別プロセスにも余裕を残すため、各プロセスで3秒に1回までにする。
const ITUNES_INTERVAL_MS = 3_000;
const SEARCH_CACHE_MS = 24 * 60 * 60 * 1_000;
const CHART_CACHE_MS = 6 * 60 * 60 * 1_000;

const itunesRequesters = catalogRequesterFor({
  service: "itunes",
  intervalMs: ITUNES_INTERVAL_MS,
  // Apple は制限超過を 403 で返すことがある。
  rateLimitStatuses: [403, 429],
});
export const itunesRequester = itunesRequesters.production;

type CacheEntry<T> = { expiresAt: number; value: T };
const searchCache = new Map<string, CacheEntry<CatalogTrack[]>>();
const chartCache = new Map<string, CacheEntry<CatalogTrack[]>>();

function cached<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

/** artworkUrl100 などのサイズ指定を 600px に差し替える。mzstatic は任意サイズを返す。 */
export function itunesArtwork(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return catalogImageUrl(value.replace(/\/\d+x\d+bb\.\w+$/u, "/600x600bb.jpg"));
}

export interface ItunesOptions {
  country?: "jp" | "us";
  limit?: number;
  /** artistTerm なら歌手名だけ、songTerm なら曲名だけを検索する。 */
  attribute?: "artistTerm" | "songTerm";
  fetchImpl?: typeof fetch;
}

interface ItunesSearchResponse {
  results?: Array<{
    trackName?: string;
    artistName?: string;
    collectionName?: string;
    artworkUrl100?: string;
    primaryGenreName?: string;
  }>;
}

/** 曲を検索する。日本のストアはアニメ・J-POP の表記（漢字・かな）に強い。 */
export async function searchItunesSongs(term: string, options: ItunesOptions = {}): Promise<CatalogTrack[]> {
  const normalized = term.trim();
  if (!normalized) return [];
  const country = options.country ?? "jp";
  const limit = Math.min(50, Math.max(1, options.limit ?? 25));
  const params = new URLSearchParams({
    term: normalized, country, media: "music", entity: "song", limit: String(limit),
    ...(options.attribute ? { attribute: options.attribute } : {}),
  });
  const url = `https://itunes.apple.com/search?${params}`;
  if (!options.fetchImpl) {
    const hit = cached(searchCache, url);
    if (hit) return hit;
  }
  const body = await itunesRequesters.forFetch(options.fetchImpl)<ItunesSearchResponse>(
    options.attribute === "artistTerm" ? "search.artist_songs" : "search.song", url, options.fetchImpl);
  const entries = Array.isArray(body.results) ? body.results.slice(0, limit) : [];
  const tracks = entries.flatMap((item, index): CatalogTrack[] => {
    const title = catalogText(item?.trackName);
    const artist = catalogText(item?.artistName);
    if (!title || !artist) return [];
    const imageUrl = itunesArtwork(item.artworkUrl100);
    const album = catalogText(item.collectionName);
    const genre = catalogText(item.primaryGenreName);
    return [{
      title, artist, rank: index + 1,
      ...(album ? { album } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(genre ? { genre } : {}),
    }];
  });
  if (!options.fetchImpl) searchCache.set(url, { expiresAt: Date.now() + SEARCH_CACHE_MS, value: tracks });
  return tracks;
}

interface ItunesChartResponse {
  feed?: {
    entry?: ItunesChartEntry[] | ItunesChartEntry;
  };
}

interface ItunesChartEntry {
  "im:name"?: { label?: string };
  "im:artist"?: { label?: string };
  "im:image"?: Array<{ label?: string }>;
  "im:collection"?: { "im:name"?: { label?: string } };
  category?: { attributes?: { label?: string } };
}

/**
 * ストアのジャンル別ランキング（旧 RSS）。キー不要。
 * 新しい RSS（rss.applemarketingtools.com の v2）は 2026-12 時点で空を返すので使わない。
 */
export async function getItunesTopSongs(
  genreId: number,
  options: Pick<ItunesOptions, "country" | "limit" | "fetchImpl"> = {},
): Promise<CatalogTrack[]> {
  const country = options.country ?? "jp";
  const limit = Math.min(100, Math.max(1, options.limit ?? 100));
  const url = `https://itunes.apple.com/${country}/rss/topsongs/limit=${limit}/genre=${genreId}/json`;
  if (!options.fetchImpl) {
    const hit = cached(chartCache, url);
    if (hit) return hit;
  }
  const body = await itunesRequesters.forFetch(options.fetchImpl)<ItunesChartResponse>("chart.top_songs", url, options.fetchImpl);
  const raw = body.feed?.entry;
  const entries = Array.isArray(raw) ? raw.slice(0, limit) : raw ? [raw] : [];
  const tracks = entries.flatMap((entry, index): CatalogTrack[] => {
    const title = catalogText(entry?.["im:name"]?.label);
    const artist = catalogText(entry?.["im:artist"]?.label);
    if (!title || !artist) return [];
    const images = entry["im:image"];
    const imageUrl = Array.isArray(images) ? itunesArtwork(images.at(-1)?.label) : undefined;
    const album = catalogText(entry["im:collection"]?.["im:name"]?.label);
    const genre = catalogText(entry.category?.attributes?.label);
    return [{
      title, artist, rank: index + 1,
      ...(album ? { album } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(genre ? { genre } : {}),
    }];
  });
  if (!options.fetchImpl) chartCache.set(url, { expiresAt: Date.now() + CHART_CACHE_MS, value: tracks });
  return tracks;
}
