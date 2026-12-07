/**
 * 実績プール（botたんが覚えている曲、affirmative_bot.bot_known_songs）にタグを付ける（#262）。
 *
 * 公開した選曲（bot_song_selections）を曲ごとにまとめ、Ollama でムード・ジャンル・歌唱言語の
 * タグを付ける。DJ・ラジオの「雰囲気から曲を探す」候補源になる。
 *
 *   # 本番：bot_song_selections から足し、まだタグの無い行にだけ付ける。何度でも流してよい。
 *   pnpm known-songs:tag --apply [--limit=200]
 *
 *   # 書き込まない：公開済みの選曲を読み、タグを JSON に書き出す（評価用）。
 *   # 途中で止めても、同じ --out で流し直せば続きから付ける。
 *   pnpm known-songs:tag --out=tmp/known-songs.json [--sources=sources.json] [--limit=100]
 *
 * --sources は {songKey,title,artist,selectionCount}[] の JSON。DB に接続せずに曲の一覧を渡すときに使う。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { KnownSong, KnownSongTags } from "../packages/database/src/knownSongs.js";
import { KNOWN_SONG_TAG_BATCH, tagKnownSongs } from "../packages/bot_brain/src/ai/knownSongTags.js";

const arg = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const apply = process.argv.includes("--apply");
const out = arg("out");
const sourcesPath = arg("sources");
const limit = Number(arg("limit") ?? Infinity);
if (apply === Boolean(out)) throw new Error("Specify exactly one of --apply or --out=<path>");
if (!process.env.OLLAMA_BASE_URL || !process.env.OLLAMA_MODEL) {
  throw new Error("OLLAMA_BASE_URL and OLLAMA_MODEL are required");
}

const log = (message: string) => console.error(`[known-songs] ${message}`);

async function tagInBatches(
  songs: ReadonlyArray<{ songKey: string; title: string; artist: string }>,
  save: (tags: KnownSongTags[]) => Promise<void> | void,
) {
  for (let offset = 0; offset < songs.length; offset += KNOWN_SONG_TAG_BATCH) {
    const batch = songs.slice(offset, offset + KNOWN_SONG_TAG_BATCH);
    const startedAt = Date.now();
    let tags: KnownSongTags[];
    try {
      tags = await tagKnownSongs(batch);
    } catch (error) {
      // 1回だけ引き直す。それでも失敗した曲は未タグのまま残し、次回の実行で拾う。
      log(`batch ${offset} failed, retrying: ${error instanceof Error ? error.message : error}`);
      try {
        tags = await tagKnownSongs(batch);
      } catch (retryError) {
        log(`batch ${offset} skipped: ${retryError instanceof Error ? retryError.message : retryError}`);
        continue;
      }
    }
    await save(tags);
    const moods = tags.filter((tag) => tag.moodTags.length).length;
    log(`${Math.min(offset + batch.length, songs.length)}/${songs.length} tagged (${moods}/${batch.length} with moods, ${Date.now() - startedAt}ms)`);
  }
}

if (apply) {
  const database = await import("../packages/database/src/index.js");
  try {
    const synced = await database.syncKnownSongsFromSelections();
    log(`synced ${synced} songs from bot_song_selections`);
    const untagged = await database.listUntaggedKnownSongs(Number.isFinite(limit) ? limit : 100_000);
    log(`${untagged.length} songs to tag`);
    await tagInBatches(untagged, (tags) => database.saveKnownSongTags(tags));
  } finally {
    await database.client.end();
  }
} else {
  type Sources = Array<Pick<KnownSong, "songKey" | "title" | "artist" | "selectionCount">>;
  let sources: Sources;
  if (sourcesPath) {
    sources = JSON.parse(readFileSync(sourcesPath, "utf8")) as Sources;
  } else {
    const database = await import("../packages/database/src/index.js");
    try {
      sources = await database.listKnownSongSources();
    } finally {
      await database.client.end();
    }
  }
  const previous = out && existsSync(out)
    ? (JSON.parse(readFileSync(out, "utf8")) as { songs: KnownSong[] }).songs
    : [];
  const bySongKey = new Map(sources.map((song) => [song.songKey, song]));
  const tagged = new Map(previous.flatMap((song) => {
    const source = bySongKey.get(song.songKey);
    return source && source.title === song.title && source.artist === song.artist
      ? [[song.songKey, { ...song, selectionCount: source.selectionCount }] as const]
      : [];
  }));
  const pending = sources.filter((song) => !tagged.has(song.songKey)).slice(0, limit);
  log(`${sources.length} songs, ${tagged.size} already tagged, ${pending.length} to tag`);
  const write = () => {
    mkdirSync(dirname(out!), { recursive: true });
    writeFileSync(out!, JSON.stringify({ generatedAt: new Date().toISOString(), songs: [...tagged.values()] }, null, 2));
  };
  await tagInBatches(pending, (tags) => {
    for (const tag of tags) {
      const source = bySongKey.get(tag.songKey)!;
      tagged.set(tag.songKey, {
        songKey: tag.songKey, title: source.title, artist: source.artist,
        moodTags: tag.moodTags, genreTags: tag.genreTags, sungLanguage: tag.sungLanguage,
        selectionCount: source.selectionCount,
      });
    }
    write();
  });
  write();
  log(`wrote ${tagged.size} songs to ${out}`);
}

// Ollama の呼び出し統計が DB 接続を開いたままにするので、明示的に終える。
process.exit(process.exitCode ?? 0);
