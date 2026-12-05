import assert from "node:assert/strict";
import test from "node:test";
import { assertBotPdsAccessAllowed, botPdsServiceUrl, BSKY_APPVIEW_PROXY, createBotAgent } from "../src/agent.js";

test("bot PDS login is closed by default in development and when NODE_ENV is absent", () => {
  for (const nodeEnv of ["development", undefined, "test"]) {
    assert.throws(
      () => assertBotPdsAccessAllowed({ NODE_ENV: nodeEnv }),
      /Bot PDS login is disabled/,
    );
  }
});

test("production login and intentional disposable-account testing are allowed", () => {
  assert.doesNotThrow(() => assertBotPdsAccessAllowed({ NODE_ENV: "production" }));
  assert.doesNotThrow(() =>
    assertBotPdsAccessAllowed({
      NODE_ENV: "development",
      ALLOW_DEV_BOT_PDS_WRITES: "true",
    }),
  );
  assert.throws(() =>
    assertBotPdsAccessAllowed({
      NODE_ENV: "development",
      ALLOW_DEV_BOT_PDS_WRITES: "1",
    }),
  );
});

test("the actual bot login stops before contacting the PDS in development", async () => {
  const oldNodeEnv = process.env.NODE_ENV;
  const oldOverride = process.env.ALLOW_DEV_BOT_PDS_WRITES;
  process.env.NODE_ENV = "development";
  delete process.env.ALLOW_DEV_BOT_PDS_WRITES;
  try {
    const runtime = createBotAgent({
      identifier: "did:plc:example",
      password: "unused",
      service: "https://pds.example.test",
    });
    await assert.rejects(runtime.login(), /Bot PDS login is disabled/);
  } finally {
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
    if (oldOverride === undefined) delete process.env.ALLOW_DEV_BOT_PDS_WRITES;
    else process.env.ALLOW_DEV_BOT_PDS_WRITES = oldOverride;
  }
});

test("the bot PDS defaults to bsky.social and follows BOT_PDS_URL after a migration", () => {
  assert.equal(botPdsServiceUrl({}), "https://bsky.social");
  assert.equal(botPdsServiceUrl({ BOT_PDS_URL: "  " }), "https://bsky.social");
  assert.equal(botPdsServiceUrl({ BOT_PDS_URL: "https://pds.example.com/" }), "https://pds.example.com");
  assert.throws(() => botPdsServiceUrl({ BOT_PDS_URL: "http://pds.example.com" }), /must be https origins/);
  assert.throws(() => botPdsServiceUrl({ BOT_PDS_URL: "pds.example.com" }));
});

const botDid = "did:plc:example";
const otherDid = "did:plc:another";
const pds = "https://pds.example.test";
const testSession = (did: string, generation = "initial", serviceEndpoint = pds) => ({
  did,
  handle: "bot.example.test",
  accessJwt: `test-access-${generation}`,
  refreshJwt: `test-refresh-${generation}`,
  emailConfirmed: true,
  didDoc: {
    id: did,
    service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint }],
  },
});

test("PDS 設定のエラーに URL を含めない", () => {
  for (const value of [
    "https://user:fixture-password@pds.example.test",
    "https://pds.example.test/?value=fixture",
    "https://pds.example.test/a",
  ]) {
    assert.throws(() => botPdsServiceUrl({ BOT_PDS_URL: value }), {
      message: "BOT_PDS_URL and the bot DID service must be https origins",
    });
  }
});

test("照合できない設定先にはログインせず、別 DID の発行結果も保持しない", async (t) => {
  const oldEnv = process.env;
  process.env = { ...oldEnv, NODE_ENV: "production" };
  t.after(() => { process.env = oldEnv; });
  const send = t.mock.fn(async () => Response.json(testSession(otherDid)));
  const options = { identifier: botDid, password: "test-password", service: pds };
  const unverified = createBotAgent(options, {
    resolvePds: async () => "https://other.example.test",
    fetch: send,
  });
  await assert.rejects(unverified.login(), /does not match the bot DID/);
  assert.equal(send.mock.callCount(), 0);

  const missing = createBotAgent(options, {
    resolvePds: async () => { throw new Error("test identity unavailable"); },
    fetch: send,
  });
  await assert.rejects(missing.login(), /could not be verified/);
  assert.equal(send.mock.callCount(), 0);

  const wrongAccount = createBotAgent(options, {
    resolvePds: async () => pds,
    fetch: send,
  });
  await assert.rejects(wrongAccount.login(), /Bot PDS login failed/);
  assert.equal(wrongAccount.agent.hasSession, false);
  assert.equal(send.mock.callCount(), 1);
});

test("Bluesky の共通入口と確認済みの PDS を使い、SDK の更新時にも DID を照合する", async (t) => {
  const oldEnv = process.env;
  process.env = { ...oldEnv, NODE_ENV: "production" };
  t.after(() => { process.env = oldEnv; });
  const entryway = "https://bsky.social";
  const hostedPds = "https://test-unit.bsky.network";
  let refreshedDid = botDid;
  let refreshedOrigin = hostedPds;
  let expired = true;
  const requests: string[] = [];
  const runtime = createBotAgent(
    { identifier: botDid, password: "test-password", service: entryway },
    {
      resolvePds: async () => hostedPds,
      fetch: async (input, init) => {
        assert.equal(init?.redirect, "error");
        const req = new Request(input, init);
        const url = new URL(req.url);
        requests.push(url.origin);
        if (url.pathname.endsWith(".createSession")) {
          assert.equal(url.origin, entryway);
          assert.equal(req.headers.get("atproto-proxy"), null);
          return Response.json(testSession(botDid, "initial", hostedPds));
        }
        if (url.pathname.endsWith(".refreshSession")) {
          assert.equal(url.origin, entryway);
          assert.equal(req.headers.get("atproto-proxy"), null);
          assert.match(req.headers.get("authorization") ?? "", /^Bearer test-refresh-/);
          expired = false;
          return Response.json(testSession(refreshedDid, "renewed", refreshedOrigin));
        }
        assert.equal(url.origin, hostedPds);
        assert.equal(req.headers.get("atproto-proxy"), BSKY_APPVIEW_PROXY);
        if (expired) return Response.json({ error: "ExpiredToken" }, { status: 401 });
        return Response.json({ feed: [] });
      },
    },
  );

  await runtime.login();
  assert.equal(runtime.agent.did, botDid);
  await runtime.createOrRefreshSession();
  assert.equal(runtime.agent.session?.accessJwt, "test-access-renewed");
  assert.deepEqual(requests, [entryway, hostedPds, entryway, hostedPds]);

  expired = true;
  refreshedDid = otherDid;
  await assert.rejects(runtime.createOrRefreshSession(), /ExpiredToken/);
  assert.equal(runtime.agent.hasSession, false);

  await runtime.login();
  expired = true;
  refreshedDid = botDid;
  refreshedOrigin = "https://another-pds.example.test";
  await assert.rejects(runtime.createOrRefreshSession(), /ExpiredToken/);
  assert.equal(runtime.agent.hasSession, false);
  assert.ok(requests.every((origin) => origin === entryway || origin === hostedPds));
});

test("the bot agent asks the PDS to proxy app.bsky reads to the Bluesky AppView", () => {
  const runtime = createBotAgent({ identifier: "did:plc:example", password: "unused", service: "https://pds.example.com" });
  assert.equal(runtime.agent.proxy, BSKY_APPVIEW_PROXY);
});
