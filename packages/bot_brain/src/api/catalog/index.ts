import { deezerRequester } from "./deezer.js";
import { itunesRequester } from "./itunes.js";

export * from "./types.js";
export * from "./request.js";
export * from "./artworkMatch.js";
export { getItunesTopSongs, itunesArtwork, searchItunesSongs } from "./itunes.js";
export { searchDeezerTracks } from "./deezer.js";
export * from "./songCard.js";

/**
 * iTunes のジャンル別ランキングの genre ID。対応が無いジャンル（vocaloid・city pop・idol・
 * visual kei・shibuya-kei など）は実績プールだけで扱う（2026-12-06 オーナー決定）。
 * 日本のストアの「ロック」「ヒップホップ/ラップ」は邦楽が中心なので j-rock / japanese hip-hop に充てる。
 */
export const ITUNES_GENRE_IDS = {
  jp: { "j-pop": 27, anime: 29, "j-rock": 21, "japanese hip-hop": 18 } as Record<string, number>,
  us: {
    pop: 14, rock: 21, indie: 20, "hip-hop": 18, electronic: 7, folk: 10, jazz: 11, "r&b": 15,
    classical: 5, reggae: 24, country: 6,
  } as Record<string, number>,
};

/** iTunes と Deezer のどちらかが使えれば true。両方が遮断中なら選曲を始めない。 */
export function isCatalogAvailable(): boolean {
  return itunesRequester.isAvailable() || deezerRequester.isAvailable();
}
