import assert from "node:assert/strict";
import test from "node:test";
import { nagiVideoServiceUrls } from "../src/nagiVideoService.js";

test("nagi-video の再生 URL とサムネイル URL を作る（末尾のスラッシュは問わない）", () => {
  for (const base of ["https://nagi-video.example", "https://nagi-video.example/"]) {
    assert.deepEqual(nagiVideoServiceUrls(base, "did:plc:abc", "bafkreix"), {
      playlist: "https://nagi-video.example/watch/did%3Aplc%3Aabc/bafkreix/playlist.m3u8",
      thumbnail: "https://nagi-video.example/watch/did%3Aplc%3Aabc/bafkreix/thumbnail.jpg",
    });
  }
});
