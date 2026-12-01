import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyApi, MisskeyApiError, MisskeyRateLimitError, parseRetryAfterMs } from "../src/misskey/api.js";

function api(response: Response | (() => Response), options: { dryRun?: boolean; env?: Record<string, string> } = {}) {
  const requests: { url: string; body: any }[] = [];
  const client = new MisskeyApi({
    origin: "https://misskey.example",
    token: "secret",
    dryRun: options.dryRun ?? false,
    env: options.env ?? { NODE_ENV: "production" },
    fetch: (async (url: URL, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return typeof response === "function" ? response() : response;
    }) as typeof fetch,
  });
  return { client, requests };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("トークンは本文の i で送る", async () => {
  const { client, requests } = api(json({ id: "bot0", username: "bot" }));
  await client.me();
  assert.equal(requests[0]!.url, "https://misskey.example/api/i");
  assert.equal(requests[0]!.body.i, "secret");
});

test("返信は replyId と公開範囲を付けて送る", async () => {
  const { client, requests } = api(json({ createdNote: { id: "x" } }));
  await client.createNote({ text: "えらい", replyId: "n1", visibility: "home" });
  assert.deepEqual(
    { ...requests[0]!.body, i: undefined },
    { text: "えらい", replyId: "n1", visibility: "home", i: undefined },
  );
});

test("ドライランでは書き込みを送らない", async () => {
  const { client, requests } = api(json({}), { dryRun: true });
  await client.createNote({ text: "えらい", replyId: "n1", visibility: "home" });
  await client.follow("alice");
  assert.equal(requests.length, 0);
});

test("本番以外では明示しない限り書き込まない", async () => {
  const { client, requests } = api(json({}), { env: { NODE_ENV: "development" } });
  await assert.rejects(client.createNote({ text: "x", visibility: "home" }), /ALLOW_DEV_FEDI_WRITES/);
  assert.equal(requests.length, 0);
  const allowed = api(json({ createdNote: { id: "x" } }), {
    env: { NODE_ENV: "development", ALLOW_DEV_FEDI_WRITES: "true" },
  });
  await allowed.client.createNote({ text: "x", visibility: "home" });
  assert.equal(allowed.requests.length, 1);
});

test("429 は待ち時間付きのエラーにする", async () => {
  const { client } = api(json({ error: { code: "RATE_LIMIT_EXCEEDED" } }, 429, { "retry-after": "12" }));
  await assert.rejects(client.createNote({ text: "x", visibility: "home" }), (error) => {
    assert.ok(error instanceof MisskeyRateLimitError);
    assert.equal(error.retryAfterMs, 12_000);
    return true;
  });
});

test("フォロー済み・未フォローはエラーにしない", async () => {
  const already = api(json({ error: { code: "ALREADY_FOLLOWING", message: "x" } }, 400));
  await already.client.follow("alice");
  const notFollowing = api(json({ error: { code: "NOT_FOLLOWING", message: "x" } }, 400));
  await notFollowing.client.unfollow("alice");
  const other = api(json({ error: { code: "NO_SUCH_USER", message: "x" } }, 400));
  await assert.rejects(other.client.follow("alice"), MisskeyApiError);
});

test("フォロワー一覧は100件ずつたどる", async () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ id: `f${String(i).padStart(3, "0")}`, followerId: `u${i}` })),
    [{ id: "f100", followerId: "u100" }],
  ];
  let call = 0;
  const { client, requests } = api(() => json(pages[call++]));
  const all = await client.listAllFollowers("bot0");
  assert.equal(all.length, 101);
  assert.equal(requests[1]!.body.untilId, "f099");
});

test("Retry-After の読み取り", () => {
  assert.equal(parseRetryAfterMs("3"), 3000);
  assert.equal(parseRetryAfterMs(null), 60_000);
  assert.equal(parseRetryAfterMs("garbage"), 60_000);
});

test("ファイルは multipart で上げ、代替テキストは512字に切る", async () => {
  const requests: { url: string; body: FormData }[] = [];
  const client = new MisskeyApi({
    origin: "https://misskey.example",
    token: "secret",
    dryRun: false,
    env: { NODE_ENV: "production" },
    fetch: (async (url: URL, init: RequestInit) => {
      requests.push({ url: String(url), body: init.body as FormData });
      return json({ id: "file1" });
    }) as typeof fetch,
  });
  const file = await client.uploadFile({
    data: Buffer.from("png"),
    name: "fortune.png",
    mimeType: "image/png",
    comment: "あ".repeat(600),
  });
  assert.deepEqual(file, { id: "file1" });
  assert.equal(requests[0]!.url, "https://misskey.example/api/drive/files/create");
  const form = requests[0]!.body;
  assert.equal(form.get("i"), "secret");
  assert.equal(String(form.get("comment")).length, 512);
  assert.equal((form.get("file") as File).type, "image/png");
});

test("ドライランではファイルを上げない", async () => {
  const { client, requests } = api(json({}), { dryRun: true });
  assert.equal(await client.uploadFile({ data: Buffer.from("x"), name: "a.png", mimeType: "image/png" }), undefined);
  assert.equal(requests.length, 0);
});

test("本人のノートは返信とリノートを除いて頼む", async () => {
  const { client, requests } = api(json([]));
  await client.userNotes("alice");
  assert.deepEqual(
    { ...requests[0]!.body, i: undefined },
    { userId: "alice", limit: 100, withReplies: false, withRenotes: false, i: undefined },
  );
});

test("フォロー中の一覧も100件ずつたどる", async () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ id: `g${String(i).padStart(3, "0")}`, followeeId: `u${i}` })),
    [{ id: "g100", followeeId: "u100" }],
  ];
  let call = 0;
  const { client, requests } = api(() => json(pages[call++]));
  const all = await client.listAllFollowing("bot0");
  assert.equal(all.length, 101);
  assert.equal(requests[0]!.url, "https://misskey.example/api/users/following");
  assert.equal(requests[1]!.body.untilId, "g099");
});
