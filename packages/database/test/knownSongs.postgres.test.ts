import assert from "node:assert/strict";
import test, { after } from "node:test";
import postgres from "postgres";

const databaseUrl = process.env.BOT_MEMORY_TEST_DATABASE_URL;
if (databaseUrl) {
  assert.equal(new URL(databaseUrl).pathname, "/bot_memory_phase1_test");
  process.env.DATABASE_URL = databaseUrl;
}

const setup = databaseUrl ? postgres(databaseUrl, { max: 1 }) : null;
const database = databaseUrl ? await import("@bsky-affirmative-bot/database") : null;

after(async () => {
  await database?.client.end();
  await setup?.end();
});

test("公開した選曲を曲ごとにまとめて実績プールへ足し、タグは同期し直しても残す", { skip: !databaseUrl }, async () => {
  await setup!`truncate affirmative_bot.bot_song_selections, affirmative_bot.bot_known_songs restart identity`;
  await setup!`
    insert into affirmative_bot.bot_song_selections
      (song_key, title, artist, purpose, subject_did, status, reservation_expires_at, selected_at, output_ref)
    values
      ('a:x', 'A old', 'X', 'dj', 'did:plc:alice', 'published', null, '2026-11-01T00:00:00Z', 'at://did:plc:alice/app.bsky.feed.post/request'),
      ('a:x', 'A', 'X', 'dj', 'did:plc:bob', 'published', null, '2026-11-02T00:00:00Z', 'at://did:plc:bob/app.bsky.feed.post/request'),
      ('a:x', 'A (radio)', 'X', 'dj', 'did:plc:bob', 'published', null, '2026-11-03T00:00:00Z', '2026-11-03-20'),
      ('b:y', 'B', 'Y', 'scheduled_post', null, 'published', null, '2026-11-03T00:00:00Z', 'at://did:plc:bot/app.bsky.feed.post/scheduled'),
      ('c:z', 'C', 'Z', 'dj', 'did:plc:alice', 'reserved', '2026-12-31T00:00:00Z', '2026-11-04T00:00:00Z', null),
      ('d:w', 'D', 'W', 'dj', 'did:plc:alice', 'published', null, '2026-11-04T00:00:00Z', '2026-11-04-20'),
      ('e:v', 'E', 'V', 'dj', 'did:plc:alice', 'published', null, '2026-11-04T00:00:00Z', null)`;
  // 旧版の同期で本人限定の選曲が残っていても、読み込みやタグ付けには使わない。
  await setup!`
    insert into affirmative_bot.bot_known_songs (song_key, title, artist, selection_count, last_selected_at, tagged_at)
    values ('a:x', 'A (radio)', 'X', 3, now(), now()), ('d:w', 'D', 'W', 1, now(), now()),
      ('e:v', 'E', 'V', 1, now(), null)`;
  assert.deepEqual(await database!.listTaggedKnownSongs(), []);
  assert.deepEqual(await database!.listUntaggedKnownSongs(), []);

  assert.deepEqual((await database!.listKnownSongSources()).map((song) => [song.songKey, song.title, song.selectionCount]),
    [["a:x", "A", 2], ["b:y", "B", 1]]);
  assert.equal(await database!.syncKnownSongsFromSelections(), 2);
  const untagged = await database!.listUntaggedKnownSongs();
  assert.deepEqual(untagged.map((song) => song.songKey), ["a:x", "b:y"]);

  await database!.saveKnownSongTags([
    { songKey: "a:x", moodTags: ["calm", "night"], genreTags: ["j-pop"], sungLanguage: "ja" },
    { songKey: "b:y", moodTags: [], genreTags: [], sungLanguage: null },
  ], new Date("2026-12-06T00:00:00Z"));
  assert.deepEqual(await database!.listUntaggedKnownSongs(), []);

  await setup!`
    insert into affirmative_bot.bot_song_selections
      (song_key, title, artist, purpose, subject_did, status, reservation_expires_at, selected_at, output_ref)
    values ('a:x', 'A', 'X', 'dj', 'did:plc:carol', 'published', null, '2026-12-01T00:00:00Z', 'at://did:plc:carol/app.bsky.feed.post/request')`;
  await database!.syncKnownSongsFromSelections();
  const tagged = await database!.listTaggedKnownSongs();
  assert.deepEqual(tagged.map((song) => song.songKey).sort(), ["a:x", "b:y"]);
  assert.deepEqual(tagged.find((song) => song.songKey === "a:x"), {
    songKey: "a:x", title: "A", artist: "X", moodTags: ["calm", "night"], genreTags: ["j-pop"],
    sungLanguage: "ja", selectionCount: 3,
  });
});
