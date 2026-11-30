import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { afterEach, test } from "node:test";
import {
  DEFAULT_PLC_DIRECTORY_URL,
  fetchPlcDocument,
  plcDirectoryUrl,
  plcDocumentUrl,
} from "../src/config/plcDirectory.js";

afterEach(() => {
  delete process.env.PLC_DIRECTORY_URL;
});

test("未設定なら本家の plc.directory を使う", () => {
  assert.equal(plcDirectoryUrl(), DEFAULT_PLC_DIRECTORY_URL);
  assert.equal(
    plcDocumentUrl("did:plc:qcwhrvzx6wmi5hz775uyi6fh").href,
    "https://plc.directory/did:plc:qcwhrvzx6wmi5hz775uyi6fh",
  );
});

test("開発用のローカル PLC へ向けられる", () => {
  process.env.PLC_DIRECTORY_URL = "http://localhost:2582/";
  assert.equal(plcDirectoryUrl(), "http://localhost:2582");
  assert.equal(
    plcDocumentUrl("did:plc:abc").href,
    "http://localhost:2582/did:plc:abc",
  );
});

test("パス付きや http(s) 以外は黙って受け付けない", () => {
  for (const value of ["https://plc.example/mirror", "ftp://plc.example", "plc.directory"]) {
    process.env.PLC_DIRECTORY_URL = value;
    assert.throws(() => plcDirectoryUrl());
  }
});

test("did:plc 以外でパスを組まない", () => {
  for (const value of ["did:web:example.com", "did:plc:../../admin", "did:plc:ABC"]) {
    assert.throws(() => plcDocumentUrl(value));
  }
});

test("既定の plc.directory は公開ホスト判定を通して取得する", async (t) => {
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "192.0.2.10", family: 4 }]);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://plc.directory/did:plc:abc");
    assert.equal(init.redirect, "manual");
    return Response.json({});
  });
  await fetchPlcDocument("did:plc:abc");
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("PLC_DIRECTORY_URL を設定したらローカルの PLC から取得する", async (t) => {
  process.env.PLC_DIRECTORY_URL = "http://localhost:2582";
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "127.0.0.1", family: 4 }]);
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, "http://localhost:2582/did:plc:abc");
    return Response.json({});
  });
  await fetchPlcDocument("did:plc:abc");
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 1);
});
