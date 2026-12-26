import { spotifySearchUrl } from "@bsky-affirmative-bot/shared-configs";
import { pickArtwork, type ArtworkCandidate } from "./artworkMatch.js";
import { searchDeezerTracks } from "./deezer.js";
import { searchItunesSongs } from "./itunes.js";
import { storeCountry, type CatalogLanguage, type CatalogTrack } from "./types.js";

/** DJ とラジオで見せる曲カード。ジャケットと再生先がそろった曲だけを作る。 */
export interface SongCard {
  title: string;
  artist: string;
  songUrl: string;
  thumbnailUrl: string;
  album?: string;
  genre?: string;
}

const CARD_CACHE_MS = 24 * 60 * 60 * 1_000;
const MISS_CACHE_MS = 6 * 60 * 60 * 1_000;
const cardCache = new Map<string, { expiresAt: number; value: SongCard | null }>();

const toCard = (track: Pick<CatalogTrack, "title" | "artist" | "album" | "genre">, imageUrl: string): SongCard => ({
  title: track.title,
  artist: track.artist,
  songUrl: spotifySearchUrl(track.artist, track.title),
  thumbnailUrl: imageUrl,
  ...(track.album ? { album: track.album } : {}),
  ...(track.genre ? { genre: track.genre } : {}),
});

/** ランキングや検索の結果は、その場でジャケットまで持っている。追加の通信なしにカードにする。 */
export function songCardFromTrack(track: CatalogTrack): SongCard | null {
  return track.imageUrl ? toCard(track, track.imageUrl) : null;
}

type Candidate = ArtworkCandidate & { genre?: string };
const asCandidates = (tracks: CatalogTrack[]): Candidate[] => tracks.flatMap((track) =>
  track.imageUrl
    ? [{ artist: track.artist, title: track.title, album: track.album ?? "", imageUrl: track.imageUrl, genre: track.genre }]
    : []);

export interface SongCardDeps {
  searchItunes?: typeof searchItunesSongs;
  searchDeezer?: typeof searchDeezerTracks;
}

/**
 * 曲名と歌手からジャケットを探し、曲カードを作る（NowPlayingAt の resolveArtworkUrl と同じ方式）。
 *
 * iTunes と Deezer を並べて引き、歌手と曲名の両方が一致した結果だけを採る（`pickArtwork`）。
 * カバー・オルゴール・着メロは下げる。外れたら曲名だけで引き直す。それでも無ければ null で、
 * ジャケットの無い曲は候補から落とす（推測やダミー画像で補わない）。
 * 両方のサービスが失敗したときだけ例外を投げる。
 */
export async function resolveSongCard(
  title: string,
  artist: string,
  options: { language?: CatalogLanguage; album?: string } & SongCardDeps = {},
): Promise<SongCard | null> {
  const query = { artist: artist.trim(), title: title.trim(), album: options.album };
  if (!query.artist || !query.title) return null;
  const country = storeCountry(options.language ?? "日本語");
  const useCache = !options.searchItunes && !options.searchDeezer;
  const cacheKey = `${country}\u0000${query.artist.toLocaleLowerCase()}\u0000${query.title.toLocaleLowerCase()}`;
  if (useCache) {
    const hit = cardCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
  }
  const searchItunes = options.searchItunes ?? searchItunesSongs;
  const searchDeezer = options.searchDeezer ?? searchDeezerTracks;

  const search = async (term: string) => {
    const settled = await Promise.allSettled([
      searchItunes(term, { country, limit: 15 }),
      searchDeezer(term, { limit: 15 }),
    ]);
    const failures = settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    // iTunes を先に並べる。同点なら先の候補が勝つ。
    const candidates = settled.flatMap((result) => result.status === "fulfilled" ? asCandidates(result.value) : []);
    return { candidates, allFailed: failures.length === settled.length, failure: failures[0] };
  };

  const byBoth = await search(`${query.artist} ${query.title}`);
  let hit = pickArtwork(byBoth.candidates, query) as Candidate | null;
  if (!hit) {
    // 名義の表記ゆれや、検索で落ちる記号を含む曲名は、曲名だけで引き直すと当たる。
    const byTitle = await search(query.title);
    hit = pickArtwork(byTitle.candidates, query) as Candidate | null;
    if (!hit && byBoth.allFailed && byTitle.allFailed) throw byBoth.failure;
  }
  const card = hit
    ? toCard({ title: hit.title, artist: hit.artist, album: hit.album || undefined, genre: hit.genre }, hit.imageUrl)
    : null;
  if (useCache) cardCache.set(cacheKey, { expiresAt: Date.now() + (card ? CARD_CACHE_MS : MISS_CACHE_MS), value: card });
  return card;
}
