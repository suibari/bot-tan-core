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
import { errorHandler } from "../src/middleware/errors.js";
import type { RateLimitedRequest } from "../src/middleware/rateLimitStats.js";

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
      // 分けて確かめるテスト以外は、DID と IP の枠を同じ大きさにする。
      guestLimit: options.limit ?? 100,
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
  app.use(errorHandler);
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

test("concurrent unverified bearers past the failure limit get 429 before being verified", async () => {
  // 検証（実際は DID の外部解決）に時間がかかる間に、同じ IP から偽の Bearer を同時に送る。
  const { app, verified } = xrpcApp({
    authFailureLimit: 2,
    verify: (req) => {
      const header = req.header("authorization");
      if (!header) return undefined;
      verified.push(issOf(header));
      return new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("bad signature")), 100),
      );
    },
  });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getProfile}`;
    const result = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call(url, `did:plc:fake${i}`)),
    );
    assert.deepEqual(
      [...result].sort(),
      [200, 200, 429, 429, 429, 429],
    );
    // 枠を超えた分は、先に送った分の検証が終わる前でも検証に進まない。
    assert.equal(verified.length, 2);
    // 同時に送った分も失敗として残るので、後から来た偽 Bearer も止まる。
    assert.equal(await call(url, "did:plc:late"), 429);
    assert.equal(verified.length, 2);
  });
});

test("verified bearers are refunded and do not use up the failure limit", async () => {
  const alice = "did:plc:alice";
  const { app, verified } = xrpcApp({ authFailureLimit: 2, trusted: [alice] });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getTimeline}`;
    const result: number[] = [];
    for (let i = 0; i < 5; i++) result.push(await call(url, alice));
    // 上限の 2 を超えて送っても、検証が通った分はゲートで数えた分が戻る。
    assert.deepEqual(result, [200, 200, 200, 200, 200]);
    // 同時に送っても、上限内なら通り、通った後は戻る。
    assert.deepEqual(await Promise.all([call(url, alice), call(url, alice)]), [200, 200]);
    // 失敗の枠は丸ごと残っている。
    assert.deepEqual(
      [await call(url, "did:plc:fake0"), await call(url, "did:plc:fake1"), await call(url, "did:plc:fake2")],
      [200, 200, 429],
    );
    assert.equal(verified.filter((did) => did === alice).length, 7);
  });
});

test("a failed bearer is counted once, not twice", async () => {
  const { app, verified } = xrpcApp({ authFailureLimit: 4 });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getProfile}`;
    const result: number[] = [];
    for (let i = 0; i < 5; i++) result.push(await call(url, `did:plc:fake${i}`));
    // 1件ごとに 2 つ数えていたら、3件目で枠（4）を超えて 429 になる。
    assert.deepEqual(result, [200, 200, 200, 200, 429]);
    assert.equal(verified.length, 4);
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

test("signed-in viewers get a larger general limit than guests on the same IP", async () => {
  const alice = "did:plc:alice";
  const limited: RateLimitedRequest[] = [];
  const { app } = xrpcApp({
    limit: 4,
    guestLimit: 2,
    trusted: [alice, "did:web:a.example"],
    onLimited: (request) => limited.push(request),
  });
  await withServer(app, async (base) => {
    const url = `${base}/xrpc/${NAGI.getTimeline}`;
    const signedIn: number[] = [];
    for (let i = 0; i < 5; i++) signedIn.push(await call(url, alice));
    assert.deepEqual(signedIn, [200, 200, 200, 200, 429]);
    // 検証を通らない Bearer と did:web は、未ログインと同じ IP の枠で数える。
    assert.deepEqual(
      [await call(url), await call(url, "did:plc:fake"), await call(url, "did:web:a.example")],
      [200, 200, 429],
    );
    const response = await fetch(url);
    assert.equal(response.status, 429);
    const seconds = Number(response.headers.get("retry-after"));
    assert.ok(seconds >= 1 && seconds <= 60);
    // ヘッダーを読めない経路のために、同じ秒数を本文にも入れる。
    assert.deepEqual(await response.json(), {
      error: "RateLimitExceeded",
      message: "Too many requests, please try again later.",
      retryAfterSeconds: seconds,
    });
    assert.deepEqual(
      limited.map(({ bucket, verified, path }) => ({ bucket, verified, path })),
      [true, false, false].map((verified) => ({
        bucket: "general",
        verified,
        path: `/${NAGI.getTimeline}`,
      })),
    );
    assert.equal(limited[0]!.key, alice);
  });
});

test("429s from the emoji and auth failure buckets are reported as such", async () => {
  const limited: RateLimitedRequest[] = [];
  const { app } = xrpcApp({
    emojiReadLimit: 1,
    authFailureLimit: 1,
    onLimited: (request) => limited.push(request),
  });
  await withServer(app, async (base) => {
    await statuses(`${base}/xrpc/${NAGI.getEmoji}`, 2);
    await call(`${base}/xrpc/${NAGI.getProfile}`, "did:plc:fake0");
    const rejected = await fetch(`${base}/xrpc/${NAGI.getProfile}`, {
      headers: { authorization: bearerFor("did:plc:fake1") },
    });
    const { retryAfterSeconds } = await rejected.json() as { retryAfterSeconds: number };
    assert.ok(retryAfterSeconds >= 1 && retryAfterSeconds <= 60);
    assert.equal(rejected.headers.get("retry-after"), String(retryAfterSeconds));
    assert.deepEqual(limited.map(({ bucket }) => bucket), ["emoji_read", "auth_failure"]);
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

test("the public app lets browsers on the client origin read Retry-After on a 429", async () => {
  process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
  process.env.NAGI_BOT_DID ??= "did:plc:bot";
  const { config, perApiInstance } = await import("../src/config.js");
  const { createPublicApp } = await import("../src/app.js");
  await withServer(createPublicApp(), async (base) => {
    const origin = config.clientOrigins[0]!;
    // 未知の id は DB に触れず 404 になる。1分300回の枠を使い切って 429 を出す。
    const get = () => fetch(`${base}/api/app-icon/unknown`, { headers: { origin } });
    for (let i = 0; i < perApiInstance(300); i++) await (await get()).arrayBuffer();
    const limited = await get();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("access-control-allow-origin"), origin);
    assert.equal(limited.headers.get("access-control-expose-headers"), "Retry-After");
    const body = await limited.json() as { retryAfterSeconds: number };
    assert.equal(limited.headers.get("retry-after"), String(body.retryAfterSeconds));
  });
});
