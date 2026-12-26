import assert from "node:assert/strict";
import test from "node:test";
import type { KnownSong } from "@bsky-affirmative-bot/database";
import { knownSongTracks } from "../src/ai/knownSongPool.js";
import { KNOWN_SONG_TAG_BATCH, parseKnownSongTags, tagKnownSongs } from "../src/ai/knownSongTags.js";

const song = (title: string, artist: string, options: Partial<KnownSong> = {}): KnownSong => ({
  songKey: `${title}:${artist}`, title, artist, moodTags: [], genreTags: [], sungLanguage: "ja", selectionCount: 1, ...options,
});

test("覚えている曲は言語・ムード・ジャンルで絞り、選んだ回数の多い順に並べる", () => {
  const songs = [
    song("A", "歌手", { moodTags: ["calm"], selectionCount: 1 }),
    song("B", "歌手", { moodTags: ["calm"], selectionCount: 5 }),
    song("C", "Singer", { moodTags: ["calm"], sungLanguage: "en" }),
    song("D", "歌手", { moodTags: ["happy"], genreTags: ["idol"] }),
    song("不明な曲", "誰か", { moodTags: ["calm"], sungLanguage: null }),
    song("Unknown", "Someone", { moodTags: ["calm"], sungLanguage: null }),
  ];
  assert.deepEqual(knownSongTracks(songs, { language: "ja", moodTag: "calm" }).map((track) => [track.title, track.rank]),
    [["B", 1], ["A", 2], ["不明な曲", 3]]);
  assert.deepEqual(knownSongTracks(songs, { language: "en", moodTag: "calm" }).map((track) => track.title), ["C"]);
  assert.deepEqual(knownSongTracks(songs, { language: "ja", genreTag: "idol" }).map((track) => track.title), ["D"]);
});

test("タグ付けの結果は許可値だけを採り、知らない曲はムードを空にし、返らなかった曲もタグ無しで記録する", () => {
  const songs = [{ songKey: "a" }, { songKey: "b" }, { songKey: "c" }];
  const tags = parseKnownSongTags(JSON.stringify({ songs: [
    { index: 0, known: true, moodTags: ["Calm", "calm", "invented"], genreTags: ["j-pop", "made-up"], sungLanguage: "ja" },
    { index: 1, known: false, moodTags: ["happy"], genreTags: ["anime"], sungLanguage: "klingon" },
    { index: 0, known: true, moodTags: ["happy"], genreTags: [], sungLanguage: "en" },
    { index: 9, known: true, moodTags: ["happy"], genreTags: [], sungLanguage: "en" },
  ] }), songs);
  assert.deepEqual(tags, [
    { songKey: "a", moodTags: ["calm"], genreTags: ["j-pop"], sungLanguage: "ja" },
    { songKey: "b", moodTags: [], genreTags: ["anime"], sungLanguage: null },
    { songKey: "c", moodTags: [], genreTags: [], sungLanguage: null },
  ]);
});

test("タグ付けは共通のローカル経路で、num_ctx を送らず、曲一覧を最後のメッセージに置く", async () => {
  let captured: any;
  const tags = await tagKnownSongs([{ songKey: "k", title: "ポリリズム", artist: "Perfume" }], {
    chat: async (feature, messages, options) => {
      captured = { feature, messages, options };
      return JSON.stringify({ songs: [{ index: 0, known: true, moodTags: ["energetic"], genreTags: ["j-pop"], sungLanguage: "ja" }] });
    },
  });
  assert.equal(captured.feature, "COMMON_MOOD_SONG_LOCAL");
  assert.equal(captured.messages.at(-1).content, "0: ポリリズム / Perfume");
  assert.equal(captured.options.temperature, 0.1);
  assert.ok(captured.options.maxTokens > 0);
  assert.equal("num_ctx" in captured.options, false);
  assert.deepEqual(tags, [{ songKey: "k", moodTags: ["energetic"], genreTags: ["j-pop"], sungLanguage: "ja" }]);
  await assert.rejects(tagKnownSongs(Array.from({ length: KNOWN_SONG_TAG_BATCH + 1 }, (_, index) => ({
    songKey: String(index), title: "t", artist: "a",
  })), { chat: async () => "{}" }), /up to/);
});
