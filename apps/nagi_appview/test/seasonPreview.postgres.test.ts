import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

// 季節イベントの公開前プレビュー（docs/seasonal-preview.md）。
// 使い捨ての専用 DB でだけ走らせる。seasonal.postgres.test.ts と同じ DB を使い、表は毎回作り直す。
//   NAGI_SEASONAL_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_seasonal_test
const testUrl = process.env.NAGI_SEASONAL_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_seasonal_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_seasonal_test";
}
process.env.NAGI_BOT_DID = "did:plc:bot";
const OPERATOR = "did:plc:operator";
const OTHER = "did:plc:other";
process.env.NAGI_SEASON_PREVIEW_DIDS = `${OPERATOR}, not-a-did`;

// 総評・流行語大賞の仮生成は nagi_bot_server が持つ（POST /wrapped/preview）。ここでは偽物を立てて、
// 何を聞いたかと、どう答えたら何が出るかを見る。
const { createServer } = await import("node:http");
const botRequests: unknown[] = [];
let botReply: { status: number; body: unknown } = { status: 200, body: { state: "generating" } };
const botServer = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    botRequests.push({ path: req.url, body: JSON.parse(body || "null") });
    res.writeHead(botReply.status, { "content-type": "application/json" }).end(JSON.stringify(botReply.body));
  });
});
await new Promise<void>((resolve) => botServer.listen(0, "127.0.0.1", resolve));
const botPort = (botServer.address() as import("node:net").AddressInfo).port;
process.env.NAGI_BOT_SERVER_URL = `http://127.0.0.1:${botPort}`;
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { config } = await import("../src/config.js");
const { getWrapped, putWrappedShare } = await import("../src/queries/wrapped.js");
const { drawOmikuji, tieOmikuji, getOmikujiBoardForRequest } = await import("../src/queries/omikuji.js");
const { isOperatorPreview, parsePreviewFlag, seasonPreviewYear } = await import("../src/services/seasonPreview.js");

const skip = testUrl ? false : "NAGI_SEASONAL_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const operators = [...config.seasonPreviewDids];

const beforeWrapped = new Date("2026-12-25T12:00:00+09:00");
const afterWrapped = new Date("2026-12-26T01:00:00+09:00");
const beforeHatsunagi = new Date("2026-12-31T23:00:00+09:00");
const afterHatsunagi = new Date("2027-01-01T10:00:00+09:00");

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [
    database.nagiActors,
    database.nagiProfiles,
    database.nagiMutes,
    database.nagiWrappedResults,
    database.nagiSeasonalReadStates,
    database.nagiOmikujiDraws,
    database.nagiActivityAnalysisPauses,
    database.nagiPosts,
    database.nagiPostMoods,
    database.nagiReactions,
    database.nagiDiaryDayPreferences,
  ]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
  await client`alter table nagi.wrapped_results add primary key (did, year)`;
  await client`alter table nagi.wrapped_results alter column attempts set default 0`;
  await client`alter table nagi.wrapped_results alter column next_attempt_at set default now()`;
  await client`alter table nagi.wrapped_results alter column created_at set default now()`;
  await client`alter table nagi.wrapped_results alter column updated_at set default now()`;
  await client`alter table nagi.omikuji_draws add primary key (did, year)`;
  await client`create unique index on nagi.omikuji_draws (year, slot)`;
  await client`alter table nagi.omikuji_draws alter column comment_state set default 'pending'`;
  await client`alter table nagi.omikuji_draws alter column attempts set default 0`;
  await client`alter table nagi.omikuji_draws alter column next_attempt_at set default now()`;
});
beforeEach(async () => {
  config.seasonPreviewDids = [...operators];
  botRequests.length = 0;
  botReply = { status: 200, body: { state: "generating" } };
  process.env.NAGI_BOT_SERVER_URL = `http://127.0.0.1:${botPort}`;
  if (!testUrl) return;
  await client`truncate nagi.actors, nagi.profiles, nagi.mutes, nagi.wrapped_results, nagi.seasonal_read_states,
    nagi.omikuji_draws, nagi.activity_analysis_pauses, nagi.posts, nagi.post_moods, nagi.reactions,
    nagi.diary_day_preferences`;
  for (const did of [OPERATOR, OTHER, "did:plc:bob"]) await actor(did);
});
after(async () => {
  botServer.close();
  await client.end();
});

async function actor(did: string) {
  await client`insert into nagi.actors (did, handle, pds_url, status, resolved_at)
    values (${did}, ${did.slice(8) + ".test"}, 'https://pds', 'active', now())`;
  await client`insert into nagi.profiles (did, display_name, avatar_cid, created_at, indexed_at)
    values (${did}, ${"name-" + did.slice(8)}, 'bafyavatar', now(), now())`;
}

let seq = 0;
async function post(did: string, input: { kossori?: boolean; at?: string; text?: string; parent?: string } = {}) {
  seq += 1;
  const uri = `at://${did}/com.suibari.nagi.post/${seq}`;
  await client`insert into nagi.posts
    (uri, cid, rkey, did, text, record_json, moderation_labels, self_labels,
     reply_root_uri, reply_parent_uri, quote_uri, kossori, record_created_at, indexed_at, deleted_at,
     quote_valid, appview_only, edited)
    values (${uri}, 'cid', ${String(seq)}, ${did}, ${input.text ?? "カレーをつくった"}, '{}'::jsonb, '{}', '{}',
      ${input.parent ?? null}, ${input.parent ?? null}, null, ${input.kossori ?? false},
      ${input.at ?? "2026-09-01T00:00:00Z"}, now(), null, false, false, false)`;
  return uri;
}

/** 書き込みが無いことを、関係する表の中身ごと比べて確かめる。 */
async function snapshot() {
  const [wrapped, seen, draws, pauses] = await Promise.all([
    client`select * from nagi.wrapped_results order by did, year`,
    client`select * from nagi.seasonal_read_states order by did`,
    client`select * from nagi.omikuji_draws order by did, year`,
    client`select * from nagi.activity_analysis_pauses`,
  ]);
  return JSON.stringify({ wrapped, seen, draws, pauses });
}

const notFound = (error: any) => error.status === 404;

test("preview の指定は 1 と true だけ", () => {
  assert.equal(parsePreviewFlag("1"), true);
  assert.equal(parsePreviewFlag("true"), true);
  for (const value of [undefined, "", "0", "false", "yes", ["1"]]) assert.equal(parsePreviewFlag(value), false);
});

test("共通の判定: 運営者だけ・公開時刻より前だけ・未設定なら無効", () => {
  const opensAt = new Date("2026-12-26T00:00:00+09:00");
  assert.equal(isOperatorPreview(OPERATOR, opensAt, beforeWrapped), true);
  assert.equal(isOperatorPreview(OPERATOR, opensAt, opensAt), false);
  assert.equal(isOperatorPreview(OTHER, opensAt, beforeWrapped), false);
  assert.equal(isOperatorPreview(undefined, opensAt, beforeWrapped), false);
  // DID の形でない値は捨てる。
  assert.deepEqual(config.seasonPreviewDids, [OPERATOR]);
  config.seasonPreviewDids = [];
  assert.equal(isOperatorPreview(OPERATOR, opensAt, beforeWrapped), false);
});

test("プレビューする年: ふりかえりは今年、初凪は12月だけ翌年", () => {
  const ask = (event: "wrapped" | "hatsunagi", now: Date, year?: number) =>
    seasonPreviewYear(event, { preview: true, viewerDid: OPERATOR, now, ...(year ? { year } : {}) });
  assert.equal(ask("wrapped", beforeWrapped), 2026);
  assert.equal(ask("wrapped", beforeWrapped, 2026), 2026);
  assert.equal(ask("wrapped", afterWrapped), undefined);
  assert.equal(ask("wrapped", new Date("2027-01-10T00:00:00+09:00")), undefined);
  assert.equal(ask("hatsunagi", beforeWrapped), 2027);
  assert.equal(ask("hatsunagi", beforeHatsunagi), 2027);
  assert.equal(ask("hatsunagi", beforeHatsunagi, 2028), undefined);
  assert.equal(ask("hatsunagi", afterHatsunagi), undefined);
  // 2月〜11月に翌年の盤面を開かない。
  assert.equal(ask("hatsunagi", new Date("2027-06-01T00:00:00+09:00")), undefined);
  assert.equal(ask("hatsunagi", new Date("2027-12-01T00:00:00+09:00")), 2028);
  assert.equal(seasonPreviewYear("wrapped", { preview: false, viewerDid: OPERATOR, now: beforeWrapped }), undefined);
});

test("公開前・運営者: ふりかえりの仮の集計を返し、何も書かない", { skip }, async () => {
  await post(OPERATOR, { text: "カレーをつくった", at: "2026-03-01T03:00:00Z" });
  await post(OPERATOR, { text: "カレーおいしい", at: "2026-12-24T03:00:00Z" });
  await post(OPERATOR, { text: "こっそりの話", kossori: true });
  const bob = await post("did:plc:bob");
  await post(OPERATOR, { text: "ボブに返事した", parent: bob, at: "2026-09-01T03:00:00Z" });
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values ('at://did:plc:operator/com.suibari.nagi.reaction/1', 'cid', ${OPERATOR}, ${bob}, '🎉', '🎉', '2026-09-02T00:00:00Z', now())`;
  const before = await snapshot();

  const view = await getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true });
  assert.equal(view.preview, true);
  assert.equal(view.status, "ready");
  assert.equal(view.shared, false);
  // 本番と同じ数え方（こっそりは数えない）。時間帯は本人のタイムゾーン（既定 JST）。
  assert.equal(view.hours?.reduce((a, b) => a + b, 0), 3);
  assert.equal(view.hours?.[12], 3);
  assert.deepEqual(view.emojis?.map((e) => [e.emoji, e.count]), [["🎉", 1]]);
  assert.deepEqual(view.people?.map((p) => [p.actor.did, p.count]), [["did:plc:bob", 2]]);
  // 総評・流行語大賞は bot server に仮生成を頼み、書けるまでは集計だけを先に返す。
  assert.deepEqual(view.previewGeneration, { state: "generating" });
  assert.equal(view.review, undefined);
  assert.equal(view.buzzwords, undefined);
  assert.deepEqual(botRequests, [{ path: "/wrapped/preview", body: { did: OPERATOR, year: 2026, refresh: false } }]);

  assert.equal(await snapshot(), before);
  // シェアも、結果の行が無いのでできない（プレビューから行は作られていない）。
  await assert.rejects(putWrappedShare(OPERATOR, 2026, true), notFound);
});

test("公開前・運営者: 投稿の無い年は empty", { skip }, async () => {
  const view = await getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true });
  assert.equal(view.status, "empty");
  assert.equal(view.preview, true);
  // 書く材料が無いので、仮生成も頼まない。
  assert.equal(view.previewGeneration, undefined);
  assert.equal(botRequests.length, 0);
});

const askPreview = (refresh?: boolean) =>
  getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true, ...(refresh ? { refresh } : {}) });

test("公開前・運営者: 仮生成が書けたら総評・流行語大賞・生成日時を載せる（何も書かない）", { skip }, async () => {
  await post(OPERATOR, { text: "カレーをつくった", at: "2026-03-01T03:00:00Z" });
  await actor("did:plc:bot");
  botReply = {
    status: 200,
    body: {
      state: "ready",
      generatedAt: "2026-12-25T03:01:00.000Z",
      review: "カレーの1年だったね",
      reviewLang: "ja",
      buzzwords: [
        { term: "カレー", comment: "いい言葉", postUri: `at://${OPERATOR}/com.suibari.nagi.post/curry` },
        { term: "散歩", comment: "いい言葉", postUri: "https://example.com/not-a-post" },
      ],
    },
  };
  const before = await snapshot();
  const view = await askPreview();
  assert.equal(view.status, "ready");
  assert.equal(view.preview, true);
  assert.equal(view.review, "カレーの1年だったね");
  assert.equal(view.reviewLang, "ja");
  // 代表ポストのリンクも本番と同じ検査を通る（本人の投稿の AT-URI だけ）。
  assert.deepEqual(view.buzzwords, [
    { term: "カレー", comment: "いい言葉", postUri: `at://${OPERATOR}/com.suibari.nagi.post/curry` },
    { term: "散歩", comment: "いい言葉" },
  ]);
  assert.equal(view.botActor?.did, "did:plc:bot");
  assert.deepEqual(view.previewGeneration, { state: "ready", generatedAt: "2026-12-25T03:01:00.000Z" });
  assert.ok(view.hours);
  assert.equal(await snapshot(), before);
});

test("公開前・運営者: 作り直し中は前の結果を載せたまま generating", { skip }, async () => {
  await post(OPERATOR);
  botReply = {
    status: 200,
    body: { state: "generating", generatedAt: "2026-12-25T03:01:00.000Z", review: "前の総評", reviewLang: "ja", buzzwords: [] },
  };
  const view = await askPreview(true);
  assert.equal(view.review, "前の総評");
  assert.equal(view.buzzwords, undefined);
  assert.deepEqual(view.previewGeneration, { state: "generating", generatedAt: "2026-12-25T03:01:00.000Z" });
  assert.deepEqual(botRequests, [{ path: "/wrapped/preview", body: { did: OPERATOR, year: 2026, refresh: true } }]);
});

test("公開前・運営者: 書けなかった・bot server に届かないときは集計だけ（failed）", { skip }, async () => {
  await post(OPERATOR);
  const before = await snapshot();
  for (const reply of [
    { status: 200, body: { state: "failed" } },
    { status: 500, body: { error: "boom" } },
    { status: 409, body: { error: "closed" } },
    { status: 200, body: { state: "unknown", review: 3 } },
  ]) {
    botReply = reply;
    const view = await askPreview();
    assert.equal(view.status, "ready");
    assert.equal(view.review, undefined);
    assert.deepEqual(view.previewGeneration, { state: "failed" });
  }
  process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";
  const unreachable = await askPreview();
  assert.deepEqual(unreachable.previewGeneration, { state: "failed" });
  assert.ok(unreachable.hours);
  assert.equal(await snapshot(), before);
});

test("refresh はプレビューのときだけ効く。運営者以外・公開後は仮生成を頼まない", { skip }, async () => {
  await post(OPERATOR);
  await post(OTHER);
  for (const input of [
    { did: OTHER, viewerDid: OTHER, now: beforeWrapped },
    { did: OPERATOR, viewerDid: OPERATOR, now: beforeWrapped, preview: false },
    { did: OPERATOR, viewerDid: OPERATOR, now: afterWrapped },
  ]) {
    await getWrapped({ ...input, year: 2026, preview: input.preview ?? true, refresh: true }).catch(() => undefined);
  }
  assert.equal(botRequests.length, 0);
  const after = await getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: afterWrapped, preview: true, refresh: true });
  assert.equal("previewGeneration" in after, false);
});

test("公開前・運営者: 結果の行が既にあればそれを使う（シェアは付けない）", { skip }, async () => {
  const stats = { from: "2026-01-01", to: "2026-12-25", timeZone: "Asia/Tokyo", postCount: 5, weeks: [], hours: Array(24).fill(0),
    words: [], emojis: [], people: [] };
  await client`insert into nagi.wrapped_results (did, year, state, stats, review, review_lang, shared_at, buzzwords)
    values (${OPERATOR}, 2026, 'ready', ${JSON.stringify(stats)}::jsonb, 'いい1年', 'ja', now(), '[]'::jsonb)`;
  const view = await getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true });
  assert.equal(view.review, "いい1年");
  assert.equal(view.shared, false);
  assert.equal(view.preview, true);
  // 本番の結果があるときは、それをそのまま見せる。仮生成は頼まない。
  assert.equal(view.previewGeneration, undefined);
  assert.equal(botRequests.length, 0);
});

test("公開前・運営者以外/ゲスト/他人の did/未設定: ふりかえりは今までどおり 404", { skip }, async () => {
  await post(OPERATOR);
  await post(OTHER);
  const before = await snapshot();
  const cases = [
    { did: OTHER, viewerDid: OTHER }, // 運営者でない本人
    { did: OPERATOR }, // ゲスト
    { did: OTHER, viewerDid: OPERATOR }, // 運営者が他人の did を指定
    { did: OPERATOR, viewerDid: OTHER },
  ];
  for (const input of cases) {
    for (const preview of [true, false])
      await assert.rejects(getWrapped({ ...input, year: 2026, now: beforeWrapped, preview }), notFound);
  }
  config.seasonPreviewDids = [];
  await assert.rejects(
    getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true }),
    notFound,
  );
  assert.equal(await snapshot(), before);
  assert.equal(botRequests.length, 0);
});

test("アクティビティ解析を止めている運営者には、プレビューでも出さない", { skip }, async () => {
  await post(OPERATOR);
  await database.setActivityAnalysisEnabled(OPERATOR, false);
  await assert.rejects(
    getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: beforeWrapped, preview: true }),
    notFound,
  );
});

test("公開後: preview の有無で応答が同じ（行なし・行ありとも）", { skip }, async () => {
  await post(OPERATOR);
  for (const viewerDid of [OPERATOR, OTHER, undefined]) {
    const ask = (preview: boolean) =>
      getWrapped({ did: OPERATOR, year: 2026, now: afterWrapped, preview, ...(viewerDid ? { viewerDid } : {}) }).then(
        (v) => v,
        (e) => ({ error: e.status }),
      );
    assert.deepEqual(await ask(true), await ask(false));
  }
  const operatorView = await getWrapped({ did: OPERATOR, year: 2026, viewerDid: OPERATOR, now: afterWrapped, preview: true });
  assert.equal(operatorView.status, "preparing");
  assert.equal("preview" in operatorView, false);
  assert.equal(botRequests.length, 0);

  const stats = { from: "2026-01-01", to: "2026-12-25", timeZone: "Asia/Tokyo", postCount: 1, weeks: [], hours: Array(24).fill(0),
    words: [], emojis: [], people: [] };
  await client`insert into nagi.wrapped_results (did, year, state, stats, review, review_lang, shared_at, buzzwords)
    values (${OPERATOR}, 2026, 'ready', ${JSON.stringify(stats)}::jsonb, 'いい1年', 'ja', now(), '[]'::jsonb)`;
  for (const viewerDid of [OPERATOR, OTHER, undefined]) {
    const ask = (preview: boolean) =>
      getWrapped({ did: OPERATOR, year: 2026, now: afterWrapped, preview, ...(viewerDid ? { viewerDid } : {}) });
    assert.deepEqual(await ask(true), await ask(false));
  }
});

test("公開前・運営者: 初凪は翌年の盤面とダミーを返し、何も書かない", { skip }, async () => {
  const before = await snapshot();
  const board = await getOmikujiBoardForRequest({ year: undefined, preview: true, viewerDid: OPERATOR, now: beforeWrapped });
  assert.equal(board.year, 2027);
  assert.equal(board.preview, true);
  assert.equal(board.drawOpen, false);
  assert.equal(board.mine, undefined);
  assert.ok(board.knots.length > 0);
  for (const knot of board.knots) {
    assert.equal(knot.dummy, true);
    assert.equal(knot.actor, undefined);
    assert.equal(knot.paper?.year, 2027);
    assert.equal(knot.paper?.items.length, 3);
  }
  assert.equal(board.previewPaper?.year, 2027);
  // 年を指定しても同じ。毎回同じダミー。
  assert.deepEqual(
    await getOmikujiBoardForRequest({ year: "2027", preview: true, viewerDid: OPERATOR, now: beforeWrapped }),
    board,
  );
  // 引く・結ぶは、プレビュー中も公開前は閉じている。
  await assert.rejects(drawOmikuji(OPERATOR, beforeHatsunagi), (e: any) => e.status === 403);
  await assert.rejects(tieOmikuji(OPERATOR, 0, beforeHatsunagi), (e: any) => e.status === 403);
  assert.equal(await snapshot(), before);
});

test("公開前・運営者以外/ゲスト/未設定: 初凪は今までどおり（今年の盤面、翌年の指定は 400）", { skip }, async () => {
  const normal = await getOmikujiBoardForRequest({ year: undefined, preview: false, viewerDid: OTHER, now: beforeWrapped });
  assert.equal(normal.year, 2026);
  assert.equal(normal.drawOpen, false);
  config.seasonPreviewDids = [];
  for (const viewerDid of [OTHER, undefined, OPERATOR]) {
    const withPreview = await getOmikujiBoardForRequest({
      year: undefined,
      preview: true,
      now: beforeWrapped,
      ...(viewerDid ? { viewerDid } : {}),
    });
    const without = await getOmikujiBoardForRequest({
      year: undefined,
      preview: false,
      now: beforeWrapped,
      ...(viewerDid ? { viewerDid } : {}),
    });
    assert.deepEqual(withPreview, without);
    assert.equal(withPreview.year, 2026);
    assert.equal("preview" in withPreview, false);
    await assert.rejects(
      getOmikujiBoardForRequest({ year: "2027", preview: true, now: beforeWrapped, ...(viewerDid ? { viewerDid } : {}) }),
      (e: any) => e.status === 400,
    );
  }
  config.seasonPreviewDids = [...operators];
  // 運営者でも preview を付けなければ、未来の年は開かない。
  await assert.rejects(
    getOmikujiBoardForRequest({ year: "2027", preview: false, viewerDid: OPERATOR, now: beforeWrapped }),
    (e: any) => e.status === 400,
  );
});

test("公開後: 初凪は preview の有無で応答が同じ", { skip }, async () => {
  await client`insert into nagi.omikuji_draws (did, year, title, items, slot, record_uri, drawn_at, updated_at)
    values (${OTHER}, 2027, '大吉', ${["wish", "love", "study"]}, 3, 'at://did:plc:other/com.suibari.nagi.omikuji/2027', now(), now())`;
  for (const viewerDid of [OPERATOR, OTHER, undefined]) {
    const ask = (preview: boolean) =>
      getOmikujiBoardForRequest({ year: undefined, preview, now: afterHatsunagi, ...(viewerDid ? { viewerDid } : {}) });
    const [withPreview, without] = [await ask(true), await ask(false)];
    assert.deepEqual(withPreview, without);
    assert.equal(withPreview.year, 2027);
    assert.equal(withPreview.drawOpen, true);
    assert.equal(withPreview.knots.some((k) => k.dummy), false);
  }
});
