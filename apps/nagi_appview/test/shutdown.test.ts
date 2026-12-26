import assert from "node:assert/strict";
import { createServer, request, Agent, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { closeHttpServer } from "../src/util/closeHttpServer.js";
import { settleWithin } from "../src/util/settleWithin.js";

test("settleWithin は全部片付けば true、締め切りを過ぎれば false", async () => {
  assert.equal(
    await settleWithin([Promise.resolve(1), Promise.reject(new Error("x")), undefined], 1_000),
    true,
  );
  const startedAt = Date.now();
  assert.equal(await settleWithin([new Promise(() => {})], 50), false);
  assert.ok(Date.now() - startedAt < 1_000);
});

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    ),
  );

const get = (port: number, path: string, agent: Agent) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, agent }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });

test("closeHttpServer は keep-alive の接続が残っていてもすぐ閉じる", async () => {
  const server = createServer((_req, res) => res.end("ok"));
  const port = await listen(server);
  const agent = new Agent({ keepAlive: true });
  try {
    assert.equal((await get(port, "/", agent)).body, "ok");
    const startedAt = Date.now();
    await closeHttpServer(server, 5_000);
    // 猶予（5秒）を待たずに閉じる。遊んでいる keep-alive は即座に切る。
    assert.ok(Date.now() - startedAt < 1_000);
    assert.equal(server.listening, false);
  } finally {
    agent.destroy();
  }
});

test("closeHttpServer は処理中のリクエストを猶予内なら返し切る", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const server = createServer(async (_req, res) => {
    await gate;
    res.end("done");
  });
  const port = await listen(server);
  const agent = new Agent({ keepAlive: true });
  try {
    const inFlight = get(port, "/", agent);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closed = closeHttpServer(server, 2_000);
    setTimeout(release, 100);
    assert.deepEqual(await inFlight, { status: 200, body: "done" });
    await closed;
  } finally {
    agent.destroy();
  }
});

test("closeHttpServer は猶予を過ぎた接続を切って抜ける", async () => {
  const server = createServer(() => {
    // 応答しない
  });
  const port = await listen(server);
  const agent = new Agent({ keepAlive: true });
  try {
    const inFlight = get(port, "/", agent).catch((error) => error);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const startedAt = Date.now();
    await closeHttpServer(server, 100);
    assert.ok(Date.now() - startedAt < 1_000);
    assert.ok((await inFlight) instanceof Error);
  } finally {
    agent.destroy();
  }
});

test("closeHttpServer は待ち受けていないサーバーでも解決する", async () => {
  await closeHttpServer(createServer(), 100);
});
