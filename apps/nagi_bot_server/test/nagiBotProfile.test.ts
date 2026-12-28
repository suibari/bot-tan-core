import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MemoryService } from "@bsky-affirmative-bot/database";
import { agent } from "../src/agent.js";
import { syncNagiBotProfile } from "../src/NagiBotProfileFeature.js";

const BOT = "did:plc:bot";
const CID = "bafyreie5gmpkyzxvbio6bt6un4vvqomkeoucrqubdgclu5gf2wxomzu2cq";
const avatar = { $type: "blob", ref: { $link: CID }, mimeType: "image/jpeg", size: 10 };

/** 中継（atproto-proxy 付き）はテイクダウン中の失敗、PDS への直接の読み取りだけが通る（#448）。 */
function mockTakendownPds(t: TestContext, recordReadable: boolean) {
  const oldDid = process.env.NAGI_BOT_DID;
  process.env.NAGI_BOT_DID = BOT;
  agent.sessionManager.session = {
    did: BOT, handle: "bot.example", accessJwt: "access", refreshJwt: "refresh", active: true,
  };
  t.after(() => {
    agent.sessionManager.session = undefined;
    if (oldDid === undefined) delete process.env.NAGI_BOT_DID;
    else process.env.NAGI_BOT_DID = oldDid;
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(MemoryService, "recordRepoWrite", async () => {});
  const puts: any[] = [];
  t.mock.method(agent.sessionManager, "fetchHandler", async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url, "https://pds.example");
    if (pathname.endsWith("putRecord")) {
      puts.push(JSON.parse(Buffer.from(await new Response(init?.body).arrayBuffer()).toString()));
      return Response.json({ uri: `at://${BOT}/com.suibari.nagi.profile/self`, cid: CID });
    }
    if (new Headers(init?.headers).get("atproto-proxy") || !recordReadable)
      return Response.json({ error: "InvalidRequest", message: "Could not find repo" }, { status: 400 });
    return Response.json({
      uri: `at://${BOT}/app.bsky.actor.profile/self`,
      cid: CID,
      value: { $type: "app.bsky.actor.profile", displayName: "全肯定botたん", description: "自己紹介", avatar },
    });
  });
  return puts;
}

test("テイクダウン中でも、PDS のプロフィールから Nagi のプロフィールを同期する", async (t) => {
  const puts = mockTakendownPds(t, true);
  await syncNagiBotProfile();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].record.displayName, "全肯定botたん");
  assert.equal(puts[0].record.description, "自己紹介");
  assert.deepEqual(puts[0].record.avatar, avatar);
});

test("レコードもビューも読めなければ、いまの Nagi のプロフィールを上書きしない", async (t) => {
  const puts = mockTakendownPds(t, false);
  await assert.rejects(syncNagiBotProfile(), /Could not read the bot's Bluesky profile/);
  assert.equal(puts.length, 0);
});
