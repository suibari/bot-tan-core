import assert from "node:assert/strict";
import test from "node:test";
import { isSpotifySearchUrl, spotifySearchUrl } from "../src/util/songLink.js";

test("Spotify検索URLは歌手と曲名をまとめてエンコードする", () => {
  const url = spotifySearchUrl("米津玄師", "Lemon");
  assert.equal(url, `https://open.spotify.com/search/${encodeURIComponent("米津玄師 Lemon")}`);
  assert.equal(isSpotifySearchUrl(url), true);
});

test("Spotify検索以外のURLは曲リンクとして扱わない", () => {
  for (const value of [
    "https://www.last.fm/music/Artist/_/Song",
    "http://open.spotify.com/search/a",
    "https://open.spotify.com/track/123",
    "https://user@open.spotify.com/search/a",
    "not a url",
    "",
    undefined,
  ]) assert.equal(isSpotifySearchUrl(value), false, String(value));
});
