import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, mock, test } from "node:test";

// ゲストのおみくじ（docs/hatsunagi-omikuji-records.md「ゲスト」）。HTTP の入口から通す。
// DB はつながらない URL にして、この経路が DB に触らないことも一緒に確かめる。
process.env.DATABASE_URL = "postgres://user:pass@127.0.0.1:1/unused";
process.env.NAGI_BOT_DID ??= "did:plc:bot";
process.env.NAGI_APPVIEW_API_INSTANCES = "2";
delete process.env.NODE_ENV;

type BotRequest = { path?: string; body: { key: string; title: string; items: string[]; mayStart: boolean } };
const botRequests: BotRequest[] = [];
let botReply: (body: BotRequest["body"]) => { status?: number; body: unknown };
const botServer = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const request = { path: req.url, body: JSON.parse(body) };
    botRequests.push(request);
    const reply = botReply(request.body);
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  });
});
await new Promise<void>((resolve) => botServer.listen(0, "127.0.0.1", resolve));
const botUrl = `http://127.0.0.1:${(botServer.address() as AddressInfo).port}`;

const { createPublicApp } = await import("../src/app.js");
const { OMIKUJI_TITLES, omikujiItemByKey } = await import("@bsky-affirmative-bot/shared-configs");
const server = createPublicApp().listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.drawGuestOmikuji`;

const TOKEN = "t".repeat(64);
const DURING = new Date("2027-01-03T12:00:00+09:00");
let ip = 0;
const draw = async (body: unknown = { deviceToken: TOKEN }, from = `203.0.113.${ip}`) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": from },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
};

before(() => mock.timers.enable({ apis: ["Date"], now: DURING }));
beforeEach(() => {
  ip += 1;
  botRequests.length = 0;
  process.env.NAGI_BOT_SERVER_URL = botUrl;
  botReply = () => ({ body: { state: "writing", started: true } });
  mock.timers.setTime(DURING.getTime());
});
after(() => {
  mock.timers.reset();
  server.close();
  server.closeAllConnections();
  botServer.close();
  botServer.closeAllConnections();
});

test("同じ端末トークンなら同じ紙。生のトークンは bot server に渡さない", async () => {
  const first = await draw();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Object.keys(first.body), ["paper"]);
  const { paper } = first.body;
  assert.equal(paper.year, 2027);
  assert.equal(paper.commentStatus, "writing");
  assert.ok(OMIKUJI_TITLES.includes(paper.title));
  assert.equal(new Set(paper.items.map((item: any) => item.key)).size, 3);
  for (const item of paper.items) assert.equal(item.labelJa, omikujiItemByKey(item.key)?.labelJa);
  assert.deepEqual((await draw()).body, first.body);

  assert.equal(botRequests[0].path, "/omikuji/guest");
  assert.deepEqual(Object.keys(botRequests[0].body).sort(), ["items", "key", "mayStart", "title"]);
  assert.match(botRequests[0].body.key, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(botRequests).includes(TOKEN), false);

  const papers = new Set<string>();
  for (let i = 0; i < 8; i += 1) papers.add(JSON.stringify((await draw({ deviceToken: `${i}`.repeat(40) })).body));
  assert.ok(papers.size > 1);
});

test("解説が書けたら、サインイン済みの人と同じ形の紙で返す", async () => {
  botReply = (body) => ({
    body: {
      state: "ready",
      started: false,
      comment: { commentJa: "締め", commentEn: "closing", items: body.items.map((key) => ({ key, ja: `${key}-ja`, en: `${key}-en` })) },
    },
  });
  const { paper } = (await draw()).body;
  assert.equal(paper.commentStatus, "ready");
  assert.equal(paper.commentJa, "締め");
  assert.equal(paper.commentEn, "closing");
  for (const item of paper.items) assert.deepEqual([item.commentJa, item.commentEn], [`${item.key}-ja`, `${item.key}-en`]);
});

test("bot server に届かないときは writing、書けなかったときは failed", async () => {
  botReply = () => ({ status: 500, body: {} });
  assert.equal((await draw()).body.paper.commentStatus, "writing");
  botReply = () => ({ body: { state: "failed", started: false } });
  const failed = await draw();
  assert.equal(failed.status, 200);
  assert.equal(failed.body.paper.commentStatus, "failed");
  assert.equal(failed.body.paper.items.length, 3);
});

test("端末トークンの形が違えば 400", async () => {
  for (const body of [{}, { deviceToken: "short" }, { deviceToken: "x".repeat(129) }, { deviceToken: 1 }]) {
    const response = await draw(body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "invalid_request");
  }
  assert.equal(botRequests.length, 0);
});

test("公開前は preview を付けても 403 で、生成も頼まない", async () => {
  mock.timers.setTime(new Date("2026-12-31T23:59:59+09:00").getTime());
  for (const body of [{ deviceToken: TOKEN }, { deviceToken: TOKEN, preview: true }, { deviceToken: TOKEN, preview: "1" }]) {
    const response = await draw(body);
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "Closed");
  }
  assert.equal(botRequests.length, 0);
});

test("期間が終わったら新しくは引けず、書き始めた分だけ受け取れる", async () => {
  mock.timers.setTime(new Date("2027-01-08T00:00:00+09:00").getTime());
  botReply = () => ({ body: { state: "limited", started: false } });
  assert.equal((await draw()).body.error, "Closed");
  assert.equal(botRequests[0].body.mayStart, false);
  botReply = () => ({ body: { state: "writing", started: false } });
  assert.equal((await draw()).status, 200);
  mock.timers.setTime(new Date("2027-01-16T00:00:00+09:00").getTime());
  botRequests.length = 0;
  assert.equal((await draw()).status, 403);
  assert.equal(botRequests.length, 0);
});

test("新しく書き始めた回数だけを IP ごとに数え、超えても書き始めた紙は受け取れる", async () => {
  // 20回を API 2本で割って10回。ポーリング（started: false）は数えない。
  const known = new Set<string>();
  botReply = (body) => {
    if (known.has(body.key)) return { body: { state: "writing", started: false } };
    if (!body.mayStart) return { body: { state: "limited", started: false } };
    known.add(body.key);
    return { body: { state: "writing", started: true } };
  };
  const token = (i: number) => ({ deviceToken: `${i}`.padStart(32, "0") });
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await draw(token(i))).status, 200);
    if (i < 5) assert.equal((await draw(token(i))).status, 200);
  }
  const limited = await draw(token(10));
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "RateLimitExceeded");
  assert.ok(limited.body.retryAfterSeconds > 0 && limited.body.retryAfterSeconds <= 600);
  const poll = await draw(token(0));
  assert.equal(poll.status, 200);
  assert.equal(poll.headers.get("retry-after"), null);
  assert.equal((await draw(token(10), "198.51.100.7")).status, 200);
});
