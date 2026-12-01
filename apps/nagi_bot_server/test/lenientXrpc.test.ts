import assert from "node:assert/strict";
import test from "node:test";
import { AtpAgent } from "@atproto/api";
import { lenientResponseBody, withLenientXrpcOutput } from "@bsky-affirmative-bot/shared-configs";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const CID = "bafyreiearbz37afbwpkkpze6qfbluxxrmbydk66bxm2534sf6ulvqss5ie";
const author = { did: DID, handle: "alice.test" };

/** 引用先の投稿の画像の alt が1000字を超えている（2026-12-01 に初回分析を止めた形） */
function feedWithLongAlt() {
  const quoted = {
    $type: "app.bsky.embed.record#viewRecord",
    uri: `at://${DID}/app.bsky.feed.post/q`,
    cid: CID,
    author,
    value: { $type: "app.bsky.feed.post", text: "quoted", createdAt: "2026-12-01T00:00:00.000Z" },
    indexedAt: "2026-12-01T00:00:00.000Z",
    embeds: [
      {
        $type: "app.bsky.embed.video#view",
        cid: CID,
        playlist: "https://video.example/playlist.m3u8",
        alt: "あ".repeat(1001),
      },
    ],
  };
  const post = (rkey: string, text: string, embed?: unknown) => ({
    post: {
      uri: `at://${DID}/app.bsky.feed.post/${rkey}`,
      cid: CID,
      author,
      record: { $type: "app.bsky.feed.post", text, createdAt: "2026-12-01T00:00:00.000Z" },
      indexedAt: "2026-12-01T00:00:00.000Z",
      ...(embed ? { embed } : {}),
    },
  });
  return {
    feed: [
      post("a", "ふつうの投稿"),
      post("b", "引用した投稿", { $type: "app.bsky.embed.record#view", record: quoted }),
    ],
  };
}

function agentReturning(body: unknown, status = 200) {
  return new AtpAgent({
    service: "https://appview.example",
    fetch: (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  });
}

test("@atproto/api の検証に落ちる応答でも、本文をそのまま使う", async (t) => {
  t.mock.method(console, "warn", () => {});
  const agent = agentReturning(feedWithLongAlt());
  // 前提: そのまま呼ぶと検証エラーになる
  const raw = await agent.getAuthorFeed({ actor: DID }).catch((error) => error);
  assert.ok(lenientResponseBody(raw), "XRPCInvalidResponseError として本文を持っている");

  const response = await withLenientXrpcOutput("getAuthorFeed", () => agent.getAuthorFeed({ actor: DID }));
  assert.deepEqual(
    response.data.feed.map((item) => (item.post.record as { text: string }).text),
    ["ふつうの投稿", "引用した投稿"],
  );
});

test("検証以外のエラー（4xx/5xx）はそのまま投げる", async () => {
  const agent = agentReturning({ error: "InternalServerError", message: "boom" }, 500);
  await assert.rejects(
    withLenientXrpcOutput("getAuthorFeed", () => agent.getAuthorFeed({ actor: DID })),
    (error: unknown) => !lenientResponseBody(error),
  );
});

test("応答本文を持たないものは検証エラー扱いしない", () => {
  assert.equal(lenientResponseBody(new Error("x")), undefined);
  assert.equal(lenientResponseBody({ error: "Invalid Response" }), undefined);
  assert.deepEqual(lenientResponseBody({ error: "Invalid Response", responseBody: { feed: [] } }), { feed: [] });
});
