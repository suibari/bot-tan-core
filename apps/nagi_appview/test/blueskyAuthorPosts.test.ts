import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";
process.env.NAGI_BLUESKY_PUBLIC_API_URL = "https://bsky.example";

const { fetchBlueskyMoodPosts, selectBlueskyMoodPosts, BlueskyFetchError, BLUESKY_MOOD_MAX_POSTS } =
  await import("../src/services/blueskyAuthorPosts.js");
const { crosspostExclusionOf } = await import("../src/services/blueskyMoodImport.js");

const DID = "did:plc:me";
const NOW = new Date("2026-12-09T00:00:00Z");
const SINCE = new Date("2026-09-10T00:00:00Z");

let seq = 0;
function item(opts: {
  text?: string;
  createdAt?: string;
  author?: string;
  labels?: unknown[];
  selfLabels?: string[];
  reason?: unknown;
  reply?: { root: string };
  embed?: unknown;
  uri?: string;
}) {
  seq += 1;
  const author = opts.author ?? DID;
  const createdAt = opts.createdAt ?? "2026-12-01T00:00:00Z";
  return {
    post: {
      uri: opts.uri ?? `at://${author}/app.bsky.feed.post/r${seq}`,
      author: { did: author },
      record: {
        $type: "app.bsky.feed.post",
        text: opts.text ?? `投稿${seq}`,
        createdAt,
        ...(opts.reply ? { reply: { root: { uri: opts.reply.root }, parent: { uri: opts.reply.root } } } : {}),
        ...(opts.embed ? { embed: opts.embed } : {}),
        ...(opts.selfLabels
          ? { labels: { $type: "com.atproto.label.defs#selfLabels", values: opts.selfLabels.map((val) => ({ val })) } }
          : {}),
      },
      labels: opts.labels ?? [],
      indexedAt: createdAt,
    },
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
}

test("本人の投稿だけを選び、返信と引用は含め、リポストとラベル付きと期間外は除く", () => {
  const feed = [
    item({ text: "ふつうの投稿" }),
    item({ text: "返信", reply: { root: "at://did:plc:other/app.bsky.feed.post/x" } }),
    item({ text: "引用", embed: { $type: "app.bsky.embed.record", record: { uri: "at://x", cid: "c" } } }),
    item({ text: "リポスト", author: "did:plc:other", reason: { $type: "app.bsky.feed.defs#reasonRepost" } }),
    item({ text: "自分のリポスト", reason: { $type: "app.bsky.feed.defs#reasonRepost" } }),
    item({ text: "他人の投稿", author: "did:plc:other" }),
    item({ text: "ラベル付き", labels: [{ val: "porn", src: "did:plc:mod" }] }),
    item({ text: "セルフラベル", selfLabels: ["nudity"] }),
    item({ text: "古い", createdAt: "2026-09-01T00:00:00Z" }),
    item({ text: "未来", createdAt: "2026-12-10T00:00:00Z" }),
    item({ text: "   " }),
  ];
  const posts = selectBlueskyMoodPosts(feed, { did: DID, since: SINCE, now: NOW });
  assert.deepEqual(
    posts.map((post) => post.text),
    ["ふつうの投稿", "返信", "引用"],
  );
  assert.ok(posts.every((post) => post.createdAt instanceof Date));
});

test("Nagi からのクロスポストと、分割クロスポストのスレッドは除く", () => {
  const prefix = `at://${DID}/app.bsky.feed.post/`;
  const exclusion = crosspostExclusionOf(DID, [
    { root: { uri: `${prefix}single` }, tail: { uri: `${prefix}single` } },
    { root: { uri: `${prefix}head` }, tail: { uri: `${prefix}last` } },
    // 他人の repo を指すものは目印にしない。
    { root: { uri: "at://did:plc:other/app.bsky.feed.post/z" }, tail: { uri: "at://did:plc:other/app.bsky.feed.post/z" } },
    null,
  ]);
  assert.deepEqual([...exclusion.uris].sort(), [`${prefix}head`, `${prefix}last`, `${prefix}single`]);
  assert.deepEqual([...exclusion.threadRoots], [`${prefix}head`]);

  const feed = [
    item({ uri: `${prefix}single`, text: "クロスポスト1件" }),
    item({ text: "1件のクロスポストへの自分の返信", reply: { root: `${prefix}single` } }),
    item({ text: "分割の途中", reply: { root: `${prefix}head` } }),
    item({ text: "Bluesky だけの投稿" }),
  ];
  const posts = selectBlueskyMoodPosts(feed, { did: DID, since: SINCE, now: NOW, crossposts: exclusion });
  assert.deepEqual(
    posts.map((post) => post.text),
    ["1件のクロスポストへの自分の返信", "Bluesky だけの投稿"],
  );
});

test("ページを繰って最大300件で止め、期間より古いページに入ったら止める", async () => {
  const calls: URL[] = [];
  const page = (n: number, createdAt: string) =>
    Array.from({ length: 100 }, () => item({ createdAt, text: `p${n}` }));
  const pages = [
    page(1, "2026-12-01T00:00:00Z"),
    page(2, "2026-11-01T00:00:00Z"),
    page(3, "2026-10-01T00:00:00Z"),
    page(4, "2026-09-20T00:00:00Z"),
  ];
  const fetchImpl = async (url: string) => {
    const parsed = new URL(url);
    calls.push(parsed);
    const index = Number(parsed.searchParams.get("cursor") ?? 0);
    return Response.json({ feed: pages[index], cursor: String(index + 1) });
  };
  const posts = await fetchBlueskyMoodPosts(DID, { since: SINCE, now: NOW, fetchImpl });
  assert.equal(posts.length, BLUESKY_MOOD_MAX_POSTS);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.origin, "https://bsky.example");
  assert.equal(calls[0]!.pathname, "/xrpc/app.bsky.feed.getAuthorFeed");
  assert.equal(calls[0]!.searchParams.get("actor"), DID);
  assert.equal(calls[0]!.searchParams.get("filter"), "posts_with_replies");
  assert.equal(calls[0]!.searchParams.get("includePins"), "false");

  calls.length = 0;
  const old = [page(1, "2026-12-01T00:00:00Z").slice(0, 10), [...page(2, "2026-11-01T00:00:00Z").slice(0, 5), item({ createdAt: "2026-08-01T00:00:00Z" })]];
  const fewer = await fetchBlueskyMoodPosts(DID, {
    since: SINCE,
    now: NOW,
    fetchImpl: async (url) => {
      const index = Number(new URL(url).searchParams.get("cursor") ?? 0);
      calls.push(new URL(url));
      return Response.json({ feed: old[index] ?? [], cursor: String(index + 1) });
    },
  });
  assert.equal(fewer.length, 15);
  assert.equal(calls.length, 2, "期間より古い投稿が出たページで止める");
});

test("400 は再試行しない失敗、5xx は再試行する失敗として投げる", async () => {
  await assert.rejects(
    fetchBlueskyMoodPosts(DID, {
      since: SINCE,
      now: NOW,
      fetchImpl: async () => Response.json({ error: "InvalidRequest" }, { status: 400 }),
    }),
    (error: unknown) => error instanceof BlueskyFetchError && error.permanent,
  );
  await assert.rejects(
    fetchBlueskyMoodPosts(DID, {
      since: SINCE,
      now: NOW,
      fetchImpl: async () => new Response("down", { status: 502 }),
    }),
    (error: unknown) => error instanceof BlueskyFetchError && !error.permanent,
  );
});
