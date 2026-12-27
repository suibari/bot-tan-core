import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";

// config はこのプロセスで1回だけ読まれるので、import の前に鍵と許可する origin を置く。
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.NAGI_OAUTH_CLIENT_PRIVATE_JWK = JSON.stringify({
  ...privateKey.export({ format: "jwk" }),
  kid: "route-test",
});
process.env.NAGI_CLIENT_ORIGIN = "https://nagi.suibari.com";
process.env.NAGI_BOT_DID = "did:plc:oauthclientassertionroute";

const { postOAuthClientAssertion } = await import("../src/routes/oauthClientAssertion.js");
const { errorHandler } = await import("../src/middleware/errors.js");

async function post(headers: Record<string, string>, body: unknown) {
  const app = express();
  app.use(express.json());
  app.post("/api/oauth/client-assertion", postOAuthClientAssertion);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/oauth/client-assertion`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("refuses a request from another site's page with 403", async () => {
  const result = await post(
    { origin: "https://evil.example" },
    { endpoint: "https://bsky.social/oauth/token" },
  );
  assert.equal(result.status, 403);
  assert.equal(result.body.error, "OriginNotAllowed");
  assert.equal(result.body.clientAssertion, undefined);
});

test("refuses a request without Origin with 403", async () => {
  const result = await post({}, { endpoint: "https://bsky.social/oauth/token" });
  assert.equal(result.status, 403);
});

test("refuses private addresses before fetching anything", async () => {
  const result = await post(
    { origin: "https://nagi.suibari.com" },
    { endpoint: "https://127.0.0.1/oauth/token" },
  );
  assert.equal(result.status, 400);
  assert.equal(result.body.error, "InvalidEndpoint");
});

test("refuses a body without an endpoint", async () => {
  const result = await post({ origin: "https://nagi.suibari.com" }, {});
  assert.equal(result.status, 400);
});
