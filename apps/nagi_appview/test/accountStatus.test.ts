import assert from "node:assert/strict";
import test from "node:test";

// db.ts が接続文字列を要求するので、import より先にダミーを入れておく（ここでは接続しない）。
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { db, nagiPosts } = await import("@bsky-affirmative-bot/database");
const { and } = await import("drizzle-orm");
const {
  applyAccountState,
  checkAccountStatus,
  classifyRepoStatus,
  createAccountEventFilter,
  fetchRepoStatus,
  isAccountEvent,
  syncAccountStatus,
} = await import("../src/ingest/accountStatus.js");
const { latestThreadActivity, timelineVisibilityFilters } = await import(
  "../src/queries/timeline.js"
);
const { indexableBlogConditions } = await import("../src/queries/indexableBlogs.js");
const { EMPTY_MUTES } = await import("../src/queries/mutes.js");
const { inactiveAccountStatus } = await import("../src/queries/postVisibility.js");

const BOT = process.env.NAGI_BOT_DID!;
const PDS = new URL("https://pds.example.com");
const ALICE = "did:plc:alice";

test("getRepoStatus の応答を状態へ読み替える", () => {
  assert.deepEqual(classifyRepoStatus(PDS, 200, { did: ALICE, active: true }), {
    kind: "active",
    pds: PDS,
  });
  for (const status of ["deactivated", "takendown", "suspended"] as const)
    assert.deepEqual(classifyRepoStatus(PDS, 200, { active: false, status }), {
      kind: "inactive",
      status,
      pds: PDS,
    });
  assert.equal(classifyRepoStatus(PDS, 200, { active: false, status: "deleted" }).kind, "deleted");
  assert.equal(classifyRepoStatus(PDS, 400, { error: "RepoNotFound" }).kind, "deleted");
  assert.deepEqual(classifyRepoStatus(PDS, 400, { error: "RepoTakendown" }), {
    kind: "inactive",
    status: "takendown",
    pds: PDS,
  });
});

test("削除と言い切れない応答は unknown に倒す（データを消さない）", () => {
  // 一時的な不調・未知の状態・エラー名の無い 404 は、どれも削除の根拠にしない。
  assert.equal(classifyRepoStatus(PDS, 500, { error: "InternalServerError" }).kind, "unknown");
  assert.equal(classifyRepoStatus(PDS, 404, {}).kind, "unknown");
  assert.equal(classifyRepoStatus(PDS, 200, { active: false, status: "desynchronized" }).kind, "unknown");
  assert.equal(classifyRepoStatus(PDS, 200, { active: false, status: "throttled" }).kind, "unknown");
  assert.equal(classifyRepoStatus(PDS, 200, { active: false }).kind, "unknown");
  assert.equal(classifyRepoStatus(PDS, 200, undefined).kind, "unknown");
});

test("fetchRepoStatus は今の PDS の getRepoStatus を引き、通信の失敗は unknown にする", async () => {
  const requested: string[] = [];
  const reply = (status: number, body: unknown) =>
    (async (url: string | URL) => {
      requested.push(String(url));
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as any;

  assert.equal((await fetchRepoStatus(PDS, ALICE, reply(400, { error: "RepoNotFound" }))).kind, "deleted");
  assert.equal(
    requested[0],
    "https://pds.example.com/xrpc/com.atproto.sync.getRepoStatus?did=did%3Aplc%3Aalice",
  );
  assert.equal((await fetchRepoStatus(PDS, ALICE, reply(404, "<html>not found</html>"))).kind, "unknown");
  const failing = (async () => {
    throw new Error("timeout");
  }) as any;
  assert.equal((await fetchRepoStatus(PDS, ALICE, failing)).kind, "unknown");
});

test("checkAccountStatus は DID が消えていれば削除、解決できなければ unknown、見つかれば PDS に聞く", async () => {
  const noFetch = async () => {
    throw new Error("PDS に問い合わせてはいけない");
  };
  assert.deepEqual(
    await checkAccountStatus(ALICE, {
      resolveHost: async () => ({ kind: "gone", reason: "plc tombstone" }),
      fetchRepoStatus: noFetch,
    }),
    { kind: "deleted", reason: "plc tombstone" },
  );
  assert.equal(
    (
      await checkAccountStatus(ALICE, {
        resolveHost: async () => ({ kind: "unknown", reason: "timeout" }),
        fetchRepoStatus: noFetch,
      })
    ).kind,
    "unknown",
  );
  const asked: string[] = [];
  const state = await checkAccountStatus(ALICE, {
    resolveHost: async () => ({ kind: "found", pds: PDS }),
    fetchRepoStatus: async (pds, did) => {
      asked.push(`${pds.host} ${did}`);
      return { kind: "inactive", status: "deactivated", pds };
    },
  });
  assert.deepEqual(asked, [`pds.example.com ${ALICE}`]);
  assert.equal(state.kind, "inactive");
});

test("botたんは状態を確かめず、反映もしない", async () => {
  let deleted = 0;
  const outcome = await applyAccountState(
    BOT,
    { kind: "deleted", reason: "getRepoStatus: RepoNotFound" },
    {
      deleteAccountData: async () => {
        deleted++;
      },
    },
  );
  assert.equal(outcome, "skipped");
  assert.equal(deleted, 0);
  assert.equal(
    await syncAccountStatus(BOT, {
      resolveHost: async () => {
        throw new Error("botたんの DID を引いてはいけない");
      },
      fetchRepoStatus: async () => {
        throw new Error("botたんの PDS に聞いてはいけない");
      },
    }),
    "skipped",
  );
});

test("確かめられた削除だけがデータ削除に進み、unknown では何もしない", async () => {
  const deleted: string[] = [];
  const deps = {
    deleteAccountData: async (did: string) => {
      deleted.push(did);
    },
  };
  assert.equal(await applyAccountState(ALICE, { kind: "unknown", reason: "timeout" }, deps), "skipped");
  assert.deepEqual(deleted, []);
  assert.equal(
    await applyAccountState(ALICE, { kind: "deleted", reason: "getRepoStatus: RepoNotFound" }, deps),
    "deleted",
  );
  assert.deepEqual(deleted, [ALICE]);
});

test("#account の絞り込みは登録者だけを通し、botたんと未登録を落とす", async () => {
  let clock = 0;
  let loads = 0;
  let registered = new Set([ALICE, BOT]);
  const relevant = createAccountEventFilter({
    load: async () => {
      loads++;
      return new Set(registered);
    },
    ttlMs: 1_000,
    now: () => clock,
  });
  assert.equal(await relevant(ALICE), true);
  assert.equal(await relevant(BOT), false);
  assert.equal(await relevant("did:plc:stranger"), false);
  assert.equal(await relevant(undefined), false);
  assert.equal(loads, 1);

  // 間隔を過ぎるまでは読み直さない。
  registered = new Set(["did:plc:newcomer"]);
  assert.equal(await relevant("did:plc:newcomer"), false);
  clock = 1_000;
  assert.equal(await relevant("did:plc:newcomer"), true);
  assert.equal(loads, 2);
});

test("#account の絞り込みは読み直しに失敗しても前の集合で続ける", async () => {
  let clock = 0;
  let fail = false;
  const relevant = createAccountEventFilter({
    load: async () => {
      if (fail) throw new Error("db down");
      return new Set([ALICE]);
    },
    ttlMs: 10,
    now: () => clock,
  });
  assert.equal(await relevant(ALICE), true);
  fail = true;
  clock = 100;
  const originalError = console.error;
  console.error = () => {};
  try {
    assert.equal(await relevant(ALICE), true);
  } finally {
    console.error = originalError;
  }
});

test("Jetstream の #account イベントを見分ける", () => {
  assert.equal(isAccountEvent({ kind: "account", did: ALICE, account: { active: false } }), true);
  assert.equal(isAccountEvent({ kind: "commit", did: ALICE }), false);
  assert.equal(isAccountEvent(undefined), false);
});

test("actors の status から表示を止める状態を返す", () => {
  assert.equal(inactiveAccountStatus(null), undefined);
  assert.equal(inactiveAccountStatus({ status: "active" }), undefined);
  assert.equal(inactiveAccountStatus({ status: "deactivated" }), "deactivated");
  assert.equal(inactiveAccountStatus({ status: "takendown" }), "takendown");
  assert.equal(inactiveAccountStatus({ status: "suspended" }), "suspended");
});

const render = (where: any) => {
  const { sql, params } = db.select({ uri: nagiPosts.uri }).from(nagiPosts).where(where).toSQL();
  return { text: sql.replace(/\s+/g, " "), params };
};

test("一覧・代表選出・ブログ一覧は停止・凍結中のアカウントの投稿を除く", () => {
  const filters = timelineVisibilityFilters(
    {},
    { mutes: EMPTY_MUTES, muteActors: false, muteTags: false, isAdult: true },
  );
  const timeline = render(and(...filters));
  assert.ok(timeline.text.includes("from nagi.actors as author_account"));
  assert.ok(timeline.text.includes("author_account.did = \"nagi\".\"posts\".\"did\""));
  assert.ok(timeline.text.includes("author_account.status <> 'active'"));

  // 停止した人の返信が最新でも、スレッドの代表は他の人の投稿に残す（スレッドごと消えない）。
  const representative = render(and(latestThreadActivity(EMPTY_MUTES, false)));
  assert.ok(representative.text.includes("author_account.did = sib.did"));

  const blogs = render(indexableBlogConditions(EMPTY_MUTES));
  assert.ok(blogs.text.includes("author_account.status <> 'active'"));

  for (const { params } of [timeline, representative, blogs])
    assert.ok(!params.some((value) => value instanceof Date));
});
