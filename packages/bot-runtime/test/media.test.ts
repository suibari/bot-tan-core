import assert from "node:assert/strict";
import test from "node:test";
import { blobVideoToImageRefs } from "../src/media.js";

test("動画はサムネイル1枚の画像として渡す", () => {
  assert.deepEqual(
    blobVideoToImageRefs("did:plc:abc", { video: { ref: { $link: "bafkreix" }, mimeType: "video/mp4" } }),
    [
      {
        image_url: "https://video.bsky.app/watch/did%3Aplc%3Aabc/bafkreix/thumbnail.jpg",
        mimeType: "image/jpeg",
      },
    ],
  );
  assert.deepEqual(blobVideoToImageRefs("did:plc:abc", undefined), []);
  assert.deepEqual(blobVideoToImageRefs("did:plc:abc", { video: { ref: { $link: "x" }, mimeType: "image/png" } }), []);
});

test("nagi-video を設定したときだけ、botたんの動画のサムネイルを nagi-video から取る", (t) => {
  const saved = { bot: process.env.NAGI_BOT_DID, service: process.env.NAGI_VIDEO_SERVICE_URL };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => {
    restore("NAGI_BOT_DID", saved.bot);
    restore("NAGI_VIDEO_SERVICE_URL", saved.service);
  });
  const url = (did: string) =>
    blobVideoToImageRefs(did, { video: { ref: { $link: "bafkreix" }, mimeType: "video/mp4" } })[0].image_url;
  const bluesky = (id: string) =>
    `https://video.bsky.app/watch/did%3Aplc%3A${id}/bafkreix/thumbnail.jpg`;

  process.env.NAGI_BOT_DID = "did:plc:bot";
  delete process.env.NAGI_VIDEO_SERVICE_URL;
  assert.equal(url("did:plc:bot"), bluesky("bot"));
  assert.equal(url("did:plc:abc"), bluesky("abc"));

  process.env.NAGI_VIDEO_SERVICE_URL = "https://nagi-video.example/";
  assert.equal(url("did:plc:bot"), "https://nagi-video.example/watch/did%3Aplc%3Abot/bafkreix/thumbnail.jpg");
  assert.equal(url("did:plc:abc"), bluesky("abc"));
});
