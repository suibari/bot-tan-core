import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {
  ApiError,
  errorHandler,
  rateLimitedError,
  retryAfterSeconds,
} from "../src/middleware/errors.js";

test("retryAfterSeconds rounds up and never returns 0", () => {
  assert.equal(retryAfterSeconds(0), 1);
  assert.equal(retryAfterSeconds(-5), 1);
  assert.equal(retryAfterSeconds(1), 1);
  assert.equal(retryAfterSeconds(1_001), 2);
  assert.equal(retryAfterSeconds(45_000), 45);
});

const serve = async (error: Error) => {
  const app = express();
  app.get("/", (_req, _res, next) => next(error));
  app.use(errorHandler);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await fetch(`http://127.0.0.1:${port}/`);
  } finally {
    server.close();
  }
};

test("rate limited errors carry Retry-After", async () => {
  const res = await serve(rateLimitedError("rate_limited", "slow down", 12_300));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "13");
  assert.deepEqual(await res.json(), {
    error: "rate_limited",
    message: "slow down",
    retryAfterSeconds: 13,
  });
});

test("other errors have no Retry-After", async () => {
  const res = await serve(new ApiError(400, "invalid_request", "bad"));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("retry-after"), null);
});

test("details are merged into the body without overriding error and message", async () => {
  const res = await serve(
    new ApiError(409, "duplicate_news", "dup", undefined, {
      existing: { uri: "at://did:plc:a/com.suibari.nagi.news/1", cid: "bafy" },
      error: "spoofed",
    }),
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), {
    existing: { uri: "at://did:plc:a/com.suibari.nagi.news/1", cid: "bafy" },
    error: "duplicate_news",
    message: "dup",
  });
});

test("500 responses never include details", async () => {
  const res = await serve(new ApiError(500, "internal", "secret", undefined, { leak: true }));
  assert.deepEqual(await res.json(), {
    error: "internal",
    message: "Service temporarily unavailable",
  });
});
