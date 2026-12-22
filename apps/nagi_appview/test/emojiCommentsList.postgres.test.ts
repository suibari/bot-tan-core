import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// えもじずかんのコメントの一覧（getEmojiComments）・前の解説（getEmojiExplanationHistory）・翻訳（translatePosts）を、
// drizzle:push した使い捨ての DB で確かめる（bot-tan-core #386 PR-2、docs/emoji-explanation-records.md 7.3・7.5節）。
// アプリの DB に対してフィクスチャを流さないこと。
//   NAGI_EMOJI_COMMENT_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_emoji_comment_test
const testUrl = process.env.NAGI_EMOJI_COMMENT_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_comment_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL =
    "postgres://user:pass@localhost:5432/nagi_emoji_comment_test";
}
process.env.NAGI_BOT_DID = "did:plc:commentbot";
// 翻訳のモデルへは届かせない（キャッシュ済みの訳と、訳さない判定だけを見る）。
process.env.OLLAMA_URL = "http://127.0.0.1:9";

const { client, db, nagiEmojiComments } = await import("@bsky-affirmative-bot/database");
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { applyDecision, fetchPendingModeration } = await import(
  "../src/ingest/moderationWorker.js"
);
const { emojiCommentsAfter, getEmojiComments, getEmojiExplanationHistory } = await import(
  "../src/queries/emojiComments.js"
);
const { appendExplanationHistory, markExplanationWithdrawn } = await import(
  "../src/services/emojiExplanationRecords.js"
);
const { translatePosts, TRANSLATION_CACHE_VERSION } = await import(
  "../src/services/translation.js"
);
const { ApiError } = await import("../src/middleware/errors.js");
const { eq } = await import("drizzle-orm");

const skip = testUrl ? false : "NAGI_EMOJI_COMMENT_TEST_DATABASE_URL が未設定";
after(() => client.end());

const COMMENT = "com.suibari.nagi.emojiExplanationComment";
const EMOJI = "blue.moji.collection.item";
const run = `${Date.now()}`;
const did = (name: string) => `did:plc:el${name}${run}`;
const writer = did("writer");
const other = did("other");
const maker = did("maker");
const viewer = did("viewer");
const emojiUri = (author: string, rkey: string) => `at://${author}/${EMOJI}/${rkey}`;
const commentUri = (author: string, rkey: string) => `at://${author}/${COMMENT}/${rkey}`;
const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 0, minute));
let seq = 0;

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.emoji_comments, nagi.operator_actions, nagi.emojis,
    nagi.emoji_explanation_history, nagi.registrations, nagi.actors, nagi.profiles, nagi.mutes,
    nagi.translations, nagi.moderation_decisions`;
  for (const person of [writer, other, maker, viewer]) {
    await client`insert into nagi.registrations (did, terms_version) values (${person}, 'test')`;
    await client`insert into nagi.actors (did, handle, pds_url, status)
      values (${person}, ${`${person.slice(-10)}.test`}, 'https://pds.invalid', 'active')`;
  }
});

/** 判定 allow・今の画像について解説があり、その解説レコードも取り込んだ絵文字。 */
async function emoji(author: string, rkey: string, { explained = true } = {}) {
  const uri = emojiUri(author, rkey);
  const formats = { version: 1, asset: { kind: "blob", value: "bafkrei", mediaType: "image/png" } };
  const createdAt = "2026-01-01T00:00:00Z";
  await client`insert into nagi.emojis (uri, cid, did, name, formats, adult_only, moderation_labels,
      moderation_version, created_at, indexed_at, explanation_short_ja, explanation_short_en,
      explanation_long_ja, explanation_long_en, explanation_cid,
      explanation_record_uri, explanation_record_cid)
    values (${uri}, 'img1', ${author}, ${`:${rkey}:`}, ${JSON.stringify(formats)}::jsonb, false, '{}',
      'rule', ${createdAt}, ${createdAt}, 'いまの短い', 'current short', 'いまの長い', 'current long',
      ${explained ? "img1" : null},
      ${explained ? `at://did:plc:commentbot/com.suibari.nagi.emojiExplanation/${rkey}` : null},
      ${explained ? "recordcid" : null})`;
  return uri;
}

/** 公開の履歴に1版足す（調整ワーカー・取り込みと同じ関数）。 */
async function publish(uri: string, cid: string, minute: number, image = "img1") {
  await appendExplanationHistory(db, {
    emojiUri: uri,
    recordCid: cid,
    subjectCid: image,
    short: { ja: `${cid}の短い`, en: `${cid} short` },
    long: { ja: `${cid}の長い`, en: `${cid} long` },
    now: at(minute),
  });
}

/** コメントを取り込み、判定を allow にする。並びの時刻は minute（createdAt が受け取った時刻より前なので、そのまま使われる）。 */
async function comment(author: string, rkey: string, subject: string, minute: number, text = "すてき") {
  seq += 1;
  await applyMutation({
    did: author,
    time_us: Date.now() * 1000 + seq,
    commit: {
      operation: "create",
      collection: COMMENT,
      rkey,
      cid: `bafycomment${run}${seq}`,
      record: { $type: COMMENT, subject, text, langs: ["ja"], createdAt: at(minute).toISOString() },
    },
  });
  for (const item of await fetchPendingModeration("emojiComments", 100))
    await applyDecision(item, "allow", []);
  return commentUri(author, rkey);
}

type Items = Awaited<ReturnType<typeof getEmojiComments>>["items"];
const shape = (items: Items) =>
  items.map((item) =>
    item.$type === "com.suibari.nagi.getEmojiComments#commentView"
      ? item.uri.split("/").pop()!
      : `|${item.replaced.map((r) => r.cid).join(",")}|`,
  );

async function rejects404(promise: Promise<unknown>) {
  await assert.rejects(promise, (error) => error instanceof ApiError && error.status === 404);
}

test("古い順に返し、解説の更新の時点に区切りを挟む。コメントは解説の更新後も残る", { skip }, async () => {
  const subject = await emoji(maker, "neko");
  await publish(subject, "v1", 0);
  await comment(writer, "c1", subject, 5);
  await publish(subject, "v2", 10);
  await comment(other, "c2", subject, 20);
  await publish(subject, "v3", 30);
  await publish(subject, "v4", 35);
  await comment(writer, "c3", subject, 40);
  await publish(subject, "v5", 50);

  const { items, cursor } = await getEmojiComments({ uri: subject });
  assert.equal(cursor, undefined);
  assert.deepEqual(shape(items), ["c1", "|v1|", "c2", "|v3,v2|", "c3", "|v4|"]);
  const first = items[0]!;
  assert.equal(first.$type, "com.suibari.nagi.getEmojiComments#commentView");
  if (first.$type === "com.suibari.nagi.getEmojiComments#commentView") {
    assert.equal(first.author.did, writer);
    assert.equal(first.text, "すてき");
    assert.deepEqual(first.langs, ["ja"]);
    assert.equal(first.createdAt, at(5).toISOString());
  }
  const merged = items[3]!;
  assert.equal(merged.$type, "com.suibari.nagi.getEmojiComments#explanationUpdate");
  if (merged.$type === "com.suibari.nagi.getEmojiComments#explanationUpdate") {
    assert.equal(merged.updatedAt, at(35).toISOString());
    assert.deepEqual(merged.replaced[1], {
      cid: "v2",
      publishedAt: at(10).toISOString(),
      replacedAt: at(30).toISOString(),
      withdrawn: false,
      previousImage: false,
    });
  }
  // 件数・順位は返さない。
  assert.deepEqual(Object.keys(await getEmojiComments({ uri: subject })), ["items"]);
});

test("同じ cid に戻っただけ・最初の公開・最初のコメントより前の更新では区切りを入れない", { skip }, async () => {
  const subject = await emoji(maker, "inu");
  await publish(subject, "v1", 0);
  await publish(subject, "v2", 2);
  await comment(writer, "c1", subject, 5);
  // 判定の一時的な変更で同じ cid に戻っただけ（履歴に行は足されない）。
  await publish(subject, "v2", 8);
  await comment(writer, "c2", subject, 10);
  assert.deepEqual(shape((await getEmojiComments({ uri: subject })).items), ["c1", "c2"]);
});

test("カーソルで続きを読み、区切りは二重に出さない", { skip }, async () => {
  const subject = await emoji(maker, "tori");
  await publish(subject, "v1", 0);
  await comment(writer, "c1", subject, 5);
  await publish(subject, "v2", 10);
  await comment(writer, "c2", subject, 20);
  await publish(subject, "v3", 25);
  await comment(writer, "c3", subject, 30);
  await publish(subject, "v4", 40);

  const page1 = await getEmojiComments({ uri: subject, limit: "2" });
  assert.deepEqual(shape(page1.items), ["c1", "|v1|", "c2"]);
  assert.ok(page1.cursor);
  const page2 = await getEmojiComments({ uri: subject, limit: "2", cursor: page1.cursor });
  assert.deepEqual(shape(page2.items), ["|v2|", "c3", "|v3|"]);
  assert.equal(page2.cursor, undefined);

  // 続きのページのコメントが消えても、前のページの最後から後の更新は末尾として出す。
  await client`delete from nagi.emoji_comments where uri = ${commentUri(writer, "c3")}`;
  assert.deepEqual(
    shape((await getEmojiComments({ uri: subject, limit: "2", cursor: page1.cursor })).items),
    ["|v3,v2|"],
  );
  await assert.rejects(getEmojiComments({ uri: subject, cursor: "garbage" }), ApiError);
  await assert.rejects(getEmojiComments({ uri: subject, limit: "101" }), ApiError);
  await assert.rejects(getEmojiComments({ uri: `at://${maker}/com.suibari.nagi.post/x` }), ApiError);
});

test("今公開している解説が無い絵文字ではコメントも区切りも返さず、公開されるとまた返す", { skip }, async () => {
  const subject = await emoji(maker, "kuma");
  await publish(subject, "v1", 0);
  await comment(writer, "c1", subject, 5);
  await publish(subject, "v2", 10);
  assert.deepEqual(shape((await getEmojiComments({ uri: subject })).items), ["c1", "|v1|"]);

  // 取り下げ・書き直しの途中（解説レコードが外れた）。
  await client`update nagi.emojis set explanation_record_uri = null, explanation_record_cid = null
    where uri = ${subject}`;
  assert.deepEqual((await getEmojiComments({ uri: subject })).items, []);
  // 続きのページ（空）でも区切りだけを出さない。
  const page1 = await getEmojiComments({ uri: subject, limit: "1" });
  assert.deepEqual(page1.items, []);
  await rejects404(getEmojiExplanationHistory(subject, "v1"));

  await client`update nagi.emojis set
      explanation_record_uri = 'at://did:plc:commentbot/com.suibari.nagi.emojiExplanation/kuma',
      explanation_record_cid = 'recordcid'
    where uri = ${subject}`;
  assert.deepEqual(shape((await getEmojiComments({ uri: subject })).items), ["c1", "|v1|"]);
});

test("ミュートした人・運営が非表示にしたコメントを除き、区切りは見えるコメントで決める", { skip }, async () => {
  const subject = await emoji(maker, "usagi");
  await publish(subject, "v1", 0);
  await comment(writer, "c1", subject, 5);
  await publish(subject, "v2", 10);
  await comment(other, "c2", subject, 20);
  await publish(subject, "v3", 30);
  await comment(writer, "c3", subject, 40);

  await client`insert into nagi.mutes (muter_did, subject_type, subject) values (${viewer}, 'actor', ${other})`;
  assert.deepEqual(shape((await getEmojiComments({ uri: subject })).items), [
    "c1",
    "|v1|",
    "c2",
    "|v2|",
    "c3",
  ]);
  // c2 が見えない閲覧者には、v1 と v2 の置き換わりを c1 と c3 のあいだに1つにまとめて出す。
  assert.deepEqual(shape((await getEmojiComments({ uri: subject, viewerDid: viewer })).items), [
    "c1",
    "|v2,v1|",
    "c3",
  ]);

  await client`insert into nagi.operator_actions (target_type, target_key, action, actor)
    values ('emoji_comment', ${commentUri(writer, "c1")}, 'hide', 'tester')`;
  assert.deepEqual(shape((await getEmojiComments({ uri: subject })).items), [
    "c2",
    "|v2|",
    "c3",
  ]);
});

test("前の解説を履歴の cid で引ける。取り下げた版は本文を返さず、今の版は開かない", { skip }, async () => {
  const subject = await emoji(maker, "hebi");
  await publish(subject, "v1", 0, "oldimage");
  await publish(subject, "v2", 10);
  await publish(subject, "v3", 20);
  await comment(writer, "c1", subject, 5);

  assert.deepEqual(await getEmojiExplanationHistory(subject, "v1"), {
    uri: subject,
    cid: "v1",
    previousImage: true,
    withdrawn: false,
    short: { ja: "v1の短い", en: "v1 short" },
    long: { ja: "v1の長い", en: "v1 long" },
  });

  // 運営が取り下げた版（決定12）。区切りには印だけが載り、本文は返さない。
  assert.equal(await markExplanationWithdrawn(db, subject, "v2"), 1);
  assert.deepEqual(await getEmojiExplanationHistory(subject, "v2"), {
    uri: subject,
    cid: "v2",
    previousImage: false,
    withdrawn: true,
  });
  const separator = (await getEmojiComments({ uri: subject })).items.at(-1)!;
  assert.equal(separator.$type, "com.suibari.nagi.getEmojiComments#explanationUpdate");
  if (separator.$type === "com.suibari.nagi.getEmojiComments#explanationUpdate")
    assert.deepEqual(
      separator.replaced.map((r) => [r.cid, r.withdrawn]),
      [
        ["v2", true],
        ["v1", false],
      ],
    );

  // 置き換わっていない今の版・履歴に無い版は開かない。
  await rejects404(getEmojiExplanationHistory(subject, "v3"));
  await rejects404(getEmojiExplanationHistory(subject, "nope"));
  // 絵文字が見せられない状態（作者の停止）では前の解説も返さない。
  await client`update nagi.actors set status = 'suspended' where did = ${maker}`;
  await rejects404(getEmojiExplanationHistory(subject, "v1"));
  await assert.rejects(getEmojiExplanationHistory(subject, ""), ApiError);
});

test("翻訳は表示できるコメントだけ。出せないコメントはキャッシュ済みの訳も返さない", { skip }, async () => {
  const subject = await emoji(maker, "kitsune");
  await publish(subject, "v1", 0);
  const visible = await comment(writer, "t1", subject, 5);
  const hidden = await comment(other, "t2", subject, 6);
  const pending = commentUri(writer, "t3");
  seq += 1;
  await applyMutation({
    did: writer,
    time_us: Date.now() * 1000 + seq,
    commit: {
      operation: "create",
      collection: COMMENT,
      rkey: "t3",
      cid: `bafycomment${run}${seq}`,
      record: { $type: COMMENT, subject, text: "判定待ち", langs: ["ja"], createdAt: at(7).toISOString() },
    },
  });
  for (const uri of [visible, hidden, pending])
    await client`insert into nagi.translations (post_uri, target_lang, text, cache_version)
      values (${uri}, 'en', ${`translated ${uri.split("/").pop()}`}, ${TRANSLATION_CACHE_VERSION})`;
  await client`insert into nagi.operator_actions (target_type, target_key, action, actor)
    values ('emoji_comment', ${hidden}, 'hide', 'tester')`;

  for (const cacheOnly of [true, false]) {
    const result = await translatePosts([visible, hidden, pending], "en", `test-${cacheOnly}`, cacheOnly);
    assert.deepEqual(result.translations, [{ uri: visible, text: "translated t1" }]);
    assert.deepEqual(
      result.failures.map((f) => [f.uri, f.code]),
      [
        [hidden, "not_found"],
        [pending, "not_found"],
      ],
    );
  }

  // 書いた人の停止・解説が外れたときも訳さない。ミュートは見ない（翻訳は未サインインでも呼べる）。
  await client`insert into nagi.mutes (muter_did, subject_type, subject) values (${viewer}, 'actor', ${writer})`;
  assert.equal((await translatePosts([visible], "en", "test-mute", true)).translations.length, 1);
  await client`update nagi.emojis set explanation_record_uri = null, explanation_record_cid = null
    where uri = ${subject}`;
  assert.deepEqual((await translatePosts([visible], "en", "test-gone", true)).failures, [
    { uri: visible, code: "not_found" },
  ]);
});

test("コメント以外の collection の URI は翻訳で受け付けない形のまま", { skip }, async () => {
  await assert.rejects(
    translatePosts([`at://${writer}/com.suibari.nagi.emojiExplanationCommentX/abc`], "en", "test-bad"),
    ApiError,
  );
});

test("カーソルの条件に Date のパラメータを残さず、実ドライバ境界を通る", { skip }, async () => {
  const query = db
    .select({ uri: nagiEmojiComments.uri })
    .from(nagiEmojiComments)
    .where(emojiCommentsAfter([at(5), "at://x"]))
    .toSQL();
  assert.ok(query.params.every((param) => !(param instanceof Date)), JSON.stringify(query.params));
  await db
    .select({ uri: nagiEmojiComments.uri })
    .from(nagiEmojiComments)
    .where(emojiCommentsAfter([at(5), "at://x"]));
  // 一覧の経路全体も、カーソル付きで postgres.js を通る。
  const subject = await emoji(maker, "tanuki");
  await comment(writer, "d1", subject, 5);
  await comment(writer, "d2", subject, 6);
  const page1 = await getEmojiComments({ uri: subject, limit: 1 });
  const page2 = await getEmojiComments({ uri: subject, limit: 1, cursor: page1.cursor });
  assert.deepEqual(shape(page2.items), ["d2"]);
  const [row] = await db
    .select({ sortAt: nagiEmojiComments.sortAt })
    .from(nagiEmojiComments)
    .where(eq(nagiEmojiComments.uri, commentUri(writer, "d2")));
  assert.equal(row?.sortAt.toISOString(), at(6).toISOString());
});
