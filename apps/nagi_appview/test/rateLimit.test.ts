import assert from "node:assert/strict";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  createRateLimit,
  createXrpcRateLimits,
  isEmojiReadRequest,
  type XrpcRateLimitOptions,
} from "../src/middleware/rateLimit.js";

async function withServer(
  app: express.Express,
  run: (base: string) => Promise<void>,
) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const statuses = async (url: string, times: number) => {
  const result: number[] = [];
  for (let i = 0; i < times; i++) result.push((await fetch(url)).status);
  return result;
};

test("does not count requests when rate limiting is disabled (development)", async () => {
  const app = express();
  app.get("/x", createRateLimit(false, { windowMs: 60_000, limit: 1 }), (_req, res) =>
    res.send("ok"),
  );
  await withServer(app, async (base) => {
    assert.deepEqual(await statuses(`${base}/x`, 3), [200, 200, 200]);
  });
});

test("returns 429 past the limit when enabled (production)", async () => {
  const app = express();
  app.get("/x", createRateLimit(true, { windowMs: 60_000, limit: 1 }), (_req, res) =>
    res.send("ok"),
  );
  await withServer(app, async (base) => {
    assert.deepEqual(await statuses(`${base}/x`, 2), [200, 429]);
  });
});

// 偽の JWT: payload の iss だけを読める形。署名検証の代わりに、iss が trusted に
// 入っているときだけ通す verify を使う。
const bearerFor = (iss: string) => {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `Bearer ${part({ alg: "ES256K" })}.${part({ iss })}.sig`;
};
const issOf = (header: string) =>
  JSON.parse(
    Buffer.from(header.split(" ")[1]!.split(".")[1]!, "base64url").toString(),
  ).iss as string;

function xrpcApp(
  options: Partial<XrpcRateLimitOptions> & { trusted?: string[] } = {},
) {
  const trusted = new Set(options.trusted ?? []);
  const verified: string[] = [];
  const app = express();
  app.use(
    "/xrpc",
    ...createXrpcRateLimits({
      enabled: true,
      limit: 100,
      emojiReadLimit: 100,
      authFailureLimit: 100,
      verify: (req) => {
        const header = req.header("authorization");
        if (!header) return undefined;
        const iss = issOf(header);
        verified.push(iss);
        return trusted.has(iss)
          ? Promise.resolve(iss)
          : Promise.reject(new Error("bad signature"));
      },
      ...options,
    }),
    (_req, res) => res.send("ok"),
  );
  return { app, verified };
}

const call = (url: string, iss?: string) =>
  fetch(url, iss ? { headers: { authorization: bearerFor(iss) } } : {}).then(
    (res) => res.status,
  );

test("emoji reads use their own bucket and do not exhaust the general xrpc limit", async () => {
  const { app } = xrpcApp({ limit: 1, emojiReadLimit: 5 });
  await withServer(app, async (base) => {
    const getEmoji = `${base}/xrpc/${NAGI.getEmoji}?uri=x`;
    assert.deepEqual(await statuses(getEmoji, 3), [200, 200, 200]);
    // 絵文字を何度引いても、タイムラインの枠はまだ残っている。
    assert.equal((await fetch(`${base}/xrpc/${NAGI.getTimeline}`)).status, 200);
    assert.equal((await fetch(`${base}/xrpc/${NAGI.getTimeline}`)).status, 429);
    // 絵文字側は自分の枠を使い切るまで通る。
    assert.deepEqual(await statuses(getEmoji, 3), [200, 200, 429]);
  });
});

test("changing the iss of an unverified bearer does not escape the limit", async () => {
  const { app } = xrpcApp({ limit: 3 });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.searchActors}`;
    const result: number[] = [];
    for (let i = 0; i < 5; i++) result.push(await call(url, `did:plc:fake${i}`));
    assert.deepEqual(result, [200, 200, 200, 429, 429]);
    // 偽 JWT は IP のバケットを食うので、Bearer なしの同じ IP も止まる。
    assert.equal(await call(url), 429);
  });
});

test("unverified bearers past the failure limit get 429 without being verified again", async () => {
  const { app, verified } = xrpcApp({ authFailureLimit: 2 });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getProfile}`;
    const result: number[] = [];
    for (let i = 0; i < 5; i++) result.push(await call(url, `did:plc:fake${i}`));
    assert.deepEqual(result, [200, 200, 429, 429, 429]);
    // 枠を超えた後は検証（=偽 DID の解決）をしない。
    assert.deepEqual(verified, ["did:plc:fake0", "did:plc:fake1"]);
    // Bearer なしの公開リクエストは失敗の枠と関係ない。
    assert.equal(await call(url), 200);
  });
});

test("verified viewers are counted per DID even from one IP (shared PDS)", async () => {
  const alice = "did:plc:alice";
  const bob = "did:plc:bob";
  const { app } = xrpcApp({ limit: 2, authFailureLimit: 1, trusted: [alice, bob] });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getTimeline}`;
    assert.deepEqual([await call(url, alice), await call(url, alice)], [200, 200]);
    assert.equal(await call(url, alice), 429);
    // 同じ IP（PDS）からでも、別の DID は別のバケット。正当な Bearer は失敗の枠も食わない。
    assert.deepEqual([await call(url, bob), await call(url, bob)], [200, 200]);
    // 認証済みの数え方は IP のバケットにも影響しない。
    assert.deepEqual([await call(url), await call(url)], [200, 200]);
    assert.equal(await call(url), 429);
  });
});

test("did:web viewers are counted per IP because anyone can mint them", async () => {
  const trusted = ["did:web:a.example", "did:web:b.example", "did:web:c.example"];
  const { app } = xrpcApp({ limit: 2, trusted });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getTimeline}`;
    const result: number[] = [];
    for (const did of trusted) result.push(await call(url, did));
    assert.deepEqual(result, [200, 200, 429]);
  });
});

test("does not verify bearers when rate limiting is disabled (development)", async () => {
  const { app, verified } = xrpcApp({ enabled: false, limit: 1 });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getTimeline}`;
    assert.deepEqual(
      [await call(url, "did:plc:x"), await call(url, "did:plc:x")],
      [200, 200],
    );
    assert.deepEqual(verified, []);
  });
});

test("semantic emoji search stays in the general bucket because it calls Ollama", () => {
  const path = `/${NAGI.searchEmojis}`;
  assert.equal(isEmojiReadRequest({ path, query: {} }), true);
  assert.equal(isEmojiReadRequest({ path, query: { semantic: "false" } }), true);
  assert.equal(isEmojiReadRequest({ path, query: { semantic: "true" } }), false);
  assert.equal(isEmojiReadRequest({ path: `/${NAGI.getEmoji}`, query: {} }), true);
  assert.equal(
    isEmojiReadRequest({ path: `/${NAGI.createEmojiGeneration}`, query: {} }),
    false,
  );
});

test("the route's service auth reuses the rate limiter's verification", async () => {
  process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
  process.env.NAGI_BOT_DID ??= "did:plc:bot";
  const { verifyServiceAuth } = await import("../src/auth/serviceAuth.js");
  const headers: Record<string, string> = {
    authorization: bearerFor("did:plc:fake"),
  };
  const req = { header: (name: string) => headers[name] };
  const first = verifyServiceAuth(req, NAGI.getProfile);
  // 同じリクエスト・同じ lxm なら、失敗した検証もそのまま返す（DID 解決をやり直さない）。
  assert.equal(verifyServiceAuth(req, NAGI.getProfile), first);
  await assert.rejects(first!);
  // 別のリクエストは別に検証する。
  const other = verifyServiceAuth({ header: req.header }, NAGI.getProfile);
  assert.notEqual(other, first);
  await assert.rejects(other!);
  assert.equal(verifyServiceAuth({ header: () => undefined }, NAGI.getProfile), undefined);
});
