import { asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { bot_known_songs, db } from "./db.js";

export type KnownSongLanguage = "ja" | "en" | "other";

/** botたんが覚えている曲（実績プール）の1行。 */
export interface KnownSong {
  songKey: string;
  title: string;
  artist: string;
  moodTags: string[];
  genreTags: string[];
  sungLanguage: KnownSongLanguage | null;
  selectionCount: number;
}

export interface KnownSongTags {
  songKey: string;
  moodTags: string[];
  genreTags: string[];
  sungLanguage: KnownSongLanguage | null;
}

/** 公開した選曲を曲ごとにまとめる。書き込みはしない（評価・ドライラン用）。 */
export function buildKnownSongSourceQuery() {
  return sql`
    select distinct on (song_key)
      song_key,
      title,
      artist,
      count(*) over (partition by song_key)::int as selection_count,
      max(selected_at) over (partition by song_key) as last_selected_at
    from affirmative_bot.bot_song_selections
    where status = 'published'
    order by song_key, selected_at desc`;
}

export async function listKnownSongSources(): Promise<Array<Pick<KnownSong, "songKey" | "title" | "artist" | "selectionCount">>> {
  const rows = await db.execute<{ song_key: string; title: string; artist: string; selection_count: number }>(
    buildKnownSongSourceQuery());
  return [...rows].map((row) => ({
    songKey: row.song_key, title: row.title, artist: row.artist, selectionCount: Number(row.selection_count),
  }));
}

/**
 * 公開した選曲を実績プールへ足す。既存の行は回数と最終選曲時刻だけを更新し、タグは残す。
 * 日時はすべて SQL 側で扱い、JavaScript の Date を raw SQL へ渡さない（AGENTS.md）。
 */
export async function syncKnownSongsFromSelections(): Promise<number> {
  const rows = await db.execute(sql`
    insert into affirmative_bot.bot_known_songs (song_key, title, artist, selection_count, last_selected_at)
    select song_key, title, artist, selection_count, last_selected_at from (${buildKnownSongSourceQuery()}) as source
    on conflict (song_key) do update set
      selection_count = excluded.selection_count,
      last_selected_at = excluded.last_selected_at
    returning song_key`);
  return [...rows].length;
}

export async function listUntaggedKnownSongs(limit = 200): Promise<Array<Pick<KnownSong, "songKey" | "title" | "artist">>> {
  return db.select({
    songKey: bot_known_songs.song_key,
    title: bot_known_songs.title,
    artist: bot_known_songs.artist,
  }).from(bot_known_songs)
    .where(isNull(bot_known_songs.tagged_at))
    .orderBy(asc(bot_known_songs.song_key))
    .limit(limit);
}

export async function saveKnownSongTags(tags: readonly KnownSongTags[], now = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    for (const row of tags) {
      await tx.update(bot_known_songs).set({
        mood_tags: [...row.moodTags],
        genre_tags: [...row.genreTags],
        sung_language: row.sungLanguage,
        tagged_at: now,
      }).where(eq(bot_known_songs.song_key, row.songKey));
    }
  });
}

/** タグ付け済みの曲をすべて返す（千数百行なので、呼び出し側でまとめてキャッシュする）。 */
export async function listTaggedKnownSongs(): Promise<KnownSong[]> {
  const rows = await db.select().from(bot_known_songs).where(isNotNull(bot_known_songs.tagged_at));
  return rows.map((row) => ({
    songKey: row.song_key,
    title: row.title,
    artist: row.artist,
    moodTags: row.mood_tags,
    genreTags: row.genre_tags,
    sungLanguage: row.sung_language as KnownSongLanguage | null,
    selectionCount: row.selection_count,
  }));
}
