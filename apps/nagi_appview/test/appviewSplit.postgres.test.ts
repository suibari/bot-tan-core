import assert from "node:assert/strict";
import { after, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_SPLIT_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_split_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_split_test";
}
// API プロセスとして読み込む（#274）。役割は config の読み込み時に決まる。
process.env.NAGI_APPVIEW_ROLE = "api";
process.env.NAGI_APPVIEW_INSTANCE = "api-1";
process.env.NAGI_APPVIEW_API_INSTANCES = "2";

const { client, createSideClient, db, nagiIndexerRequests } = await import(
  "@bsky-affirmative-bot/database"
);
const { eq, and } = await import("drizzle-orm");
const { withAdvisoryLock, closeDidLocks } = await import("../src/ingest/didLock.js");
const {
  completeIndexerRequest,
  enqueueIndexerRequest,
  listIndexerRequests,
  listenIndexer,
  MODERATION_WAKE_CHANNEL,
  takeIndexerRequests,
} = await import("../src/indexerRequests.js");
const { prioritizeReconcile } = await import("../src/ingest/reconcileWorker.js");
const { wakeModerationWorker } = await import("../src/ingest/moderationWorker.js");
const { requestArticleClientRebuild } = await import(
  "../src/services/articleRebuild.js"
);
const { config, perApiInstance } = await import("../src/config.js");

after(async () => {
  await closeDidLocks();
  await client.end();
});

const run = `${Date.now()}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const requestRow = async (kind: string, subject: string) =>
  (
    await db
      .select()
      .from(nagiIndexerRequests)
      .where(and(eq(nagiIndexerRequests.kind, kind), eq(nagiIndexerRequests.subject, subject)))
  )[0];

test("API プロセスとして読み込まれ、枠は本数で割られる", { skip: !testUrl }, () => {
  assert.equal(config.role, "api");
  assert.equal(perApiInstance(60), 30);
  assert.equal(perApiInstance(1), 1);
});

test("advisory lock は別の接続プール（別プロセス相当）どうしでも直列化する", { skip: !testUrl }, async () => {
  // プロセスを2つ並べた状況を、接続プールを2つ作って再現する。
  const processA = createSideClient({ max: 2 });
  const processB = createSideClient({ max: 2 });
  try {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const key = `did:plc:lock${run}`;
    const first = withAdvisoryLock(
      key,
      async () => {
        order.push("a:start");
        await gate;
        order.push("a:end");
        return "a";
      },
      processA,
    );
    await sleep(50);
    const second = withAdvisoryLock(
      key,
      async () => {
        order.push("b");
        return "b";
      },
      processB,
    );
    // 別の鍵は待たされない。
    const other = await withAdvisoryLock(`${key}:other`, async () => "other", processB);
    assert.equal(other, "other");
    await sleep(100);
    assert.deepEqual(order, ["a:start"]);
    release();
    assert.deepEqual(await Promise.all([first, second]), ["a", "b"]);
    assert.deepEqual(order, ["a:start", "a:end", "b"]);
  } finally {
    await processA.end();
    await processB.end();
  }
});

test("advisory lock は task が投げても外れる", { skip: !testUrl }, async () => {
  const sql = createSideClient({ max: 2 });
  try {
    const key = `did:plc:lockthrow${run}`;
    await assert.rejects(
      withAdvisoryLock(key, async () => {
        throw new Error("boom");
      }, sql),
      /boom/,
    );
    assert.equal(await withAdvisoryLock(key, async () => "again", sql), "again");
  } finally {
    await sql.end();
  }
});

test("照合の依頼は DB に積まれ、照合を始めた後の依頼は消さない", { skip: !testUrl }, async () => {
  const did = `did:plc:reconcile${run}`;
  prioritizeReconcile(did);
  // 積むのは待たない（fire-and-forget）ので、行が現れるまで待つ。
  for (let i = 0; i < 50 && !(await requestRow("reconcile", did)); i++) await sleep(20);
  assert.ok(await requestRow("reconcile", did));
  assert.ok((await listIndexerRequests("reconcile")).some((row) => row.subject === did));

  const startedAt = new Date(Date.now() - 60_000);
  await completeIndexerRequest("reconcile", did, startedAt);
  assert.ok(await requestRow("reconcile", did), "照合の開始より後の依頼は残る");

  await completeIndexerRequest("reconcile", did, new Date(Date.now() + 1_000));
  assert.equal(await requestRow("reconcile", did), undefined);
});

test("同じ依頼は1行にまとまり、payload は新しいほうになる", { skip: !testUrl }, async () => {
  await takeIndexerRequests("client_rebuild");
  assert.equal(await requestArticleClientRebuild(`blog article=one ${run}`), "queued");
  assert.equal(await requestArticleClientRebuild(`blog article=two ${run}`), "queued");
  const taken = await takeIndexerRequests("client_rebuild");
  assert.deepEqual(taken, [{ subject: "article", payload: `blog article=two ${run}` }]);
  assert.deepEqual(await takeIndexerRequests("client_rebuild"), []);
});

test("モデレーションの起床は NOTIFY で indexer に届く", { skip: !testUrl }, async () => {
  let woke = 0;
  const unlisten = await listenIndexer(MODERATION_WAKE_CHANNEL, () => {
    woke++;
  });
  try {
    wakeModerationWorker();
    for (let i = 0; i < 50 && woke === 0; i++) await sleep(20);
    assert.equal(woke, 1);
  } finally {
    await unlisten();
  }
});

test("enqueueIndexerRequest は requested_at を新しくする", { skip: !testUrl }, async () => {
  const subject = `did:plc:refresh${run}`;
  await enqueueIndexerRequest("reconcile", subject);
  const first = (await requestRow("reconcile", subject))!.requestedAt;
  await sleep(20);
  await enqueueIndexerRequest("reconcile", subject);
  const second = (await requestRow("reconcile", subject))!.requestedAt;
  assert.ok(second.getTime() > first.getTime());
  await takeIndexerRequests("reconcile");
});
