import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AtpAgent } from "@atproto/api";
import { MemoryService } from "@bsky-affirmative-bot/database";
import { findLeafletStandardPublication } from "../src/LeafletStandardSite.js";
import { trackedPutRecord, withoutAppViewProxy } from "../src/RepoWritePointService.js";

const BOT = "did:plc:bot";
const APPVIEW = "did:web:api.bsky.app#bsky_appview";
const publication = {
  uri: `at://${BOT}/site.standard.publication/pub`,
  cid: "bafyreie5gmpkyzxvbio6bt6un4vvqomkeoucrqubdgclu5gf2wxomzu2cq",
  value: { $type: "site.standard.publication", url: "https://bot.leaflet.pub", name: "botたん" },
};

/** 中継（atproto-proxy 付き）の読み取りは、テイクダウン中の AppView と同じ失敗を返す。 */
function takendownAgent({ exists = true } = {}) {
  const agent = new AtpAgent({
    service: "https://pds.example",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("putRecord"))
        return Response.json({ uri: `at://${BOT}/com.suibari.nagi.news/a`, cid: publication.cid });
      if (request.headers.get("atproto-proxy"))
        return Response.json(
          { error: "InvalidRequest", message: `Could not find repo: ${BOT}` },
          { status: 400 },
        );
      assert.equal(request.headers.get("authorization"), "Bearer access", "同じセッションで読む");
      if (pathname.endsWith("listRecords")) return Response.json({ records: [publication] });
      if (pathname.endsWith("getRecord"))
        return exists
          ? Response.json(publication)
          : Response.json({ error: "RecordNotFound", message: "not found" }, { status: 400 });
      return Response.json({ error: "MethodNotImplemented" }, { status: 501 });
    },
  });
  agent.configureProxy(APPVIEW);
  agent.sessionManager.session = {
    did: BOT, handle: "bot.example", accessJwt: "access", refreshJwt: "refresh", active: true,
  };
  return agent;
}

test("withoutAppViewProxy は中継だけを外し、元の agent は変えない（#448）", () => {
  const agent = takendownAgent();
  const direct = withoutAppViewProxy(agent);
  assert.equal(direct.proxy, undefined);
  assert.equal(direct.session?.did, BOT);
  assert.equal(agent.proxy, APPVIEW);
});

test("Leaflet の publication は AppView を通さずに読む（#448）", async () => {
  const found = await findLeafletStandardPublication(takendownAgent(), BOT);
  assert.equal(found.rkey, "pub");
});

function recordedActions(t: TestContext) {
  const actions: string[] = [];
  t.mock.method(MemoryService, "recordRepoWrite", async (_did: string, action: string) => {
    actions.push(action);
  });
  return actions;
}

test("putRecord の作成・更新の判定は AppView を通さずに読む（#448）", async (t) => {
  const actions = recordedActions(t);
  const warn = t.mock.method(console, "warn", () => {});
  const params = { repo: BOT, collection: "com.suibari.nagi.news", rkey: "a", record: {} };
  await trackedPutRecord(takendownAgent(), params, "nagi.news");
  await trackedPutRecord(takendownAgent({ exists: false }), params, "nagi.news");
  assert.deepEqual(actions, ["update", "create"]);
  assert.equal(warn.mock.callCount(), 0);
});
