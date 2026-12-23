import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { MisskeyStream, redactToken, type MisskeyStreamHealthEvent } from "../src/misskey/stream.js";

test("main チャンネルのリアクション通知だけを onReaction に渡す", () => {
  let reactions = 0;
  const stream = new MisskeyStream("https://misskey.example", "token", {
    onNote: () => {},
    onFollowed: () => {},
    onReconnect: () => {},
    onReaction: () => {
      reactions += 1;
    },
  });
  // 接続せずに受信処理だけを試す
  const dispatch = (body: unknown) =>
    (stream as unknown as { dispatch(raw: string): void }).dispatch(
      JSON.stringify({ type: "channel", body }),
    );
  dispatch({ id: "main", type: "notification", body: { type: "reaction", reaction: "👍" } });
  dispatch({ id: "main", type: "notification", body: { type: "follow" } });
  dispatch({ id: "home", type: "notification", body: { type: "reaction" } });
  assert.equal(reactions, 1);
});

const nextEvent = (events: MisskeyStreamHealthEvent[], count: number, timeoutMs = 5_000) =>
  new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (events.length >= count) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`health events: ${JSON.stringify(events)}`));
      setTimeout(poll, 10);
    };
    poll();
  });

test("接続の open と pong で ok、切断で失敗、再接続でまた ok。自分で閉じたときは失敗にしない", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const sockets: ServerSocket[] = [];
  server.on("connection", (socket) => sockets.push(socket));

  const events: MisskeyStreamHealthEvent[] = [];
  let reconnects = 0;
  const stream = new MisskeyStream(`http://127.0.0.1:${port}`, "secret-token", {
    onNote: () => {},
    onFollowed: () => {},
    onReconnect: () => {
      reconnects += 1;
    },
    onHealth: (event) => events.push(event),
  });
  try {
    stream.start();
    await nextEvent(events, 1);
    assert.deepEqual(events[0], { ok: true, detail: { event: "open" } });

    // ping の応答（pong）でも ok を報告する
    (stream as unknown as { socket: { ping(): void } }).socket.ping();
    await nextEvent(events, 2);
    assert.deepEqual(events[1], { ok: true, detail: { event: "pong" } });

    // サーバー側（Misskey）から切られたら失敗。トークンは出さない
    sockets[0]!.terminate();
    await nextEvent(events, 3);
    const failure = events[2]!;
    assert.equal(failure.ok, false);
    assert.match(failure.ok ? "" : failure.error.message, /Misskey stream closed/);
    assert.doesNotMatch(failure.ok ? "" : failure.error.message, /secret-token/);

    // 1秒後に張り直して、また ok
    await nextEvent(events, 4);
    assert.deepEqual(events[3], { ok: true, detail: { event: "open" } });
    assert.equal(reconnects, 1);

    // 停止のための close は障害ではない
    stream.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(events.length, 4);
  } finally {
    stream.close();
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
});

test("接続できないときは error / close を失敗として報告し、報告側の例外でストリームを止めない", async () => {
  // 何も待ち受けていないポートへつなぐ
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");

  const events: MisskeyStreamHealthEvent[] = [];
  const stream = new MisskeyStream(`http://127.0.0.1:${port}`, "secret-token", {
    onNote: () => {},
    onFollowed: () => {},
    onReconnect: () => {},
    onHealth: (event) => {
      events.push(event);
      throw new Error("health store is down");
    },
  });
  try {
    stream.start();
    await nextEvent(events, 2);
    assert.ok(events.every((event) => !event.ok));
  } finally {
    stream.close();
  }
});

test("エラー文からトークンを伏せる", () => {
  assert.equal(
    redactToken("Unexpected server response: 401 wss://misskey.example/streaming?i=abc123", "abc123"),
    "Unexpected server response: 401 wss://misskey.example/streaming?i=[redacted]",
  );
  assert.equal(redactToken("plain", ""), "plain");
});
