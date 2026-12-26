import { listTaggedKnownSongs, type KnownSong } from "@bsky-affirmative-bot/database";
import type { CatalogTrack } from "../api/catalog/index.js";

/**
 * botたんが覚えている曲（実績プール）。過去に選んで公開した曲に、Ollama でムード・ジャンル・
 * 歌唱言語のタグを付けたもの（`scripts/tagKnownSongs.mts`）。千数百行なので、プロセス内で
 * まとめてキャッシュする。DJ・ラジオ以外の機能からも同じ形で引けるようにしておく。
 */
const CACHE_MS = 10 * 60 * 1_000;
let cache: { expiresAt: number; value: Promise<readonly KnownSong[]> } | null = null;

export function loadKnownSongs(now = Date.now()): Promise<readonly KnownSong[]> {
  if (cache && cache.expiresAt > now) return cache.value;
  const value = listTaggedKnownSongs();
  cache = { expiresAt: now + CACHE_MS, value };
  // 失敗はキャッシュしない。次の呼び出しで読み直す。
  value.catch(() => { if (cache?.value === value) cache = null; });
  return value;
}

export function resetKnownSongCacheForTest() {
  cache = null;
}

const hasJapaneseCharacters = (value: string) => /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(value);

/**
 * 条件に合う覚えている曲を、選んだ回数の多い順に CatalogTrack として返す。
 * 歌唱言語が判定できなかった曲は、日本語の人には曲名か歌手名に日本語の文字があるときだけ含める。
 */
export function knownSongTracks(
  songs: readonly KnownSong[],
  filter: { language: "ja" | "en"; moodTag?: string; genreTag?: string },
): CatalogTrack[] {
  return songs
    .filter((song) => song.sungLanguage === filter.language ||
      (song.sungLanguage === null && filter.language === "ja" && hasJapaneseCharacters(`${song.artist}${song.title}`)))
    .filter((song) => !filter.moodTag || song.moodTags.includes(filter.moodTag))
    .filter((song) => !filter.genreTag || song.genreTags.includes(filter.genreTag))
    .sort((a, b) => b.selectionCount - a.selectionCount || a.songKey.localeCompare(b.songKey))
    .map((song, index) => ({ title: song.title, artist: song.artist, rank: index + 1 }));
}
