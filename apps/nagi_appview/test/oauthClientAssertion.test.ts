import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { ApiError, errorHandler } from "../src/middleware/errors.js";
import {
  CLIENT_ASSERTION_TYPE,
  clientPublicJwks,
  createClientAssertionSigner,
  importClientPrivateKey,
  type MetadataFetcher,
} from "../src/services/oauthClientAssertion.js";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const privateJwk = { ...privateKey.export({ format: "jwk" }), kid: "test-key" } as Record<
  string,
  unknown
>;

const bskyMetadata = {
  issuer: "https://bsky.social",
  pushed_authorization_request_endpoint: "https://bsky.social/oauth/par",
  token_endpoint: "https://bsky.social/oauth/token",
  revocation_endpoint: "https://bsky.social/oauth/revoke",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  token_endpoint_auth_signing_alg_values_supported: ["RS256", "ES256"],
};

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

function signerWith(
  fetchMetadata: MetadataFetcher = async () => bskyMetadata,
  clientOrigins = ["https://nagi.suibari.com", "https://nagi-dev.suibari.com", "http://localhost:5173"],
) {
  return createClientAssertionSigner({ privateJwk, clientOrigins, fetchMetadata, now: () => NOW });
}

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiError, `expected ApiError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected the signer to refuse");
}

test("signs an RFC 7523 assertion for the caller's own client_id and the issuer", async () => {
  const result = await signerWith().sign({
    origin: "https://nagi.suibari.com",
    endpoint: "https://bsky.social/oauth/token",
  });
  assert.equal(result.clientAssertionType, CLIENT_ASSERTION_TYPE);
  const [header, payload, signature] = result.clientAssertion.split(".");
  assert.deepEqual(decode(header), { alg: "ES256", typ: "JWT", kid: "test-key" });
  const claims = decode(payload);
  assert.equal(claims.iss, "https://nagi.suibari.com/client-metadata.json");
  assert.equal(claims.sub, "https://nagi.suibari.com/client-metadata.json");
  assert.equal(claims.aud, "https://bsky.social");
  assert.equal(claims.iat, NOW / 1000);
  assert.equal(claims.exp, NOW / 1000 + 60);
  assert.match(claims.jti, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(Object.keys(claims).sort(), ["aud", "exp", "iat", "iss", "jti", "sub"]);

  const publicKey = createPublicKey({ key: clientPublicJwks(privateJwk).keys[0] as never, format: "jwk" });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  );
});

test("uses a fresh jti for every assertion", async () => {
  const signer = signerWith();
  const input = { origin: "https://nagi.suibari.com", endpoint: "https://bsky.social/oauth/par" };
  const jtis = new Set<string>();
  for (let i = 0; i < 5; i++)
    jtis.add(decode((await signer.sign(input)).clientAssertion.split(".")[1]).jti);
  assert.equal(jtis.size, 5);
});

test("names nagi-dev's own client_id when nagi-dev asks", async () => {
  const result = await signerWith().sign({
    origin: "https://nagi-dev.suibari.com",
    endpoint: "https://bsky.social/oauth/revoke",
  });
  assert.equal(decode(result.clientAssertion.split(".")[1]).iss, "https://nagi-dev.suibari.com/client-metadata.json");
});

test("refuses origins outside the client list, a missing Origin and loopback clients", async () => {
  const signer = signerWith();
  for (const origin of [undefined, "https://evil.example", "http://localhost:5173", "null"]) {
    const error = await rejection(signer.sign({ origin, endpoint: "https://bsky.social/oauth/token" }));
    assert.equal(error.status, 403);
  }
});

test("refuses endpoints that are not https URLs", async () => {
  const signer = signerWith();
  for (const endpoint of [
    undefined,
    42,
    "not a url",
    "http://bsky.social/oauth/token",
    "https://user:pass@bsky.social/oauth/token",
    "https://bsky.social/oauth/token?x=1",
    "https://bsky.social/oauth/token#x",
  ]) {
    const error = await rejection(signer.sign({ origin: "https://nagi.suibari.com", endpoint }));
    assert.equal(error.status, 400, String(endpoint));
  }
});

test("refuses URLs that are not the server's PAR, token or revocation endpoint", async () => {
  const error = await rejection(
    signerWith().sign({ origin: "https://nagi.suibari.com", endpoint: "https://bsky.social/xrpc/foo" }),
  );
  assert.equal(error.status, 400);
});

test("refuses origins without compatible authorization server metadata", async () => {
  const cases: unknown[] = [
    undefined,
    "nope",
    { ...bskyMetadata, issuer: "https://other.example" },
    { ...bskyMetadata, token_endpoint_auth_methods_supported: ["none"] },
    { ...bskyMetadata, token_endpoint_auth_signing_alg_values_supported: ["RS256"] },
  ];
  for (const metadata of cases) {
    const error = await rejection(
      signerWith(async () => metadata).sign({
        origin: "https://nagi.suibari.com",
        endpoint: "https://bsky.social/oauth/token",
      }),
    );
    assert.equal(error.status, 400, JSON.stringify(metadata));
  }
});

test("accepts servers that do not list signing algorithms (ES256 is the atproto default)", async () => {
  const { token_endpoint_auth_signing_alg_values_supported: _algs, ...metadata } = bskyMetadata;
  const result = await signerWith(async () => metadata).sign({
    origin: "https://nagi.suibari.com",
    endpoint: "https://bsky.social/oauth/token",
  });
  assert.equal(decode(result.clientAssertion.split(".")[1]).aud, "https://bsky.social");
});

test("fetches the metadata of the endpoint's own origin and remembers it", async () => {
  const origins: string[] = [];
  const signer = signerWith(async (origin) => {
    origins.push(origin);
    return { ...bskyMetadata, issuer: origin, token_endpoint: `${origin}/oauth/token` };
  });
  const input = { origin: "https://nagi.suibari.com", endpoint: "https://pds.nagi.nexus/oauth/token" };
  const first = await signer.sign(input);
  await signer.sign(input);
  assert.deepEqual(origins, ["https://pds.nagi.nexus"]);
  assert.equal(decode(first.clientAssertion.split(".")[1]).aud, "https://pds.nagi.nexus");
});

test("does not remember a failed lookup", async () => {
  let calls = 0;
  const signer = signerWith(async () => (++calls === 1 ? undefined : bskyMetadata));
  const input = { origin: "https://nagi.suibari.com", endpoint: "https://bsky.social/oauth/token" };
  await rejection(signer.sign(input));
  await signer.sign(input);
  assert.equal(calls, 2);
});

test("passes through an unreachable authorization server as 502", async () => {
  const error = await rejection(
    signerWith(async () => {
      throw new ApiError(502, "AuthorizationServerUnavailable", "down");
    }).sign({ origin: "https://nagi.suibari.com", endpoint: "https://bsky.social/oauth/token" }),
  );
  assert.equal(error.status, 502);
});

test("only imports EC P-256 private keys with a kid", () => {
  const { kid: _kid, ...withoutKid } = privateJwk;
  const { d: _d, ...publicOnly } = privateJwk;
  for (const jwk of [withoutKid, publicOnly, { ...privateJwk, crv: "P-384" }]) {
    assert.throws(() => importClientPrivateKey(jwk));
  }
  assert.equal(importClientPrivateKey(privateJwk).kid, "test-key");
});

test("the public JWKS never carries the private component", () => {
  const jwks = clientPublicJwks(privateJwk);
  assert.deepEqual(Object.keys(jwks.keys[0]).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"]);
});

test("the route answers 501 without a key and never caches", async () => {
  delete process.env.NAGI_OAUTH_CLIENT_PRIVATE_JWK;
  process.env.NAGI_BOT_DID ??= "did:plc:oauthclientassertiontest";
  const { postOAuthClientAssertion } = await import("../src/routes/oauthClientAssertion.js");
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
      headers: { "content-type": "application/json", origin: "https://nagi.suibari.com" },
      body: JSON.stringify({ endpoint: "https://bsky.social/oauth/token" }),
    });
    assert.equal(response.status, 501);
    assert.equal((await response.json()).error, "NotConfigured");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
