import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MemoryService, botBiothythmManager } from "@bsky-affirmative-bot/clients";
import { agent } from "../src/bsky/agent.js";
import { onLike } from "../src/bsky/callbacks.js";
import { parseThread } from "../src/bsky/parseThread.js";

const BOT = "did:plc:bot";
const USER = "did:plc:user";
const CID = "bafyreie5gmpkyzxvbio6bt6un4vvqomkeoucrqubdgclu5gf2wxomzu2cq";
const postUri = (did: string) => `at://${did}/app.bsky.feed.post/3kabcdefghi2a`;
const reply = (did: string) => ({ parent: { uri: postUri(did), cid: CID }, root: { uri: postUri(USER), cid: CID } });

/** テイクダウン中：bot の repo は中継（atproto-proxy 付き）では見えず、直接なら読める（#448）。 */
function mockTakendownPds(t: TestContext) {
  const oldDid = process.env.BSKY_DID;
  process.env.BSKY_DID = BOT;
  t.after(() => {
    if (oldDid === undefined) delete process.env.BSKY_DID;
    else process.env.BSKY_DID = oldDid;
  });
  const reads: Array<{ repo: string | null; proxied: boolean }> = [];
  t.mock.method(agent.sessionManager, "fetchHandler", async (url: string, init?: RequestInit) => {
    const repo = new URL(url, "https://pds.example").searchParams.get("repo");
    const proxied = new Headers(init?.headers).has("atproto-proxy");
    reads.push({ repo, proxied });
    if (repo === BOT && proxied)
      return Response.json({ error: "InvalidRequest", message: "Could not find repo" }, { status: 400 });
    const value = repo === BOT
      ? { $type: "app.bsky.feed.post", text: "botの返信", createdAt: "2026-12-28T00:00:00Z", reply: reply(USER) }
      : { $type: "app.bsky.feed.post", text: "ユーザの投稿", createdAt: "2026-12-28T00:00:00Z" };
    return Response.json({ uri: postUri(repo!), cid: CID, value });
  });
  return reads;
}

test("会話の文脈：bot の投稿は PDS から直接、他人の投稿は AppView の中継で読む", async (t) => {
  const reads = mockTakendownPds(t);
  const result = await parseThread({
    $type: "app.bsky.feed.post", text: "ありがとう", createdAt: "2026-12-28T00:00:00Z", reply: reply(BOT),
  });
  assert.deepEqual(result, [{ did: USER, text: "ユーザの投稿" }, { did: BOT, text: "botの返信" }]);
  assert.deepEqual(reads, [{ repo: BOT, proxied: false }, { repo: USER, proxied: true }]);
});

test("いいね：対象の bot の投稿は PDS から直接読む", async (t) => {
  const reads = mockTakendownPds(t);
  t.mock.method(MemoryService, "getSubscribersOrDeveloper", async () => []);
  t.mock.method(MemoryService, "getLike", async () => undefined);
  t.mock.method(botBiothythmManager, "addLike", async () => {});
  const logged = t.mock.method(MemoryService, "logUsage", async () => {});
  await onLike({ did: USER, commit: { record: { subject: { uri: postUri(BOT), cid: CID } } } });
  assert.deepEqual(reads, [{ repo: BOT, proxied: false }]);
  assert.deepEqual(logged.mock.calls[0]?.arguments, ["like", USER, { uri: postUri(BOT), text: "botの返信" }]);
});
