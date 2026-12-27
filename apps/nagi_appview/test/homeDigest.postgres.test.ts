import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// 使い捨ての DB 専用（drizzle:push 済みの雛形から作る DB）。アプリの DB に対してフィクスチャを流さない。
// おるすばんbotたん（#423）を、Drizzle と postgres.js の実ドライバを通して確かめる
// （日時を raw SQL へ直に埋めると、ここで ERR_INVALID_ARG_TYPE になる。AGENTS.md）。
const testUrl = process.env.NAGI_HOME_DIGEST_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_home_digest_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_home_digest_test";
}
process.env.NAGI_BOT_DID = "did:plc:testbot";
// ホームTLを開いたことの記録を XRPC から確かめるため、開発用の x-viewer-did を信用させる（このテストの中だけ）。
process.env.NODE_ENV = "development";
process.env.APPVIEW_DEV_TRUST_VIEWER = "true";
delete process.env.OLLAMA_BASE_URL;
const database = await import("@bsky-affirmative-bot/database");
const { client, setActivityAnalysisEnabled } = database;
const store = await import("../src/services/homeDigest/store.js");
const { writeBotFeatureSwitch } = await import("../src/services/featureSwitches.js");
const { ApiError } = await import("../src/middleware/errors.js");
const { createPublicApp } = await import("../src/app.js");
const { setTimeout: sleep } = await import("node:timers/promises");
type AddressInfo = import("node:net").AddressInfo;

const skip = testUrl ? false : "NAGI_HOME_DIGEST_TEST_DATABASE_URL が未設定";
const ME = "did:plc:me";
const FRIENDS = ["did:plc:a", "did:plc:b", "did:plc:c", "did:plc:d", "did:plc:e", "did:plc:f", "did:plc:g"];
const OUTSIDER = "did:plc:outsider";
const TABLES = `nagi.actors, nagi.profiles, nagi.posts, nagi.notification_preferences, nagi.registrations, nagi.private_list_members, nagi.home_digests,
  nagi.home_digest_states, nagi.activity_analysis_pauses, nagi.reactions, affirmative_bot.feature_opt_outs`;

// 投稿の言語などが無い人のタイムゾーンは UTC に倒れる（guessDiaryTimezone）。UTC 12:00 は Push を送ってよい時刻。
const NOW = new Date("2026-12-24T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

let seq = 0;
async function insertPost(
  did: string,
  at: Date,
  extra: { text?: string; replyParentUri?: string; kossori?: boolean; uri?: string } = {},
): Promise<string> {
  seq += 1;
  const uri = extra.uri ?? `at://${did}/com.suibari.nagi.post/p${seq}`;
  await client`
    insert into nagi.posts (uri, cid, rkey, did, text, reply_root_uri, reply_parent_uri, kossori, record_created_at, indexed_at)
    values (${uri}, ${`cid${seq}`}, ${`p${seq}`}, ${did}, ${extra.text ?? "ふつうの投稿"},
      ${extra.replyParentUri ?? null}, ${extra.replyParentUri ?? null}, ${extra.kossori ?? false},
      ${at.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz)`;
  return uri;
}

async function insertReaction(did: string, when: Date): Promise<void> {
  seq += 1;
  await client`
    insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.reaction/r${seq}`}, ${`rcid${seq}`}, ${did},
      ${`at://${FRIENDS[0]}/com.suibari.nagi.post/x${seq}`}, '👍', '👍', ${when.toISOString()}::timestamptz, ${when.toISOString()}::timestamptz)`;
}

/** Push を受け取ると選んだ人にする（既定は送らない）。 */
const choosePush = (push: boolean) =>
  client`insert into nagi.notification_preferences (did, preferences)
    values (${ME}, ${JSON.stringify({ homeDigest: { list: push, push } })}::jsonb)
    on conflict (did) do update set preferences = excluded.preferences`;

beforeEach(async () => {
  if (skip) return;
  await client.unsafe(`truncate ${TABLES}`);
  await client`insert into nagi.registrations (did, terms_version) values (${ME}, 'test')`;
  await client`insert into nagi.actors (did, handle, pds_url) values (${ME}, 'me.test', 'https://pds.test')`;
  for (const did of FRIENDS)
    await client`insert into nagi.private_list_members (owner_did, member_did) values (${ME}, ${did})`;
  // 最後にホームを開いたのは NOW の約17時間前（ここより後の投稿が材料）。
  await store.recordHomeView(ME, minutesAgo(1000));
  // Push の既定は「送らない」。Push の動きを見るテストのために、受け取ると選んだ人にしておく。
  await choosePush(true);
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);
const pushState = async () =>
  (await client`select last_pushed_at, last_push_date from nagi.home_digest_states where viewer_did = ${ME}`)[0];

after(async () => {
  await client.end({ timeout: 1 });
});

test("最大5個・別枠は最大2個で作り、ホームの外とこっそりは載せない", { skip }, async () => {
  // 3行日記が3件（別枠の候補が上限より多い）。
  for (const [index, did] of FRIENDS.slice(0, 3).entries())
    await insertPost(did, minutesAgo(300), { uri: `at://${did}/com.suibari.trilinesat.diary/d${index}` });
  for (const did of FRIENDS.slice(3)) await insertPost(did, minutesAgo(200));
  await insertPost(FRIENDS[0], minutesAgo(100), { kossori: true, text: "こっそり" });
  await insertPost(OUTSIDER, minutesAgo(100));

  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
  const view = await store.getHomeDigestView(ME);
  const items = view.digest!.items;
  assert.equal(items.length, 5);
  assert.equal(items.filter((item) => item.section !== "main").length, 2);
  assert.deepEqual(items.slice(0, 2).map((item) => item.section), ["diary", "diary"]);
  const authors = items.map((item) => item.post!.author.did);
  assert.ok(!authors.includes(OUTSIDER));
  assert.ok(items.every((item) => item.post!.text !== "こっそり"));
  // 初回は1日1回の Push の記録が入る（VAPID が無いので実際には送らない）。
  const [state] = await client`select last_push_date from nagi.home_digest_states where viewer_did = ${ME}`;
  assert.equal(state.last_push_date, "2026-12-24");
});

test("Push は 1:00〜6:59 に送らず7時以降に回し、1日1回まで", { skip }, async () => {
  await insertPost(FRIENDS[0], new Date("2026-12-24T01:00:00Z"));
  const night = new Date("2026-12-24T04:30:00Z");
  assert.equal(await store.runHomeDigestForViewer(ME, night), "created");
  assert.equal((await store.getOpenHomeDigest(ME))!.pushedAt, null);
  const morning = new Date("2026-12-24T07:05:00Z");
  await store.runHomeDigestForViewer(ME, morning);
  assert.equal((await store.getOpenHomeDigest(ME))!.pushedAt?.toISOString(), morning.toISOString());
  // 同じ日に「わかった」→ 次の要約ができても、Push は送らない（送ったことにだけする）。
  const digest = (await store.getHomeDigestView(ME)).digest!;
  await store.ackHomeDigest(ME, { digestId: digest.digestId, coveredUntil: digest.coveredUntil }, at(morning, 60_000));
  for (let i = 0; i < 10; i++) await insertPost(FRIENDS[1], new Date("2026-12-24T08:00:00Z"));
  const noon = new Date("2026-12-24T12:00:00Z");
  assert.equal(await store.runHomeDigestForViewer(ME, noon), "created");
  const [state] = await client`select last_push_date from nagi.home_digest_states where viewer_did = ${ME}`;
  assert.equal(state.last_push_date, "2026-12-24");
  assert.ok((await store.getOpenHomeDigest(ME))!.pushedAt);
});

test("条件を満たすまでは作らない（3時間未満で未読10件未満）", { skip }, async () => {
  await store.recordHomeView(ME, minutesAgo(60));
  await insertPost(FRIENDS[0], minutesAgo(30));
  // 最後に見たより前の投稿は数えない。
  await insertPost(FRIENDS[1], minutesAgo(120));
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "waiting");
  assert.equal(await store.runHomeDigestForViewer(ME, new Date(NOW.getTime() + 2 * 3_600_000)), "created");
  const view = await store.getHomeDigestView(ME);
  assert.deepEqual(view.digest!.items.map((item) => item.post!.author.did), [FRIENDS[0]]);
});

test("「わかった」は表示した版のときだけ受け付け、作り直されていたら 409", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  const shown = (await store.getHomeDigestView(ME)).digest!;
  // 30分後に新しい投稿が入って作り直される。
  await insertPost(FRIENDS[1], new Date(NOW.getTime() + 10 * 60_000));
  const later = new Date(NOW.getTime() + 31 * 60_000);
  assert.equal(await store.runHomeDigestForViewer(ME, later), "updated");
  await assert.rejects(
    store.ackHomeDigest(ME, { digestId: shown.digestId, coveredUntil: shown.coveredUntil }, later),
    (error: unknown) => error instanceof ApiError && error.status === 409,
  );
  const current = (await store.getHomeDigestView(ME)).digest!;
  assert.equal(current.digestId, shown.digestId);
  await store.ackHomeDigest(ME, { digestId: current.digestId, coveredUntil: current.coveredUntil }, later);
  assert.deepEqual(await store.getHomeDigestView(ME), {});
  const [state] = await client`select seen_until from nagi.home_digest_states where viewer_did = ${ME}`;
  assert.equal(new Date(state.seen_until).toISOString(), current.coveredUntil);
  // 「わかった」の後、範囲の端の投稿が次の要約に入り直さない。
  assert.equal(await store.runHomeDigestForViewer(ME, new Date(later.getTime() + 4 * 3_600_000)), "waiting");
});

test("要約の後に消された投稿は表示で落ち、全部消えたら要約ごと出さない", { skip }, async () => {
  const uri = await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  assert.equal((await store.getHomeDigestView(ME)).digest!.items.length, 1);
  await client`update nagi.posts set deleted_at = now() where uri = ${uri}`;
  assert.deepEqual(await store.getHomeDigestView(ME), {});
});

test("重い開示を含むグループは本文を返さない", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300), { text: "もう死にたい" });
  await store.runHomeDigestForViewer(ME, NOW);
  const [item] = (await store.getHomeDigestView(ME)).digest!.items;
  assert.equal(item.heavy, true);
  assert.equal(item.post, undefined);
  assert.equal(item.author!.did, FRIENDS[0]);
});

test("作者が解析を止めていた期間の投稿は材料にしない", { skip }, async () => {
  await setActivityAnalysisEnabled(FRIENDS[0], false, minutesAgo(400));
  await insertPost(FRIENDS[0], minutesAgo(300));
  await insertPost(FRIENDS[1], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  const items = (await store.getHomeDigestView(ME)).digest!.items;
  assert.deepEqual(items.map((item) => item.post!.author.did), [FRIENDS[1]]);
});

test("止めたら要約を消して作らない。対象の一覧からも外れる", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  assert.ok(await store.getOpenHomeDigest(ME));
  assert.ok((await store.listHomeDigestViewers(NOW)).includes(ME));
  assert.equal(await writeBotFeatureSwitch(ME, "homeDigest", false, NOW), true);
  assert.equal(await store.getOpenHomeDigest(ME), undefined);
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "disabled");
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));
});

test("通知で見られる返信とメンションは載せず、未読にも数えない。本文の @handle だけの投稿は載せる", { skip }, async () => {
  const mine = await insertPost(ME, minutesAgo(600));
  const reply = await insertPost(FRIENDS[0], minutesAgo(300), { replyParentUri: mine });
  const mention = await insertPost(FRIENDS[1], minutesAgo(300), { text: "@me.test みて" });
  const facets = JSON.stringify([
    { index: { byteStart: 0, byteEnd: 8 }, features: [{ $type: "app.bsky.richtext.facet#mention", did: ME }] },
  ]);
  await client`update nagi.posts set facets = ${facets}::jsonb where uri = ${mention}`;
  // 返信とメンションだけなら、作らない（未読0件）。
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "waiting");
  assert.equal(await store.getOpenHomeDigest(ME), undefined);

  const plain = await insertPost(FRIENDS[2], minutesAgo(200), { text: "@me.test 本文に書いただけ" });
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
  const uris = (await store.getHomeDigestView(ME)).digest!.items.map((item) => item.uri);
  assert.deepEqual(uris, [plain]);
  assert.ok(!uris.includes(reply) && !uris.includes(mention));
});

test("ホームで見る人がいなければ作らない。作った後に全員外したら出さない", { skip }, async () => {
  // 全員外した後でも、自分と botたんの投稿はホームに出る。どちらも要約の材料にはしない。
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  assert.ok((await store.getHomeDigestView(ME)).digest);

  await client`delete from nagi.private_list_members where owner_did = ${ME}`;
  assert.deepEqual(await store.getHomeDigestView(ME), {});
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));

  await client`delete from nagi.home_digests where viewer_did = ${ME}`;
  await insertPost(ME, minutesAgo(200));
  await insertPost("did:plc:testbot", minutesAgo(200));
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "waiting");
  assert.equal(await store.getOpenHomeDigest(ME), undefined);
});

test("全データ削除で要約と位置を消す", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  await store.deleteHomeDigestData(ME);
  const rows = await client`
    select (select count(*) from nagi.home_digests)::int as digests, (select count(*) from nagi.home_digest_states)::int as states`;
  assert.deepEqual({ ...rows[0] }, { digests: 0, states: 0 });
});

test("機能を入れてからホームを一度も開いていない人には作らない", { skip }, async () => {
  await client`delete from nagi.home_digest_states`;
  await insertPost(FRIENDS[0], minutesAgo(300));
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "unseen");
  // 機能を止めている人は、ホームを開いても記録しない。
  await writeBotFeatureSwitch(ME, "homeDigest", false, NOW);
  await store.recordHomeView(ME, NOW);
  assert.equal(await pushState(), undefined);
});

test("最後に見てからの投稿は全部たまる（3日より前も入り、3時間ごとに区切らない）", { skip }, async () => {
  const lastSeen = at(NOW, -5 * DAY);
  await client`delete from nagi.home_digest_states`;
  await store.recordHomeView(ME, lastSeen);
  const old = await insertPost(FRIENDS[0], at(NOW, -4.5 * DAY));
  await insertPost(FRIENDS[1], at(NOW, -2 * DAY));
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
  const first = (await store.getHomeDigestView(ME)).digest!;
  assert.equal(first.coveredFrom, lastSeen.toISOString());
  assert.ok(first.items.some((item) => item.uri === old));
  // 開かないまま次の投稿が来たら、同じ始まりのまま作り直す（前の分も残る）。
  const fresh = await insertPost(FRIENDS[2], at(NOW, 10 * 60_000));
  assert.equal(await store.runHomeDigestForViewer(ME, at(NOW, 31 * 60_000)), "updated");
  const second = (await store.getHomeDigestView(ME)).digest!;
  assert.equal(second.coveredFrom, lastSeen.toISOString());
  assert.deepEqual(new Set(second.items.map((item) => item.uri)).has(old), true);
  assert.deepEqual(new Set(second.items.map((item) => item.uri)).has(fresh), true);
});

test("要約の後にホームを開いたら届いた扱い。見ている間は変えず、離れたら消して、開いた時点から数え直す", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  const opened = at(NOW, 5 * 60_000);
  await store.recordHomeView(ME, opened);
  const after = await insertPost(FRIENDS[1], at(NOW, 6 * 60_000));
  assert.equal(await store.runHomeDigestForViewer(ME, at(opened, 30 * 60_000 - 1)), "delivered");
  assert.ok(await store.getOpenHomeDigest(ME));
  // 最後に開いてから30分たったら消す。開いた後の投稿は1件だけで3時間もたっていないので、次はまだ作らない。
  assert.equal(await store.runHomeDigestForViewer(ME, at(opened, 30 * 60_000)), "waiting");
  assert.equal(await store.getOpenHomeDigest(ME), undefined);
  assert.equal(await store.runHomeDigestForViewer(ME, at(opened, 3 * HOUR)), "created");
  const items = (await store.getHomeDigestView(ME)).digest!.items;
  assert.deepEqual(items.map((item) => item.uri), [after]);
});

test("Push を無視されたら（ホームを開かなければ）続けて送らない。開いたらまた送る", { skip }, async () => {
  await insertPost(FRIENDS[0], minutesAgo(300));
  await store.runHomeDigestForViewer(ME, NOW);
  const first = await pushState();
  assert.equal(new Date(first.last_pushed_at).toISOString(), NOW.toISOString());
  // 翌日。開いていないので、要約はたまり続けるが Push は来ない。
  await insertPost(FRIENDS[1], at(NOW, DAY - HOUR));
  assert.equal(await store.runHomeDigestForViewer(ME, at(NOW, DAY)), "updated");
  assert.equal(new Date((await pushState()).last_pushed_at).toISOString(), NOW.toISOString());
  // 要約が作り直しで別の行になっても（止めて再開した）、開いていなければ送らない。
  await writeBotFeatureSwitch(ME, "homeDigest", false, at(NOW, DAY));
  await writeBotFeatureSwitch(ME, "homeDigest", true, at(NOW, DAY));
  assert.equal(await store.runHomeDigestForViewer(ME, at(NOW, DAY + 60_000)), "created");
  assert.ok((await store.getOpenHomeDigest(ME))!.pushedAt);
  assert.equal((await pushState()).last_push_date, "2026-12-24");
  // ホームを開いた → 離れる → 次の要約は送る。
  const opened = at(NOW, 2 * DAY);
  await store.recordHomeView(ME, opened);
  await store.runHomeDigestForViewer(ME, at(opened, 31 * 60_000));
  await insertPost(FRIENDS[2], at(opened, HOUR));
  const later = at(opened, 4 * HOUR);
  assert.equal(await store.runHomeDigestForViewer(ME, later), "created");
  const third = await pushState();
  assert.equal(new Date(third.last_pushed_at).toISOString(), later.toISOString());
  assert.equal(third.last_push_date, "2026-12-26");
});

test("XRPC: ホームTLの先頭を読んだら見た位置を進め、続きのページでは進めない", { skip }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const seenAt = async () =>
    new Date((await client`select seen_at from nagi.home_digest_states where viewer_did = ${ME}`)[0].seen_at).getTime();
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.getHomeTimeline`;
    const headers = { "x-viewer-did": ME };
    const before = await seenAt();
    const cursor = Buffer.from(JSON.stringify([minutesAgo(10).toISOString(), "at://x/y/z"])).toString("base64url");
    assert.equal((await fetch(`${base}?cursor=${cursor}`, { headers })).status, 200);
    await sleep(200);
    assert.equal(await seenAt(), before);
    assert.equal((await fetch(`${base}?limit=5`, { headers })).status, 200);
    for (let i = 0; i < 20 && (await seenAt()) === before; i++) await sleep(50);
    assert.ok((await seenAt()) > before);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Ollama のふり。1文の生成・固有名詞の抜き出し・根拠の照合に、決まった答えを返す。 */
async function withFakeOllama<T>(run: (calls: string[]) => Promise<T>): Promise<T> {
  const { createServer } = await import("node:http");
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const system: string = body.messages[0].content;
      calls.push(system.slice(0, 20));
      assert.equal(body.options.num_ctx, undefined);
      let answer: unknown;
      if (system.includes("固有名詞（作品名")) answer = { names: ["鎌倉駅", "長谷寺"] };
      else if (system.includes("確かめます"))
        answer = { claims: [{ claim: "長谷寺", evidence: "長谷寺まで歩いてきた" }], ok: true, problem: "" };
      else {
        const prefix = /必ず「([^」]+)」で書き始め/.exec(system)![1];
        answer = { sentence: `${prefix}は鎌倉駅を出て長谷寺まで歩いて、帰りは江ノ電に乗ったって言ってたよ！` };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: { content: JSON.stringify(answer) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.OLLAMA_MODEL = "test-model";
  try {
    return await run(calls);
  } finally {
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_MODEL;
    await new Promise((resolve) => server.close(resolve));
  }
}

async function nameFriend(did: string, displayName: string) {
  await client`insert into nagi.actors (did, handle, pds_url) values (${did}, ${`${did.slice(8)}.test`}, 'https://pds.test')
    on conflict do nothing`;
  await client`insert into nagi.profiles (did, display_name, created_at) values (${did}, ${displayName}, ${NOW.toISOString()}::timestamptz)`;
}

test("botたんの1文：長い投稿は生成、短い投稿は引用し、時刻は返す時点から数える", { skip }, async () => {
  await nameFriend(FRIENDS[0], "🎼あおい");
  await nameFriend(FRIENDS[1], "みどり＠Nagi垢");
  await nameFriend(FRIENDS[2], "とまる");
  await insertPost(FRIENDS[0], minutesAgo(300), { text: "今日は鎌倉駅を出て長谷寺まで歩いてきた。帰りは江ノ電で、海がきれいだった" });
  await insertPost(FRIENDS[1], minutesAgo(30), { text: "課題おわった" });
  // 解析を止めている人の投稿には1文を付けない（今の形だけ）。
  await insertPost(FRIENDS[2], minutesAgo(200), { text: "課題おわった" });
  await setActivityAnalysisEnabled(FRIENDS[2], false, minutesAgo(2000));
  await withFakeOllama(async (calls) => {
    assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
    // 長い投稿だけがモデルを呼ぶ（抜き出し・生成・照合）。
    assert.equal(calls.length, 3);
  });
  const items = (await store.getHomeDigestView(ME, NOW)).digest!.items;
  const byAuthor = new Map(items.map((item) => [item.post!.author.did, item.summary]));
  // NOW は UTC 12:00 ＝ 日本時間 21:00。5時間前は日本時間 16:00。
  assert.equal(byAuthor.get(FRIENDS[0]), "今日の午後、あおいさんは鎌倉駅を出て長谷寺まで歩いて、帰りは江ノ電に乗ったって言ってたよ！");
  assert.equal(byAuthor.get(FRIENDS[1]), "さっき、みどりさんが「課題おわった」ってつぶやいてたよ！");
  assert.equal(byAuthor.get(FRIENDS[2]), undefined);
  // 翌日に見れば「昨日の」になる。
  const tomorrow = (await store.getHomeDigestView(ME, at(NOW, DAY))).digest!.items;
  assert.match(tomorrow.find((item) => item.post!.author.did === FRIENDS[1])!.summary!, /^昨日の夜、みどりさん/);
});

test("botたんの1文：作り直しでは同じ投稿の組の1文を使い回し、消えた投稿の1文は返さない", { skip }, async () => {
  await nameFriend(FRIENDS[0], "あおい");
  const uri = await insertPost(FRIENDS[0], minutesAgo(300), { text: "今日は鎌倉駅を出て長谷寺まで歩いてきた。帰りは江ノ電で、海がきれいだった" });
  await withFakeOllama(async (calls) => {
    assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
    const first = calls.length;
    await insertPost(FRIENDS[1], at(NOW, 10 * 60_000), { text: "ねむい" });
    assert.equal(await store.runHomeDigestForViewer(ME, at(NOW, 31 * 60_000)), "updated");
    assert.equal(calls.length, first, "書いた1文はモデルを呼ばずに使い回す");
  });
  const stored = (await store.getOpenHomeDigest(ME))!.items as any[];
  assert.ok(stored.find((item) => item.representativeUri === uri).summary.body.startsWith("は鎌倉駅を出て"));
  await client`update nagi.posts set deleted_at = now() where uri = ${uri}`;
  const items = (await store.getHomeDigestView(ME, NOW)).digest!.items;
  assert.ok(items.every((item) => item.uri !== uri));
});

test("botたんの1文：Ollama が無ければ付けない", { skip }, async () => {
  await nameFriend(FRIENDS[0], "あおい");
  await insertPost(FRIENDS[0], minutesAgo(300), { text: "課題おわった" });
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
  assert.equal((await store.getHomeDigestView(ME, NOW)).digest!.items[0].summary, undefined);
});

test("Push は選ぶまで送らない（要約は作る）", { skip }, async () => {
  await client`delete from nagi.notification_preferences`;
  await insertPost(FRIENDS[0], minutesAgo(300));
  assert.equal(await store.runHomeDigestForViewer(ME, NOW), "created");
  // 送るかどうかは決めた（pushedAt）が、送っていない（1日1回の記録も進めない）。
  assert.ok((await store.getOpenHomeDigest(ME))!.pushedAt);
  const state = await pushState();
  assert.equal(state.last_pushed_at, null);
  assert.equal(state.last_push_date, null);
});

test("対象は直近1ヶ月に投稿・リアクションをしたか、ホームを開いた人だけ", { skip }, async () => {
  // beforeEach では約17時間前にホームを開いている。
  assert.ok((await store.listHomeDigestViewers(NOW)).includes(ME));

  // ホームを開いたのが1ヶ月より前で、投稿もリアクションもなければ外れる。
  await client`update nagi.home_digest_states set seen_at = ${at(NOW, -40 * DAY).toISOString()}::timestamptz where viewer_did = ${ME}`;
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));

  // 1ヶ月より前の投稿では戻らない。
  await insertPost(ME, at(NOW, -40 * DAY));
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));

  // 1ヶ月以内の投稿で戻る。
  await insertPost(ME, at(NOW, -2 * DAY));
  assert.ok((await store.listHomeDigestViewers(NOW)).includes(ME));
  await client`delete from nagi.posts where did = ${ME}`;
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));

  // ホームを開き直しても戻る（読むだけの人）。
  await store.recordHomeView(ME, at(NOW, -DAY));
  assert.ok((await store.listHomeDigestViewers(NOW)).includes(ME));

  // ホームの記録が無くても、1ヶ月以内にリアクションしていれば対象（デプロイ直後の人）。
  await client`delete from nagi.home_digest_states where viewer_did = ${ME}`;
  assert.ok(!(await store.listHomeDigestViewers(NOW)).includes(ME));
  await insertReaction(ME, at(NOW, -3 * DAY));
  assert.ok((await store.listHomeDigestViewers(NOW)).includes(ME));
});
