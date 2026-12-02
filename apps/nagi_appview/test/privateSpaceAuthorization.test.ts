import assert from "node:assert/strict";
import { test } from "node:test";
import { P256Keypair } from "@atproto/crypto";
import { DidResolver } from "@atproto/identity";
import { createDelegationToken, createSpaceCredential, spaceHostAud } from "@atproto/space";

process.env.NODE_ENV = "development";
process.env.NAGI_PRIVATE_SPACE_ALLOW_INSECURE = "true";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

test("Space の受け渡しは本人の委任と同期鍵に結び付いた credential を検証する", async (t) => {
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const space = `at:space/${did}/com.suibari.nagi.private/self` as const;
  const signingKey = await P256Keypair.create();
  const unrelatedKey = await P256Keypair.create();
  t.mock.method(DidResolver.prototype, "resolveAtprotoKey", async (issuer: string) => {
    assert.equal(issuer, did);
    return signingKey.did();
  });
  let reply: "valid" | "wrongKey" | "wrongSigner" = "valid";
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    const { credentialKey } = JSON.parse(String(init.body));
    const credential = await createSpaceCredential({
      iss: did,
      sub: space,
      keyId: reply === "wrongKey" ? unrelatedKey.did() : credentialKey,
      keypair: reply === "wrongSigner" ? unrelatedKey : signingKey,
    });
    return Response.json({ credential });
  });
  const { authorizeSync } = await import("../src/privateSpace/spaceClient.js");
  const target = { did, space, pdsUrl: new URL("https://pds.example"), kemKey: signingKey.did() };
  const delegation = (iss: typeof did | typeof other) =>
    createDelegationToken({ iss, sub: space, aud: spaceHostAud(did), keypair: signingKey });

  await assert.rejects(authorizeSync(target, await delegation(other)), /InvalidDelegationToken/);
  assert.equal(fetch.mock.callCount(), 0);

  const token = await delegation(did);
  const credential = await authorizeSync(target, token);
  assert.ok(credential.expiresAt.getTime() > Date.now());
  assert.equal(fetch.mock.callCount(), 1);

  for (const invalid of ["wrongKey", "wrongSigner"] as const) {
    reply = invalid;
    await assert.rejects(authorizeSync(target, token), /InvalidCredential/);
  }
});

test("Space の本文は上限を超えるとストリームを中止する", async () => {
  const { readSpaceBody } = await import("../src/privateSpace/spaceClient.js");
  assert.deepEqual(await readSpaceBody(new Response("ok"), 2), new TextEncoder().encode("ok"));
  for (const headers of [{}, { "content-length": "10" }]) {
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
      },
      cancel() {
        cancelled = true;
      },
    }), { headers });
    await assert.rejects(readSpaceBody(response, 2), /size limit/);
    assert.equal(cancelled, true);
  }
});
