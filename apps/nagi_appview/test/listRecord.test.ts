import assert from "node:assert/strict";
import test from "node:test";

process.env.NAGI_BOT_DID ??= "did:plc:bot";
const { listRecordRefsAllowed } = await import("../src/ingest/listRecord.js");
const { nagiListRecordUri, nagiListSpaceUri, parseNagiListRecordUri } = await import(
  "@bsky-affirmative-bot/nagi-lexicon"
);

const owner = "did:plc:owner";
const member = "did:plc:member";
const POST = "com.suibari.nagi.post";
const REACTION = "com.suibari.nagi.reaction";
const rootUri = nagiListRecordUri(owner, owner, POST, "3root");
const ref = (uri: string) => ({ uri, cid: "bafy" });
const reply = (root: string, parent = root) => ({ reply: { root: ref(root), parent: ref(parent) } });

test("リスト space のレコード URI から持ち主と書き手を取り出す", () => {
  assert.deepEqual(parseNagiListRecordUri(nagiListRecordUri(owner, member, POST, "3abc")), {
    ownerDid: owner,
    writerDid: member,
    collection: POST,
    rkey: "3abc",
  });
  assert.equal(parseNagiListRecordUri(`at://${owner}/${POST}/3abc`), undefined);
  assert.equal(parseNagiListRecordUri(`${nagiListSpaceUri(owner)}`), undefined);
  assert.equal(
    parseNagiListRecordUri(`at:space/${owner}/com.suibari.nagi.private/self/${owner}/${POST}/3abc`),
    undefined,
  );
});

test("リストのルート投稿は持ち主だけが書ける", () => {
  assert.equal(listRecordRefsAllowed(POST, { text: "a" }, owner, owner), true);
  assert.equal(listRecordRefsAllowed(POST, { text: "a" }, member, owner), false);
});

test("リストの返信はルートも返信先も同じ space の中でなければならない", () => {
  assert.equal(listRecordRefsAllowed(POST, reply(rootUri), member, owner), true);
  const otherRoot = nagiListRecordUri("did:plc:other", "did:plc:other", POST, "3x");
  assert.equal(listRecordRefsAllowed(POST, reply(otherRoot), member, owner), false);
  assert.equal(
    listRecordRefsAllowed(POST, reply(`at://${owner}/${POST}/3pub`), member, owner),
    false,
  );
  assert.equal(
    listRecordRefsAllowed(POST, reply(rootUri, `at://${owner}/${POST}/3pub`), member, owner),
    false,
  );
});

test("リスト限定の投稿は引用を付けられない", () => {
  const quote = { embed: { $type: `${POST}#quote`, record: ref(`at://${owner}/${POST}/3pub`) } };
  assert.equal(listRecordRefsAllowed(POST, quote, owner, owner), false);
});

test("公開 repo の返信・引用・リアクションはリスト投稿を指せない", () => {
  assert.equal(listRecordRefsAllowed(POST, reply(rootUri), member, undefined), false);
  assert.equal(
    listRecordRefsAllowed(POST, { embed: { $type: `${POST}#quote`, record: ref(rootUri) } }, member, undefined),
    false,
  );
  assert.equal(listRecordRefsAllowed(REACTION, { subject: ref(rootUri) }, member, undefined), false);
  assert.equal(
    listRecordRefsAllowed(REACTION, { subject: ref(`at://${owner}/${POST}/3pub`) }, member, undefined),
    true,
  );
});

test("リスト space のリアクションは同じ space の投稿だけを対象にできる", () => {
  assert.equal(listRecordRefsAllowed(REACTION, { subject: ref(rootUri) }, member, owner), true);
  assert.equal(
    listRecordRefsAllowed(REACTION, { subject: ref(`at://${owner}/${POST}/3pub`) }, member, owner),
    false,
  );
});
