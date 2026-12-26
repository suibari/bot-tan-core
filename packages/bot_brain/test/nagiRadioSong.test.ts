import assert from "node:assert/strict";
import test from "node:test";
import { spotifySearchUrl } from "@bsky-affirmative-bot/shared-configs";
import { recentArtistSets, resolveLinkedMoodSong, resolveNagiRadioSong, resolveNagiRadioSongLink } from "../src/ai/linkedMoodSong.js";
import { discoverMoodSongCandidates, type RankedSongCandidate } from "../src/ai/moodSong.js";
import { songIdentityKey } from "../src/ai/songIdentity.js";
import { selectNagiRadioCandidate } from "../src/ai/nagiRadioCandidate.js";
import type { SongCard } from "../src/api/catalog/index.js";

const thumbnailUrl = "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/cover.jpg/600x600bb.jpg";
const songUrl = spotifySearchUrl("Artist", "Song");
// ランキングや検索の結果はジャケットを持っているので、追加の通信なしにカードになる。
const candidate: RankedSongCandidate = { title: "Song", artist: "Artist", rank: 1, tags: [], weight: 1, imageUrl: thumbnailUrl };
const scope = { purpose: "dj", subjectDid: "did:plc:alice" } as const;
const pool = (allowed: RankedSongCandidate[]) => ({ allowed, screenedOutCount: 0, contextualPostText: "Hello", tags: [] });
const card = (title: string, artist = "Artist"): SongCard => ({
  title, artist, songUrl: spotifySearchUrl(artist, title), thumbnailUrl,
});

test("ジャケットを持つ候補はそのままカードにし、曲カードの検索をしない", async () => {
  const song = await resolveNagiRadioSong("Hello", "English", scope, {
    getRecentSelections: async () => [], discover: async () => pool([candidate]),
    songCard: async () => { throw new Error("must use the candidate's artwork"); },
  });
  assert.deepEqual(song, { title: "Song", artist: "Artist", songKey: songIdentityKey(candidate), songUrl, thumbnailUrl, url: songUrl, comment: "" });
  assert.equal(song?.videoId, undefined);
  assert.equal((await selectNagiRadioCandidate(async () => song, async () => null, 1))?.song, song);
});

test("ジャケットの無い候補は iTunes / Deezer で探し、見つからなければ飛ばす。正規化後の曲キーも重複判定する", async () => {
  const looked: string[] = [];
  const song = await resolveNagiRadioSong("Hello", "English", scope, {
    getRecentSelections: async () => [], excludeSongKeys: new Set([songIdentityKey(candidate)]),
    discover: async (_input, _language, options) => {
      assert.ok(options?.excludedSongKeys?.has(songIdentityKey(candidate)));
      return pool([
        { ...candidate, title: "Alias", imageUrl: undefined },
        { ...candidate, title: "No cover", imageUrl: undefined },
        { ...candidate, title: "Other", imageUrl: undefined },
      ]);
    },
    songCard: async (title, _artist, options) => {
      looked.push(title);
      assert.equal(options?.language, "English");
      // 表記ゆれで、既に流した曲（Song）に解決された候補は使わない。
      if (title === "Alias") return card("Song");
      if (title === "No cover") return null;
      return card("Other");
    },
  });
  assert.deepEqual(looked, ["Alias", "No cover", "Other"]);
  assert.equal(song?.title, "Other");
  assert.equal(song?.songUrl, spotifySearchUrl("Artist", "Other"));
});

test("手動指定の曲もジャケットが無ければ推測リンクを作らない", async () => {
  assert.equal(await resolveNagiRadioSongLink("Song", "Artist", async () => null), null);
  const linked = await resolveNagiRadioSongLink("Song", "Artist", async () => card("Song"));
  assert.equal(linked?.songUrl, songUrl);
  assert.equal(linked?.thumbnailUrl, thumbnailUrl);
});

test("ラジオの候補はSpotify検索のリンクとカタログのジャケットがそろったものだけ通す", async () => {
  const song = { title: "Song", artist: "Artist", songKey: "song:artist" };
  const accept = async (value: object) => (await selectNagiRadioCandidate(async () => ({ ...song, ...value }), async () => null, 1))?.song;
  assert.ok(await accept({ songUrl, thumbnailUrl }));
  assert.equal(await accept({ songUrl: "https://www.last.fm/music/Artist/_/Song", thumbnailUrl }), undefined);
  assert.equal(await accept({ songUrl, thumbnailUrl: "https://evil.test/cover.jpg" }), undefined);
  assert.equal(await accept({ songUrl }), undefined);
});

test("実際の候補探索からラジオ曲リンクまでYouTube検索を一度も呼ばない", async () => {
  const song = await resolveNagiRadioSong("晴れた朝", "English", scope, {
    getRecentSelections: async () => [],
    discover: (input, language, options) => discoverMoodSongCandidates(input, language, {
      ...options,
      catalogAvailable: () => true,
      analyze: async () => ({ request: { anime: null, artist: null, topic: null },
        history: { anime: null, artist: null, topic: null }, tags: ["happy"] }),
      genreChart: async () => [candidate],
      knownSongs: async () => [],
      screen: async () => ({ allowedIndices: [0] }),
    }),
  });
  assert.equal(song?.songUrl, songUrl);
  assert.equal(song?.thumbnailUrl, thumbnailUrl);
});

test("Bluesky DJ用はSpotify検索リンクに紹介文を添え、動画検索は不要", async () => {
  const song = await resolveLinkedMoodSong("Hello", "English", scope, {
    getRecentSelections: async () => [], discover: async () => pool([candidate]),
    comment: async (_post, _language, picked) => `Listen to ${picked.title}!`,
  });
  assert.equal(song?.url, songUrl);
  assert.equal(song?.thumbnailUrl, thumbnailUrl);
  assert.equal(song?.comment, "Listen to Song!");
  assert.equal(song?.videoId, undefined);
});

test("リンク型DJも投稿前に予約し、動画IDなしの複数曲を記憶する", async () => {
  const { MoodSongResolver } = await import("../src/ai/memorySong.js");
  const song = await resolveLinkedMoodSong("Hello", "English", scope, {
    getRecentSelections: async () => [], discover: async () => pool([candidate]), comment: async () => "Hello",
  });
  assert.ok(song);
  let excluded = new Set<string>();
  const now = new Date();
  const resolver = new MoodSongResolver<typeof song>(30, {
    now: () => now,
    resolve: async (_input, _language, _scope, deps) => { excluded = new Set(deps?.excludeSongKeys); return song; },
    reserve: async (selected) => {
      assert.equal(selected.videoId, undefined);
      return { id: 1, videoId: null, songKey: selected.songKey, scope, selectedAt: now, expiresAt: new Date(now.getTime() + 60_000) };
    },
  });
  const reserved = await resolver.resolveAndReserve("Hello", "English", scope);
  assert.equal(reserved?.song.url, songUrl);
  resolver.remember(scope, song);
  resolver.remember(scope, { ...song, songKey: "other-song" });
  await resolver.resolve("Hello", "English", scope);
  assert.deepEqual(excluded, new Set([song.songKey, "other-song"]));
});

test("直近7日の歌手はムード枠から外し、直近3回の歌手は指定経路を後回しにする", () => {
  const now = new Date("2026-10-04T12:00:00Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1_000);
  const sets = recentArtistSets([
    { artist: "The Pillows", selectedAt: daysAgo(0.5) },
    { artist: "宇多田ヒカル", selectedAt: daysAgo(1) },
    { artist: "Perfume", selectedAt: daysAgo(2) },
    { artist: "YUI", selectedAt: daysAgo(6.9) },
    { artist: "AKB48", selectedAt: daysAgo(8) },
  ], now);
  assert.deepEqual([...sets.avoid], ["thepillows", "宇多田ヒカル", "perfume", "yui"]);
  assert.deepEqual([...sets.demote], ["thepillows", "宇多田ヒカル", "perfume"]);
});

test("ラジオは依頼の歌手指定も後回しの対象にし、DJは抑えない", async () => {
  const seen: Array<boolean | undefined> = [];
  const discover: Parameters<typeof resolveLinkedMoodSong>[3]["discover"] = async (_input, _language, options) => {
    seen.push(options?.recentArtists?.demoteRequest);
    assert.deepEqual(options?.interestMusicTags, ["idol"]);
    return pool([candidate]);
  };
  const recent = async () => [{
    videoId: null, songKey: "x", title: "X", artist: "AKB48", purpose: "dj" as const, subjectDid: scope.subjectDid,
    outputRef: null, status: "published" as const, reservationExpiresAt: null, selectedAt: new Date(),
  }];
  await resolveNagiRadioSong("Hello", "English", scope, { getRecentSelections: recent, discover, interestMusicTags: ["idol"] });
  await resolveLinkedMoodSong("Hello", "English", scope, {
    getRecentSelections: recent, discover, interestMusicTags: ["idol"], comment: async () => "",
  });
  assert.deepEqual(seen, [true, undefined]);
});
