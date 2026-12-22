import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";

// えもじずかんのコメント（bot-tan-core #386、docs/emoji-explanation-records.md 7節）の取り込み・判定・
// 表示条件・通報・運営の非表示・削除を、drizzle:push した使い捨ての DB で確かめる。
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
// 退会処理が bot サーバーへ日記の掃除を頼む。テストでは到達しない宛先にして即失敗させる。
process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";
// 通報は Discord へ送らない（未設定なら送った体で返す）。
delete process.env.NAGI_REPORT_DISCORD_WEBHOOK_URL;
delete process.env.NAGI_DISCORD_BOT_INTERNAL_URL;

const { client, db, nagiEmojiComments } = await import("@bsky-affirmative-bot/database");
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { applyDecision, fetchPendingModeration } = await import(
  "../src/ingest/moderationWorker.js"
);
const { visibleEmojiComment } = await import("../src/queries/emojiComments.js");
const { createReport, resetReportRateLimit } = await import("../src/queries/reports.js");
const { parseOperatorActionInput, recordOperatorAction, revertOperatorAction } = await import(
  "../src/queries/reportActions.js"
);
const { deleteAccountData } = await import("../src/services/deleteAccountData.js");
const { MODERATION_RULE_VERSION } = await import("../src/services/moderation/index.js");
const { and, eq, asc } = await import("drizzle-orm");

const skip = testUrl ? false : "NAGI_EMOJI_COMMENT_TEST_DATABASE_URL が未設定";
after(() => client.end());

const COMMENT = "com.suibari.nagi.emojiExplanationComment";
const EMOJI = "blue.moji.collection.item";
const run = `${Date.now()}`;
const did = (name: string) => `did:plc:ec${name}${run}`;
const writer = did("writer");
const maker = did("maker");
const viewer = did("viewer");
const stranger = did("stranger");
const emojiUri = (author: string, rkey: string) => `at://${author}/${EMOJI}/${rkey}`;
const commentUri = (author: string, rkey: string) => `at://${author}/${COMMENT}/${rkey}`;
let seq = 0;

beforeEach(async () => {
  if (!testUrl) return;
  resetReportRateLimit();
  await client`truncate nagi.emoji_comments, nagi.operator_actions, nagi.emojis,
    nagi.registrations, nagi.actors, nagi.mutes, nagi.translations, nagi.moderation_decisions`;
  for (const person of [writer, maker, viewer]) {
    await client`insert into nagi.registrations (did, terms_version) values (${person}, 'test')`;
    await client`insert into nagi.actors (did, handle, pds_url, status)
      values (${person}, ${`${person.slice(-8)}.test`}, 'https://pds.invalid', 'active')`;
  }
});

/** 判定 allow・今の画像について解説があり、その解説レコードも取り込んだ絵文字。explained: false なら解説が無い。 */
async function emoji(
  author: string,
  rkey: string,
  { explained = true, createdAt = "2026-01-01T00:00:00Z" } = {},
) {
  const uri = emojiUri(author, rkey);
  const formats = { version: 1, asset: { kind: "blob", value: "bafkrei", mediaType: "image/png" } };
  await client`insert into nagi.emojis (uri, cid, did, name, formats, adult_only, moderation_labels,
      moderation_version, created_at, indexed_at, explanation_short_ja, explanation_short_en,
      explanation_long_ja, explanation_long_en, explanation_cid,
      explanation_record_uri, explanation_record_cid)
    values (${uri}, 'emojicid', ${author}, ${`:${rkey}:`}, ${JSON.stringify(formats)}::jsonb, false, '{}',
      'rule', ${createdAt}, ${createdAt}, 'みじかい', 'short', 'ながい', 'long',
      ${explained ? "emojicid" : null},
      ${explained ? `at://did:plc:commentbot/com.suibari.nagi.emojiExplanation/${rkey}` : null},
      ${explained ? "recordcid" : null})`;
  return uri;
}

function commentEvent(
  author: string,
  rkey: string,
  subject: string,
  {
    text = "かわいい絵文字ですね",
    createdAt = new Date().toISOString(),
    operation = "create" as "create" | "update" | "delete",
    cid,
  }: { text?: string; createdAt?: string; operation?: "create" | "update" | "delete"; cid?: string } = {},
) {
  seq += 1;
  return {
    did: author,
    time_us: Date.now() * 1000 + seq,
    commit: {
      operation,
      collection: COMMENT,
      rkey,
      ...(operation === "delete"
        ? {}
        : {
            cid: cid ?? `bafycomment${run}${seq}`,
            record: { $type: COMMENT, subject, text, langs: ["ja"], createdAt },
          }),
    },
  };
}

async function row(uri: string) {
  const [found] = await db.select().from(nagiEmojiComments).where(eq(nagiEmojiComments.uri, uri));
  return found;
}

/** 判定待ちの行をワーカーと同じ経路で引き、allow（またはラベル・却下）を書く。 */
async function judgeAll(decision: "allow" | "label" | "reject-policy" = "allow") {
  const pending = await fetchPendingModeration("emojiComments", 100);
  for (const item of pending)
    await applyDecision(item, decision, decision === "label" ? ["sexual"] : []);
  return pending.map((item) => item.uri);
}

async function visibleUris(viewerDid?: string) {
  const rows = await db
    .select({ uri: nagiEmojiComments.uri })
    .from(nagiEmojiComments)
    .where(visibleEmojiComment(viewerDid))
    .orderBy(asc(nagiEmojiComments.sortAt), asc(nagiEmojiComments.uri));
  return rows.map((r) => r.uri);
}

test("登録の無い人のコメントは取り込まず、登録した人のコメントは判定待ちで入る", { skip }, async () => {
  const subject = await emoji(maker, "neko");
  await applyMutation(commentEvent(stranger, "a1", subject));
  assert.equal(await row(commentUri(stranger, "a1")), undefined);

  await applyMutation(commentEvent(writer, "a2", subject));
  const indexed = await row(commentUri(writer, "a2"));
  assert.equal(indexed?.subjectUri, subject);
  assert.equal(indexed?.moderationVersion, null);
  assert.deepEqual(indexed?.langs, ["ja"]);
  // 判定待ちは出さない。
  assert.deepEqual(await visibleUris(), []);
  assert.deepEqual(await judgeAll(), [commentUri(writer, "a2")]);
  assert.equal((await row(commentUri(writer, "a2")))?.moderationVersion, MODERATION_RULE_VERSION);
  assert.deepEqual(await visibleUris(), [commentUri(writer, "a2")]);
});

test("subject が絵文字の URI でないコメントは取り込まない", { skip }, async () => {
  await applyMutation(
    commentEvent(writer, "b1", `at://${maker}/com.suibari.nagi.post/xyz`),
  );
  assert.equal(await row(commentUri(writer, "b1")), undefined);
});

test("自動判定で問題ありのコメントは label も reject も隠し、行は残す", { skip }, async () => {
  const subject = await emoji(maker, "inu");
  await applyMutation(commentEvent(writer, "c1", subject));
  await judgeAll("label");
  assert.deepEqual(await visibleUris(), []);
  assert.deepEqual((await row(commentUri(writer, "c1")))?.moderationLabels, ["sexual"]);

  await applyMutation(commentEvent(writer, "c2", subject));
  await judgeAll("reject-policy");
  const rejected = await row(commentUri(writer, "c2"));
  assert.equal(rejected?.moderationRejected, true);
  assert.deepEqual(await visibleUris(), []);
});

test("解説の無い絵文字ではコメントを出さず、解説が公開されるとまた出す", { skip }, async () => {
  const subject = await emoji(maker, "tori", { explained: false });
  await applyMutation(commentEvent(writer, "d1", subject));
  await judgeAll();
  assert.deepEqual(await visibleUris(), []);
  // 行は消していない。
  assert.ok(await row(commentUri(writer, "d1")));

  // 公開の列に解説があっても、解説レコードを取り込むまでは出さない（7.2節）。
  await client`update nagi.emojis set explanation_cid = cid where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), []);

  await client`update nagi.emojis set
      explanation_record_uri = 'at://did:plc:commentbot/com.suibari.nagi.emojiExplanation/tori',
      explanation_record_cid = 'recordcid'
    where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), [commentUri(writer, "d1")]);

  // 解説レコードが消えた（取り下げ・書き直しの途中）あいだも出さない。
  await client`update nagi.emojis set explanation_record_uri = null, explanation_record_cid = null
    where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), []);
  await client`update nagi.emojis set
      explanation_record_uri = 'at://did:plc:commentbot/com.suibari.nagi.emojiExplanation/tori',
      explanation_record_cid = 'recordcid'
    where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), [commentUri(writer, "d1")]);

  // 画像が差し替わった（cid が変わり、解説が古くなった）あいだも出さない。
  await client`update nagi.emojis set cid = 'newimage' where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), []);
});

test("絵文字が判定で外れた・全体非表示・作者の停止のときも出さない", { skip }, async () => {
  const subject = await emoji(maker, "kuma");
  await applyMutation(commentEvent(writer, "e1", subject));
  await judgeAll();
  assert.deepEqual(await visibleUris(), [commentUri(writer, "e1")]);

  await client`update nagi.actors set status = 'takendown' where did = ${maker}`;
  assert.deepEqual(await visibleUris(), []);
  await client`update nagi.actors set status = 'active' where did = ${maker}`;

  await client`insert into nagi.operator_actions (target_type, target_key, action, actor)
    values ('emoji', ${subject}, 'hide', 'tester')`;
  assert.deepEqual(await visibleUris(), []);
  await client`delete from nagi.operator_actions`;

  await client`update nagi.emojis set moderation_labels = '{sexual}' where uri = ${subject}`;
  assert.deepEqual(await visibleUris(), []);
});

test("書いた人の停止・閲覧者のミュートで出さない", { skip }, async () => {
  const subject = await emoji(maker, "usagi");
  await applyMutation(commentEvent(writer, "f1", subject));
  await judgeAll();
  await client`insert into nagi.mutes (muter_did, subject_type, subject)
    values (${viewer}, 'actor', ${writer})`;
  assert.deepEqual(await visibleUris(viewer), []);
  // ミュートは閲覧者ごと。未サインイン（翻訳）では効かない。
  assert.deepEqual(await visibleUris(), [commentUri(writer, "f1")]);

  await client`update nagi.actors set status = 'deactivated' where did = ${writer}`;
  assert.deepEqual(await visibleUris(), []);
});

test("150書記素を超える・空白だけのコメントは取り込んでも出さない", { skip }, async () => {
  const subject = await emoji(maker, "hebi");
  await applyMutation(commentEvent(writer, "g1", subject, { text: `  ${"あ".repeat(150)}\n` }));
  await applyMutation(commentEvent(writer, "g2", subject, { text: "あ".repeat(151) }));
  await applyMutation(commentEvent(writer, "g3", subject, { text: " 　\n" }));
  await judgeAll();
  const long = await row(commentUri(writer, "g2"));
  assert.equal(long?.textGraphemes, 151);
  assert.equal(long?.textDisplayable, false);
  assert.equal((await row(commentUri(writer, "g3")))?.textDisplayable, false);
  assert.deepEqual(await visibleUris(), [commentUri(writer, "g1")]);
});

test("未来の createdAt のコメントは受け取った時刻で並び、更新でも並びは動かない", { skip }, async () => {
  const subject = await emoji(maker, "kame");
  const before = Date.now();
  await applyMutation(
    commentEvent(writer, "h1", subject, { createdAt: "2099-01-01T00:00:00Z" }),
  );
  await applyMutation(
    commentEvent(writer, "h2", subject, { createdAt: "2026-06-01T00:00:00Z" }),
  );
  const future = await row(commentUri(writer, "h1"));
  assert.ok(future!.sortAt.getTime() >= before && future!.sortAt.getTime() <= Date.now());
  assert.equal(
    (await row(commentUri(writer, "h2")))?.sortAt.toISOString(),
    "2026-06-01T00:00:00.000Z",
  );
  await judgeAll();
  assert.deepEqual(await visibleUris(), [commentUri(writer, "h2"), commentUri(writer, "h1")]);

  // 本文を編集した（cid が変わった）ら判定し直す。並ぶ時刻は変えない。
  const sortAt = future!.sortAt.toISOString();
  await applyMutation(
    commentEvent(writer, "h1", subject, {
      operation: "update",
      text: "編集しました",
      createdAt: "2000-01-01T00:00:00Z",
    }),
  );
  const edited = await row(commentUri(writer, "h1"));
  assert.equal(edited?.text, "編集しました");
  assert.equal(edited?.moderationVersion, null);
  assert.equal(edited?.sortAt.toISOString(), sortAt);
  assert.deepEqual(await visibleUris(), [commentUri(writer, "h2")]);
});

test("同じ cid の取り込み直しでは判定を保つ", { skip }, async () => {
  const subject = await emoji(maker, "shika");
  await applyMutation(commentEvent(writer, "i1", subject, { cid: `same${run}` }));
  await judgeAll("reject-policy");
  await applyMutation(
    commentEvent(writer, "i1", subject, { cid: `same${run}`, operation: "update" }),
  );
  const again = await row(commentUri(writer, "i1"));
  assert.equal(again?.moderationRejected, true);
  assert.equal(again?.moderationVersion, MODERATION_RULE_VERSION);
});

test("同じ URI で作り直された絵文字には、前のコメントを付けない", { skip }, async () => {
  const subject = await emoji(maker, "tanuki", { createdAt: "2026-12-01T00:00:00Z" });
  await applyMutation(
    commentEvent(writer, "j1", subject, { createdAt: "2026-11-01T00:00:00Z" }),
  );
  await applyMutation(
    commentEvent(writer, "j2", subject, { createdAt: "2026-12-02T00:00:00Z" }),
  );
  await judgeAll();
  assert.deepEqual(await visibleUris(), [commentUri(writer, "j2")]);
});

test("本人の削除・絵文字の削除でコメントの行と訳を消す", { skip }, async () => {
  const subject = await emoji(maker, "risu");
  const other = await emoji(maker, "kitsune");
  await applyMutation(commentEvent(writer, "k1", subject));
  await applyMutation(commentEvent(writer, "k2", subject));
  await applyMutation(commentEvent(writer, "k3", other));
  await client`insert into nagi.translations (post_uri, target_lang, text)
    values (${commentUri(writer, "k1")}, 'en', 'cute'), (${commentUri(writer, "k2")}, 'en', 'nice')`;

  await applyMutation(commentEvent(writer, "k1", subject, { operation: "delete" }));
  assert.equal(await row(commentUri(writer, "k1")), undefined);

  await applyMutation({
    did: maker,
    time_us: Date.now() * 1000,
    commit: { operation: "delete", collection: EMOJI, rkey: "risu" },
  });
  assert.equal(await row(commentUri(writer, "k2")), undefined);
  assert.ok(await row(commentUri(writer, "k3")), "ほかの絵文字へのコメントは残す");
  const translations = await client`select post_uri from nagi.translations`;
  assert.equal(translations.length, 0);
});

test("退会で本人のコメントと、本人の絵文字へのコメントを消す", { skip }, async () => {
  const makersEmoji = await emoji(maker, "fukurou");
  const writersEmoji = await emoji(writer, "same");
  await applyMutation(commentEvent(writer, "l1", makersEmoji));
  await applyMutation(commentEvent(viewer, "l2", makersEmoji));
  await applyMutation(commentEvent(viewer, "l3", writersEmoji));
  await recordOperatorAction({
    targetType: "emoji_comment",
    targetKey: commentUri(writer, "l1"),
    action: "hide",
    actor: "tester",
  });

  await deleteAccountData(writer);
  assert.equal(await row(commentUri(writer, "l1")), undefined, "本人が書いたもの");
  assert.equal(await row(commentUri(viewer, "l3")), undefined, "本人の絵文字へのもの");
  assert.ok(await row(commentUri(viewer, "l2")), "ほかの人の絵文字への、ほかの人のコメントは残す");
  // 運営の非表示は残す（PDS に残ったレコードを登録し直して取り込み直しても、非表示が外れない）。
  const [hide] = await client`select target_key from nagi.operator_actions
    where target_type = 'emoji_comment' and action = 'hide'`;
  assert.equal(hide?.target_key, commentUri(writer, "l1"));
});

test("運営の非表示（emoji_comment）で隠れ、元に戻すとまた出る", { skip }, async () => {
  const subject = await emoji(maker, "sakana");
  await applyMutation(commentEvent(writer, "m1", subject));
  await judgeAll();
  const uri = commentUri(writer, "m1");
  const input = parseOperatorActionInput({
    targetType: "emoji_comment",
    targetKey: uri,
    action: "hide",
    actor: "tester (1)",
  });
  await recordOperatorAction(input);
  assert.deepEqual(await visibleUris(), []);
  // ほかの全体措置と同じ operator_actions に、種類 emoji_comment で書く。
  const actions = await client`select target_type, target_key, action, actor
    from nagi.operator_actions`;
  assert.deepEqual(
    actions.map((row) => ({ ...row })),
    [{ target_type: "emoji_comment", target_key: uri, action: "hide", actor: "tester (1)" }],
  );
  assert.equal(await revertOperatorAction("emoji_comment", uri), true);
  assert.deepEqual(await visibleUris(), [uri]);
  assert.equal(await revertOperatorAction("emoji_comment", uri), false);

  assert.throws(
    () =>
      parseOperatorActionInput({
        targetType: "emoji_comment",
        targetKey: uri,
        action: "blur",
        actor: "tester",
      }),
    /action is invalid/,
  );
  assert.throws(
    () =>
      parseOperatorActionInput({
        targetType: "emoji_comment",
        targetKey: subject,
        action: "hide",
        actor: "tester",
      }),
    /emoji comment URI/,
  );
});

test("通報は見えているコメントだけを受け付け、通報だけでは隠さない", { skip }, async () => {
  const subject = await emoji(maker, "zou");
  await applyMutation(commentEvent(writer, "n1", subject));
  const uri = commentUri(writer, "n1");
  const body = { subject: { emojiComment: uri }, reason: "harassment", comment: "" };

  // 判定待ちのあいだは見えないので通報できない。
  await assert.rejects(createReport(viewer, body), /Comment not found/);
  await judgeAll();
  assert.deepEqual(await createReport(viewer, body), {});
  assert.deepEqual(await visibleUris(), [uri]);

  await recordOperatorAction({ targetType: "emoji_comment", targetKey: uri, action: "hide", actor: "t" });
  await assert.rejects(createReport(viewer, body), /Comment not found/);
});

test("表示条件の SQL に Date のパラメータを残さない", { skip }, async () => {
  const query = db
    .select({ uri: nagiEmojiComments.uri })
    .from(nagiEmojiComments)
    .where(and(visibleEmojiComment(viewer), eq(nagiEmojiComments.subjectUri, "x")))
    .toSQL();
  assert.ok(query.params.every((param) => !(param instanceof Date)), JSON.stringify(query.params));
  // 実ドライバ境界を通っても例外にならない。
  await db.execute(
    // 同じ条件をそのまま postgres.js に流す。
    (await import("drizzle-orm")).sql`select 1 from nagi.emoji_comments where ${visibleEmojiComment(viewer)}`,
  );
});
