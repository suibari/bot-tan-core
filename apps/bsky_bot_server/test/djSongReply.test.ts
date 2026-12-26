import assert from "node:assert/strict";
import test from "node:test";
import type { BlobRef } from "@atproto/api";
import { buildDjSongReply } from "../src/features/djSongReply.js";

const song = {
  title: "Song", artist: "Artist", songKey: "artist:song", comment: "Today's song!",
  songUrl: "https://open.spotify.com/search/Artist%20Song", url: "https://open.spotify.com/search/Artist%20Song",
  thumbnailUrl: "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/cover.jpg/600x600bb.jpg",
};

test("DJはSpotify検索リンクとカタログのジャケットを外部カードへ添付し、出典は書かない", async () => {
  const blob = { mimeType: "image/png" } as BlobRef;
  let downloaded = "";
  const reply = await buildDjSongReply(song, async (data, mimeType) => {
    assert.deepEqual([...data], [1, 2, 3]);
    assert.equal(mimeType, "image/png");
    return blob;
  }, async (url) => {
    downloaded = url;
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } });
  });
  assert.equal(downloaded, song.thumbnailUrl);
  assert.notEqual(typeof reply, "string");
  if (typeof reply === "string") return;
  assert.equal(reply.external?.uri, song.url);
  assert.equal(reply.external?.thumb, blob);
  assert.equal(reply.text, "Today's song!\ntitle: Song\nartist: Artist");
  assert.equal(reply.external?.description, "");
  assert.doesNotMatch(reply.text, /Source|Last\.fm|youtube|https?:/i);
});

test("画像取得失敗・HTML・サイズ超過では誤ったサムネイルを投稿しない", async () => {
  const upload = async () => { throw new Error("must not upload"); };
  await assert.rejects(buildDjSongReply(song, upload, async () => new Response(null, { status: 404 })), /HTTP 404/);
  await assert.rejects(buildDjSongReply(song, upload, async () => new Response("html", { headers: { "content-type": "text/html" } })), /content type/);
  await assert.rejects(buildDjSongReply(song, upload, async () => new Response(new Uint8Array(1_000_001), { headers: { "content-type": "image/png" } })), /size limit/);
});
