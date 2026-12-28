import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchNightVideoFile,
  nightVideoBlobFromRecord,
  resolveNightVideoBlob,
  resolveNightVideoFromPds,
} from "../src/nightVideo.js";

const BOT = "did:plc:bot";
const video = { uri: `at://${BOT}/app.bsky.feed.post/3video`, cid: "post-cid" };
const videoRecord = {
  text: "今夜の動画",
  embed: {
    $type: "app.bsky.embed.video",
    video: { $type: "blob", ref: { $link: "bafyvideo" }, mimeType: "video/mp4", size: 16 },
    alt: "夜の動画",
    aspectRatio: { width: 1080, height: 1920 },
  },
};
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(4)]);

test("動画ポストのレコードから mp4 の blob を取り出す（$link と CID オブジェクトの両方）", () => {
  assert.deepEqual(nightVideoBlobFromRecord(BOT, videoRecord), {
    repo: BOT,
    cid: "bafyvideo",
    mimeType: "video/mp4",
    size: 16,
    alt: "夜の動画",
    aspectRatio: { width: 1080, height: 1920 },
  });
  const withCidObject = {
    embed: {
      $type: "app.bsky.embed.recordWithMedia",
      media: {
        $type: "app.bsky.embed.video",
        video: { ref: { toString: () => "bafycid" }, mimeType: "video/mp4", size: 9 },
      },
    },
  };
  assert.equal(nightVideoBlobFromRecord(BOT, withCidObject).cid, "bafycid");
});

test("mp4 以外・画像・動画なしは弾く", () => {
  const webm = structuredClone(videoRecord);
  webm.embed.video.mimeType = "video/webm";
  assert.throws(() => nightVideoBlobFromRecord(BOT, webm), /no mp4/);
  assert.throws(
    () => nightVideoBlobFromRecord(BOT, { embed: { $type: "app.bsky.embed.images", images: [] } }),
    /no mp4/,
  );
  assert.throws(() => nightVideoBlobFromRecord(BOT, { text: "x" }), /no mp4/);
});

test("自分の repo 以外の動画は、レコードを取りに行かずに弾く", async () => {
  let fetched = 0;
  const getRecord = async () => {
    fetched++;
    return videoRecord;
  };
  await assert.rejects(
    resolveNightVideoBlob({ uri: "at://did:plc:other/app.bsky.feed.post/3x", cid: "c" }, { botDid: BOT, getRecord }),
    /not in the bot's repo/,
  );
  await assert.rejects(resolveNightVideoBlob(video, { botDid: undefined, getRecord }), /not in the bot's repo/);
  await assert.rejects(
    resolveNightVideoBlob({ uri: `at://${BOT}/com.suibari.nagi.post/3x`, cid: "c" }, { botDid: BOT, getRecord }),
    /Not a Bluesky post URI/,
  );
  assert.equal(fetched, 0);
  assert.equal((await resolveNightVideoBlob(video, { botDid: BOT, getRecord })).cid, "bafyvideo");
});

function fakePds(responses: { record?: unknown; blob?: Response }) {
  const urls: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    urls.push(url.pathname + url.search);
    if (url.pathname === "/xrpc/com.atproto.repo.getRecord") {
      return Response.json({ value: responses.record ?? videoRecord });
    }
    if (url.pathname === "/xrpc/com.atproto.sync.getBlob") {
      return responses.blob ?? new Response(mp4, { headers: { "content-type": "video/mp4" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

test("動画ポストは AppView を通さず、DID ドキュメントの PDS から直接読む（#448）", async () => {
  const requests: Request[] = [];
  const result = await resolveNightVideoFromPds(video, {
    botDid: BOT,
    resolvePds: async (did) => {
      assert.equal(did, BOT);
      return "https://pds.example";
    },
    fetch: (async (input: URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return Response.json({ value: videoRecord });
    }) as typeof fetch,
  });
  assert.deepEqual(result, {
    pdsOrigin: "https://pds.example",
    blob: nightVideoBlobFromRecord(BOT, videoRecord),
  });
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]!.url).origin, "https://pds.example");
  assert.equal(new URL(requests[0]!.url).pathname, "/xrpc/com.atproto.repo.getRecord");
  assert.equal(requests[0]!.headers.get("atproto-proxy"), null);

  await assert.rejects(
    resolveNightVideoFromPds(
      { uri: "at://did:plc:other/app.bsky.feed.post/3x", cid: "c" },
      { botDid: BOT, resolvePds: async () => assert.fail("他人の repo の PDS は引かない") },
    ),
    /not in the bot's repo/,
  );
});

test("PDS から mp4 を取ってくる（getRecord → getBlob）", async () => {
  const { fetchImpl, urls } = fakePds({});
  const file = await fetchNightVideoFile(video, {
    botDid: BOT,
    fetch: fetchImpl,
    resolvePds: async () => "https://pds.example",
  });
  assert.equal(file.mimeType, "video/mp4");
  assert.deepEqual(file.data, mp4);
  assert.equal(file.blob.alt, "夜の動画");
  assert.deepEqual(urls, [
    `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(BOT)}&collection=app.bsky.feed.post&rkey=3video`,
    `/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(BOT)}&cid=bafyvideo`,
  ]);
});

test("mp4 の署名でない blob・大きすぎる blob・他人の repo は弾く", async () => {
  const notMp4 = fakePds({ blob: new Response("<html>", { headers: { "content-type": "video/mp4" } }) });
  await assert.rejects(
    fetchNightVideoFile(video, { botDid: BOT, fetch: notMp4.fetchImpl, resolvePds: async () => "https://pds.example" }),
    /not an mp4/,
  );

  const big = fakePds({});
  await assert.rejects(
    fetchNightVideoFile(video, {
      botDid: BOT,
      fetch: big.fetchImpl,
      resolvePds: async () => "https://pds.example",
      maxBytes: 8,
    }),
    /exceeds 8 bytes/,
  );
  assert.equal(big.urls.length, 1, "記録のサイズで上限を超えるなら blob を取りに行かない");

  const other = fakePds({});
  await assert.rejects(
    fetchNightVideoFile(
      { uri: "at://did:plc:other/app.bsky.feed.post/3x", cid: "c" },
      { botDid: BOT, fetch: other.fetchImpl, resolvePds: async () => "https://pds.example" },
    ),
    /not in the bot's repo/,
  );
  assert.equal(other.urls.length, 0);

  await assert.rejects(
    fetchNightVideoFile(video, { botDid: BOT, fetch: other.fetchImpl, resolvePds: async () => "http://pds.example" }),
    /must be https/,
  );
});
