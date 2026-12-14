import assert from "node:assert/strict";
import test from "node:test";
import {
  RESOLVE_HANDLE_SERVICE,
  didWebDocumentUrl,
  formatRegistration,
  parseSubscriberTarget,
  resolveSubscriberIdentity,
  type IdentityFetchers,
} from "../addSubscriber.mts";

const DID = "did:plc:qcwhrvzx6wmi5hz775uyi6fh";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function fetchers(overrides: Partial<IdentityFetchers>): IdentityFetchers & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      return overrides.fetch ? overrides.fetch(url) : json({ error: "unexpected" }, 500);
    },
    fetchPlc: async (did) => {
      calls.push(`plc:${did}`);
      return overrides.fetchPlc ? overrides.fetchPlc(did) : json({ error: "unexpected" }, 500);
    },
  };
}

test("DID はそのまま、ハンドルは @ を外して小文字にする", () => {
  assert.deepEqual(parseSubscriberTarget(DID), { kind: "did", did: DID });
  assert.deepEqual(parseSubscriberTarget(" @Alice.BSKY.social "), { kind: "handle", handle: "alice.bsky.social" });
  assert.deepEqual(parseSubscriberTarget("did:web:example.com"), { kind: "did", did: "did:web:example.com" });
});

test("引数なし・不正な DID・ハンドルでない文字列は登録前に弾く", () => {
  assert.throws(() => parseSubscriberTarget(undefined), /Usage/);
  assert.throws(() => parseSubscriberTarget("  "), /Usage/);
  assert.throws(() => parseSubscriberTarget("did:plc:short"), /Invalid DID/);
  assert.throws(() => parseSubscriberTarget("did:key:z6Mk"), /Invalid DID/);
  assert.throws(() => parseSubscriberTarget("alice"), /Invalid handle/);
  assert.throws(() => parseSubscriberTarget("https://bsky.app/profile/alice.bsky.social"), /Invalid handle/);
});

test("did:web はホストの .well-known を引く（ポートは %3A で書かれる）", () => {
  assert.equal(didWebDocumentUrl("did:web:example.com"), "https://example.com/.well-known/did.json");
  assert.equal(didWebDocumentUrl("did:web:localhost%3A2583"), "https://localhost:2583/.well-known/did.json");
  assert.throws(() => didWebDocumentUrl(DID), /not a did:web/);
});

test("ハンドルは bsky.social の resolveHandle で DID にする", async () => {
  const f = fetchers({ fetch: async () => json({ did: DID }) });
  const identity = await resolveSubscriberIdentity({ kind: "handle", handle: "alice.bsky.social" }, f);
  assert.deepEqual(identity, { did: DID, handle: "alice.bsky.social" });
  assert.deepEqual(f.calls, [
    `${RESOLVE_HANDLE_SERVICE}/xrpc/com.atproto.identity.resolveHandle?handle=alice.bsky.social`,
  ]);
});

test("ハンドルが解決できなければ失敗する", async () => {
  const f = fetchers({ fetch: async () => json({ error: "InvalidRequest", message: "Unable to resolve handle" }, 400) });
  await assert.rejects(
    resolveSubscriberIdentity({ kind: "handle", handle: "nobody.example" }, f),
    /resolveHandle\(nobody\.example\) failed: HTTP 400/,
  );
  const odd = fetchers({ fetch: async () => json({ did: "not-a-did" }) });
  await assert.rejects(
    resolveSubscriberIdentity({ kind: "handle", handle: "alice.bsky.social" }, odd),
    /unexpected DID/,
  );
});

test("DID は DID ドキュメントで実在を確かめ、alsoKnownAs からハンドルを出す", async () => {
  const f = fetchers({
    fetchPlc: async () => json({ id: DID, alsoKnownAs: ["at://alice.bsky.social"] }),
  });
  assert.deepEqual(await resolveSubscriberIdentity({ kind: "did", did: DID }, f), {
    did: DID,
    handle: "alice.bsky.social",
  });
  assert.deepEqual(f.calls, [`plc:${DID}`]);

  const noAka = fetchers({ fetchPlc: async () => json({ id: DID }) });
  assert.deepEqual(await resolveSubscriberIdentity({ kind: "did", did: DID }, noAka), { did: DID, handle: null });
});

test("DID ドキュメントが無い・別の DID のものなら登録しない", async () => {
  const missing = fetchers({ fetchPlc: async () => json({ message: "DID not registered" }, 404) });
  await assert.rejects(resolveSubscriberIdentity({ kind: "did", did: DID }, missing), /HTTP 404/);

  const mismatch = fetchers({ fetchPlc: async () => json({ id: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" }) });
  await assert.rejects(resolveSubscriberIdentity({ kind: "did", did: DID }, mismatch), /id mismatch/);
});

test("did:web は .well-known/did.json を引く", async () => {
  const did = "did:web:example.com";
  const f = fetchers({ fetch: async () => json({ id: did, alsoKnownAs: ["at://example.com"] }) });
  assert.deepEqual(await resolveSubscriberIdentity({ kind: "did", did }, f), { did, handle: "example.com" });
  assert.deepEqual(f.calls, ["https://example.com/.well-known/did.json"]);
});

test("結果の表示: 新規と既存を区別し、did・handle・status・discord_id を出す", () => {
  const created = formatRegistration(
    { did: DID, handle: "alice.bsky.social" },
    { created: true, subscriber: { did: DID, discordId: null, status: "active" } },
  );
  assert.match(created[0], /Registered/);
  assert.ok(created.includes(`  did:        ${DID}`));
  assert.ok(created.includes("  handle:     @alice.bsky.social"));
  assert.ok(created.includes("  status:     active"));
  assert.ok(created.includes("  discord_id: (none)"));

  const existing = formatRegistration(
    { did: DID, handle: null },
    { created: false, subscriber: { did: DID, discordId: "1234", status: "inactive" } },
  );
  assert.match(existing[0], /already exists/);
  assert.ok(existing.includes("  handle:     (unknown)"));
  assert.ok(existing.includes("  status:     inactive"));
  assert.ok(existing.includes("  discord_id: 1234"));
});
