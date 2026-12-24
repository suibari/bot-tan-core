import assert from "node:assert/strict";
import { after, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_REGISTRATION_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_registration_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL =
    "postgres://user:pass@localhost:5432/nagi_registration_test";
}
process.env.NAGI_BOT_DID = "did:plc:registrationbot";
// 退会処理が bot サーバーへ日記の掃除を頼む。テストでは到達しない宛先にして即失敗させる。
process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";
const { client, isNagiRegistered } = await import(
  "@bsky-affirmative-bot/database"
);
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { reconcileRepo } = await import("../src/ingest/reconcileRepo.js");
const { registerViewer } = await import("../src/services/registration.js");
const { deleteAccountData } = await import(
  "../src/services/deleteAccountData.js"
);

after(() => client.end());

const BOT = "did:plc:registrationbot";
const run = `${Date.now()}`;
const did = (name: string) => `did:plc:reg${name}${run}`;
const postUri = (author: string, rkey: string) =>
  `at://${author}/com.suibari.nagi.post/${rkey}`;
let seq = 0;

const postEvent = (
  author: string,
  rkey: string,
  operation: "create" | "delete" = "create",
) => {
  seq += 1;
  return {
    did: author,
    time_us: Date.now() * 1000 + seq,
    commit: {
      operation,
      collection: "com.suibari.nagi.post",
      rkey,
      ...(operation === "create"
        ? {
            cid: `bafyregistration${run}${seq}`,
            record: {
              $type: "com.suibari.nagi.post",
              text: "hello",
              createdAt: new Date().toISOString(),
              botSilent: true,
            },
          }
        : {}),
    },
  };
};

async function indexed(uri: string) {
  const [row] = await client`select deleted_at from nagi.posts where uri = ${uri}`;
  return Boolean(row) && row.deleted_at === null;
}

const noReconcile = () => {};

test("登録の無い DID の投稿は取り込まず、登録した後の投稿は取り込む", { skip: !testUrl }, async () => {
  const author = did("a");
  await applyMutation(postEvent(author, "before"));
  assert.equal(await indexed(postUri(author, "before")), false);

  await registerViewer(author, noReconcile);
  await applyMutation(postEvent(author, "after"));
  assert.equal(await indexed(postUri(author, "after")), true);
});

test("botたんは登録が無くても取り込む", { skip: !testUrl }, async () => {
  await applyMutation(postEvent(BOT, `bot${run}`));
  assert.equal(await indexed(postUri(BOT, `bot${run}`)), true);
});

test("登録の無い DID の standard.site 記事は Nagi の記事として載せない", { skip: !testUrl }, async () => {
  const author = did("blog");
  const rkey = "3n3l67vgzjtdf";
  // publication の url が Nagi を指していても、登録が無ければ PDS へ確かめに行く前に捨てる。
  await applyMutation({
    did: author,
    time_us: Date.now() * 1000,
    commit: {
      operation: "create",
      collection: "site.standard.document",
      rkey,
      cid: `bafyregistrationblog${run}`,
      record: {
        $type: "site.standard.document",
        title: "How to Keep an Observation and Its Evidence Together",
        publishedAt: new Date().toISOString(),
        site: `at://${author}/site.standard.publication/3n3l65c4waywl`,
        path: `/${rkey}`,
        content: {
          $type: "at.markpub.markdown",
          text: { $type: "at.markpub.text", markdown: "Give each observation..." },
        },
      },
    },
  });
  const [row] =
    await client`select uri from nagi.posts where uri = ${`at://${author}/site.standard.document/${rkey}`}`;
  assert.equal(row, undefined);
});

test("register は何度呼んでも初回の登録時刻を保ち、新規のときだけ照合を頼む", { skip: !testUrl }, async () => {
  const author = did("r");
  const reconciled: string[] = [];
  const first = await registerViewer(author, (d) => reconciled.push(d));
  assert.deepEqual(first, { registered: true, created: true });
  const [before] =
    await client`select registered_at, terms_version, profile_uri from nagi.registrations where did = ${author}`;
  assert.equal(before.profile_uri, `at://${author}/com.suibari.nagi.profile/self`);
  assert.ok(before.terms_version);

  const second = await registerViewer(author, (d) => reconciled.push(d));
  assert.deepEqual(second, { registered: true, created: false });
  const [afterRow] =
    await client`select registered_at from nagi.registrations where did = ${author}`;
  assert.equal(String(afterRow.registered_at), String(before.registered_at));
  assert.deepEqual(reconciled, [author]);
});

test("全データ削除で登録が消え、遅れて届く削除イベントは通り、作成は捨てる", { skip: !testUrl }, async () => {
  const author = did("d");
  await registerViewer(author, noReconcile);
  await applyMutation(postEvent(author, "kept"));
  assert.equal(await indexed(postUri(author, "kept")), true);

  await deleteAccountData(author);
  assert.equal(await isNagiRegistered(author), false);

  // 退会後に Jetstream から届いた作成は取り込まない。
  await applyMutation(postEvent(author, "late"));
  assert.equal(await indexed(postUri(author, "late")), false);
});

test("登録の無い DID は削除イベントを通す", { skip: !testUrl }, async () => {
  const author = did("x");
  await registerViewer(author, noReconcile);
  await applyMutation(postEvent(author, "p"));
  await client`delete from nagi.registrations where did = ${author}`;
  await applyMutation(postEvent(author, "p", "delete"));
  assert.equal(await indexed(postUri(author, "p")), false);
});

test("照合は登録の無い DID の行を PDS を見ずに外す", { skip: !testUrl }, async () => {
  const author = did("c");
  await registerViewer(author, noReconcile);
  await applyMutation(postEvent(author, "orphan"));
  assert.equal(await indexed(postUri(author, "orphan")), true);
  await client`delete from nagi.registrations where did = ${author}`;

  // did:plc の解決（PDS への問い合わせ）に進めば、テスト用の DID なので失敗する。
  const stats = await reconcileRepo(author);
  assert.equal(stats.deleted, 1);
  assert.equal(await indexed(postUri(author, "orphan")), false);
});

test("照合は停止の合図でレコードを反映する前に切り上げる", { skip: !testUrl }, async () => {
  const author = did("abort");
  await registerViewer(author, noReconcile);
  await applyMutation(postEvent(author, "kept"));
  await client`delete from nagi.registrations where did = ${author}`;

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    reconcileRepo(author, undefined, { signal: controller.signal }),
    { name: "AbortError" },
  );
  // 何も消さずに抜ける。続きは次の巡回が拾う。
  assert.equal(await indexed(postUri(author, "kept")), true);
});

// 絵文字（Bluemoji）の取り込みは、直近 NAGI_ACTIVITY_WINDOW 以内に投稿かリアクションをした
// Nagi ユーザーのものに限る（#426）。取り込み済みの絵文字は活動が無くても追従する。
const EMOJI = "blue.moji.collection.item";
const emojiUri = (author: string, rkey: string) => `at://${author}/${EMOJI}/${rkey}`;

const emojiEvent = (author: string, rkey: string, cid = `bafyemoji${run}${++seq}`) => ({
  did: author,
  time_us: Date.now() * 1000 + ++seq,
  commit: {
    operation: "create" as const,
    collection: EMOJI,
    rkey,
    cid,
    record: {
      $type: EMOJI,
      name: `:${rkey}:`,
      createdAt: new Date().toISOString(),
      fallbackText: "◌",
      formats: {
        $type: `${EMOJI}#formats_v0`,
        png_128: {
          $type: "blob",
          ref: { $link: "bafyemojiblob" },
          mimeType: "image/png",
          size: 100,
        },
      },
    },
  },
});

/** 登録とプロフィールがある Nagi ユーザー。活動（投稿・リアクション）はまだ無い。 */
async function nagiUser(name: string) {
  const author = did(name);
  await registerViewer(author, noReconcile);
  await client`insert into nagi.profiles (did, display_name, created_at)
    values (${author}, ${name}, now())`;
  return author;
}

async function emojiCid(uri: string) {
  const [row] = await client`select cid from nagi.emojis where uri = ${uri}`;
  return row?.cid as string | undefined;
}

test("登録しただけで活動の無い人の絵文字は取り込まない", { skip: !testUrl }, async () => {
  const author = await nagiUser("emojiidle");
  await applyMutation(emojiEvent(author, "idle"));
  assert.equal(await emojiCid(emojiUri(author, "idle")), undefined);
});

test("直近に投稿した人の絵文字は取り込む", { skip: !testUrl }, async () => {
  const author = await nagiUser("emojiposter");
  await applyMutation(postEvent(author, "recent"));
  await applyMutation(emojiEvent(author, "active"));
  assert.ok(await emojiCid(emojiUri(author, "active")));
});

test("直近にリアクションだけした人の絵文字も取り込む", { skip: !testUrl }, async () => {
  const author = await nagiUser("emojireactor");
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at)
    values (${`at://${author}/com.suibari.nagi.reaction/r${run}`}, 'reactioncid', ${author},
      ${postUri(BOT, `bot${run}`)}, '👍', '👍', now())`;
  await applyMutation(emojiEvent(author, "reacted"));
  assert.ok(await emojiCid(emojiUri(author, "reacted")));
});

test("活動が1ヶ月より前だけの人の絵文字は取り込まない", { skip: !testUrl }, async () => {
  const author = await nagiUser("emojistale");
  await applyMutation(postEvent(author, "old"));
  await client`update nagi.posts
    set indexed_at = now() - interval '2 months', record_created_at = now() - interval '2 months'
    where uri = ${postUri(author, "old")}`;
  await applyMutation(emojiEvent(author, "stale"));
  assert.equal(await emojiCid(emojiUri(author, "stale")), undefined);
});

test("取り込み済みの絵文字は、活動が無くなっても更新に追従する", { skip: !testUrl }, async () => {
  const author = await nagiUser("emojilapsed");
  await applyMutation(postEvent(author, "then"));
  await applyMutation(emojiEvent(author, "kept", `bafyemojikept1${run}`));
  assert.equal(await emojiCid(emojiUri(author, "kept")), `bafyemojikept1${run}`);

  await client`update nagi.posts
    set indexed_at = now() - interval '2 months', record_created_at = now() - interval '2 months'
    where did = ${author}`;
  const update = emojiEvent(author, "kept", `bafyemojikept2${run}`);
  await applyMutation({ ...update, commit: { ...update.commit, operation: "update" } });
  assert.equal(await emojiCid(emojiUri(author, "kept")), `bafyemojikept2${run}`);
});
