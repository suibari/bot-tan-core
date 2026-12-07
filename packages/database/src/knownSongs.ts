import { eq, sql } from "drizzle-orm";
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
      and (purpose = 'scheduled_post'
        or (purpose = 'dj' and output_ref like 'at://did:%/app.bsky.feed.post/%'))
    order by song_key, selected_at desc, id desc`;
}

// ラジオも内部状態は published になるが、output_ref は本人限定の放送枠。
// 過去に同期した行も、現在の共有元と一致する場合だけ候補やタグ付けに使う。
function matchingKnownSongSources() {
  return sql`
    from affirmative_bot.bot_known_songs as known
    inner join (${buildKnownSongSourceQuery()}) as source
      on source.song_key = known.song_key and source.title = known.title and source.artist = known.artist`;
}

export async function listKnownSongSources(): Promise<Array<Pick<KnownSong, "songKey" | "title" | "artist" | "selectionCount">>> {
  const rows = await db.execute<{ song_key: string; title: string; artist: string; selection_count: number }>(
    buildKnownSongSourceQuery());
  return [...rows].map((row) => ({
    songKey: row.song_key, title: row.title, artist: row.artist, selectionCount: Number(row.selection_count),
  }));
}

/**
 * 公開した選曲を実績プールへ足す。曲名・歌手名が変わった行はタグを付け直す。
 * 日時はすべて SQL 側で扱い、JavaScript の Date を raw SQL へ渡さない（AGENTS.md）。
 */
export async function syncKnownSongsFromSelections(): Promise<number> {
  const rows = await db.execute(sql`
    insert into affirmative_bot.bot_known_songs as known (song_key, title, artist, selection_count, last_selected_at)
    select song_key, title, artist, selection_count, last_selected_at from (${buildKnownSongSourceQuery()}) as source
    on conflict (song_key) do update set
      title = excluded.title,
      artist = excluded.artist,
      tagged_at = case when (known.title, known.artist) is not distinct from (excluded.title, excluded.artist)
        then known.tagged_at end,
      selection_count = excluded.selection_count,
      last_selected_at = excluded.last_selected_at
    returning song_key`);
  return [...rows].length;
}

export async function listUntaggedKnownSongs(limit = 200): Promise<Array<Pick<KnownSong, "songKey" | "title" | "artist">>> {
  const rows = await db.execute<{ songKey: string; title: string; artist: string }>(sql`
    select known.song_key as "songKey", known.title, known.artist
    ${matchingKnownSongSources()}
    where known.tagged_at is null
    order by known.song_key
    limit ${limit}`);
  return [...rows];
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
  const rows = await db.execute<Pick<typeof bot_known_songs.$inferSelect,
    "song_key" | "title" | "artist" | "mood_tags" | "genre_tags" | "sung_language" | "selection_count">>(sql`
    select known.song_key, known.title, known.artist, known.mood_tags, known.genre_tags,
      known.sung_language, source.selection_count
    ${matchingKnownSongSources()}
    where known.tagged_at is not null`);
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
