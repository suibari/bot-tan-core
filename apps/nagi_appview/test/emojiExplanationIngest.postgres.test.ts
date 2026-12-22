import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_EMOJI_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_emoji_test";
}
const BOT = "did:plc:bottanexplaintest";
process.env.NAGI_BOT_DID = BOT;
process.env.NAGI_EMOJI_EXPLANATION_SOURCE = "db";
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "false";

const database = await import("@bsky-affirmative-bot/database");
const { client, db, nagiEmojis } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { eq } = await import("drizzle-orm");
const { NAGI, emojiExplanationRkey } = await import("@bsky-affirmative-bot/nagi-lexicon");
const { config } = await import("../src/config.js");
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { getEmojiExplanations } = await import("../src/services/emojiExplanations.js");
const { approveHeldExplanation } = await import("../src/services/emojiExplanationReview.js");
const { withdrawReportedExplanation, regenerateReportedExplanation } = await import(
  "../src/services/emojiExplanationReports.js"
);
const { backfillDesiredExplanations, explanationWriteSet } = await import(
  "../src/services/emojiExplanationSource.js"
);

type Text = { ja: string; en: string };
const V1 = { short: { ja: "うれしい気持ち", en: "Feeling happy" }, long: { ja: "うれしい気持ちを表すよ", en: "It shows you are happy." } };
const V2 = { short: { ja: "よろこび", en: "Joy" }, long: { ja: "よろこびを表すよ", en: "It shows joy." } };

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
  for (const table of [database.nagiEmojis, database.nagiOperatorActions, database.nagiEmojiExplanationHistory, database.nagiRegistrations, database.nagiActors]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((column) => `${quote(column.name)} ${column.getSQLType()}${column.primary ? " primary key" : ""}`)
        .join(", ")})`,
    );
  }
  await client.unsafe(`drop table if exists nagi.emoji_explanation_reports`);
  for (const file of ["0124_nagi_emoji_explanation_reports.sql", "0125_nagi_emoji_explanation_report_hint.sql"]) {
    const migration = readFileSync(new URL(`../../../packages/database/drizzle/${file}`, import.meta.url), "utf8");
    for (const statement of migration.split("--> statement-breakpoint")) await client.unsafe(statement);
  }
});
beforeEach(async () => {
  config.emojiExplanationSource = "pds";
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.operator_actions, nagi.emoji_explanation_history, nagi.emoji_explanation_reports, nagi.registrations, nagi.actors`;
});
afterEach(() => {
  config.emojiExplanationSource = "db";
});
after(async () => {
  await client.end();
});

let seq = 0;
/** 判定 allow の絵文字。desired / published で公開したい解説・公開の列を入れる。 */
async function emoji(
  opts: {
    cid?: string;
    moderationLabels?: string[];
    desired?: typeof V1 & { cid?: string };
    published?: typeof V1 & { cid?: string };
    review?: unknown;
  } = {},
) {
  const uri = `at://did:plc:alice/blue.moji.collection.item/e${++seq}`;
  const formats = { version: 1, asset: { kind: "bytes", value: Buffer.from("x").toString("base64"), mediaType: "image/png" } };
  const cid = opts.cid ?? "cid";
  const d = opts.desired;
  const p = opts.published;
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     explanation_searches, explanation_review,
     desired_short_ja, desired_short_en, desired_long_ja, desired_long_en, desired_cid, desired_written_at,
     explanation_short_ja, explanation_short_en, explanation_long_ja, explanation_long_en, explanation_cid)
    values (${uri}, ${cid}, 'did:plc:alice', ${`:e${seq}:`}, ${JSON.stringify(formats)}::jsonb, false,
      ${opts.moderationLabels ?? []}, 'test-rule', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 0,
      ${opts.review === undefined ? null : JSON.stringify(opts.review)}::jsonb,
      ${d?.short.ja ?? null}, ${d?.short.en ?? null}, ${d?.long.ja ?? null}, ${d?.long.en ?? null},
      ${d ? (d.cid ?? cid) : null}, ${d ? "2026-12-01T00:00:00Z" : null},
      ${p?.short.ja ?? null}, ${p?.short.en ?? null}, ${p?.long.ja ?? null}, ${p?.long.en ?? null},
      ${p ? (p.cid ?? cid) : null})`;
  return uri;
}

const recordUri = (emojiUri: string, did = BOT) => `at://${did}/${NAGI.emojiExplanation}/${emojiExplanationRkey(emojiUri)}`;

/** botたんの解説レコードを取り込む（Jetstream・ensurePdsRecord・照合と同じ applyMutation）。 */
async function ingest(
  emojiUri: string,
  version: { short: Text; long: Text },
  opts: { subjectCid?: string; recordCid?: string; did?: string; rkey?: string } = {},
) {
  const did = opts.did ?? BOT;
  await applyMutation({
    did,
    commit: {
      operation: "update",
      collection: NAGI.emojiExplanation,
      rkey: opts.rkey ?? emojiExplanationRkey(emojiUri),
      cid: opts.recordCid ?? `rec-${version.short.ja}`,
      record: {
        $type: NAGI.emojiExplanation,
        subject: { uri: emojiUri, cid: opts.subjectCid ?? "cid" },
        short: version.short,
        long: version.long,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    },
  });
}
const ingestDelete = (emojiUri: string) =>
  applyMutation({
    did: BOT,
    commit: { operation: "delete", collection: NAGI.emojiExplanation, rkey: emojiExplanationRkey(emojiUri) },
  });

const view = (uri: string, version: typeof V1, record?: { uri: string; cid: string }) => ({
  uri,
  ...(record ? { record } : {}),
  ...version,
});
const history = async (uri: string) =>
  [...(await client`select record_cid, replaced_at is not null as replaced from nagi.emoji_explanation_history
    where emoji_uri = ${uri} order by published_at, id`)];

test("pds: 公開したい解説と同じレコードを取り込むと公開し、出典の uri・cid を返して履歴に1行足す", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [
    view(uri, V1, { uri: recordUri(uri), cid: "rec1" }),
  ]);
  assert.deepEqual(await history(uri), [{ record_cid: "rec1", replaced: false }]);
});

test("botたん以外のリポジトリの解説レコードは捨てる", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  // Nagi の利用者でも、botたんでなければ取り込まない。
  await client`insert into nagi.registrations (did, registered_at, terms_version) values ('did:plc:mallory', now(), 'test')`;
  await ingest(uri, V1, { did: "did:plc:mallory" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  assert.equal((await history(uri)).length, 0);
});

test("rkey が subject の絵文字から決まる値と違うレコードは取り込まない", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  await ingest(uri, V1, { rkey: "aaaaaaaaaaaaaaaaaaaaaaaaaa" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
});

test("subject.cid が古いレコードと、判定が allow でない絵文字のレコードは公開の列に入れない", { skip: !testUrl }, async () => {
  const stale = await emoji({ cid: "new-cid", desired: { ...V1, cid: "old-cid" } });
  await ingest(stale, V1, { subjectCid: "old-cid" });
  const labeled = await emoji({ moderationLabels: ["sexual"], desired: V1 });
  await ingest(labeled, V1);
  const rows = await client`select explanation_short_ja, explanation_record_uri from nagi.emojis where uri in ${client([stale, labeled])}`;
  assert.deepEqual(rows.map((row) => [row.explanation_short_ja, row.explanation_record_uri]), [[null, null], [null, null]]);
});

test("公開の元のレコードが古い画像についてに書き換わったら、公開の列を空にする", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  await ingest(uri, V1);
  await client`update nagi.emojis set cid = 'new-cid' where uri = ${uri}`;
  await ingest(uri, V1, { subjectCid: "cid" });
  const [row] = await client`select explanation_short_ja, explanation_record_uri from nagi.emojis where uri = ${uri}`;
  assert.deepEqual([row!.explanation_short_ja, row!.explanation_record_uri], [null, null]);
});

test("削除で公開の列が空になり、同じ cid に戻っただけでは履歴が増えず、文が変われば増える", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  await ingest(uri, V1, { recordCid: "rec1" });
  await ingestDelete(uri);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  const [cleared] = await client`select explanation_short_ja, explanation_cid, explanation_record_uri, desired_cid from nagi.emojis where uri = ${uri}`;
  assert.deepEqual({ ...cleared }, { explanation_short_ja: null, explanation_cid: null, explanation_record_uri: null, desired_cid: "cid" });

  // 判定の一時的な変更などで消えて、同じ中身で書き直された。
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1, { uri: recordUri(uri), cid: "rec1" })]);
  assert.deepEqual(await history(uri), [{ record_cid: "rec1", replaced: false }]);

  // 作り直しで文が変わった。
  await db.update(nagiEmojis).set(explanationWriteSet({ ...V2, cid: "cid", writtenAt: new Date() })).where(eq(nagiEmojis.uri, uri));
  await ingest(uri, V2, { recordCid: "rec2" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V2, { uri: recordUri(uri), cid: "rec2" })]);
  assert.deepEqual(await history(uri), [
    { record_cid: "rec1", replaced: true },
    { record_cid: "rec2", replaced: false },
  ]);
});

test("取り下げ・作り直しはその場で隠し、遅れて届いた古いレコードで蘇らない", { skip: !testUrl }, async () => {
  const withdrawn = await emoji({ desired: V1 });
  await ingest(withdrawn, V1);
  assert.equal(await withdrawReportedExplanation(withdrawn), "done");
  // PDS の削除の取り込みを待たずに、もう返さない。
  assert.deepEqual((await getEmojiExplanations([withdrawn])).explanations, []);
  await ingest(withdrawn, V1);
  assert.deepEqual((await getEmojiExplanations([withdrawn])).explanations, []);

  const regenerating = await emoji({ desired: V1 });
  await ingest(regenerating, V1);
  assert.equal(await regenerateReportedExplanation(regenerating), "done");
  await ingest(regenerating, V1);
  assert.deepEqual((await getEmojiExplanations([regenerating])).explanations, []);
  const [row] = await client`select desired_cid, explanation_cid from nagi.emojis where uri = ${regenerating}`;
  assert.deepEqual({ ...row }, { desired_cid: null, explanation_cid: null });
});

test("公開したい解説と違う中身のレコードは公開しない", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V2 });
  await ingest(uri, V1);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
});

test("DB を失って公開したい解説も運営の記録も無いときは、PDS のレコードから作り直す", { skip: !testUrl }, async () => {
  const uri = await emoji();
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1, { uri: recordUri(uri), cid: "rec1" })]);
  const [row] = await client`select desired_short_ja, desired_cid, desired_written_at is not null as written from nagi.emojis where uri = ${uri}`;
  assert.deepEqual({ ...row }, { desired_short_ja: V1.short.ja, desired_cid: "cid", written: true });
});

test("確認待ちの承認は、pds では公開の列を書かず、取り込んで初めて返す", { skip: !testUrl }, async () => {
  const review = { status: "pending", cid: "cid", ...V1, reasons: ["x"], heldAt: "2026-11-30T00:00:00.000Z" };
  const uri = await emoji({ review });
  assert.equal(await approveHeldExplanation(uri), "done");
  const [row] = await client`select explanation_short_ja, desired_short_ja, desired_written_at from nagi.emojis where uri = ${uri}`;
  assert.equal(row!.explanation_short_ja, null);
  assert.equal(row!.desired_short_ja, V1.short.ja);
  // 書いた時刻は承認した時刻ではなく、生成した時刻。
  assert.equal(new Date(row!.desired_written_at).toISOString(), "2026-11-30T00:00:00.000Z");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1, { uri: recordUri(uri), cid: "rec1" })]);
});

test("db では承認で公開の列にも書き、取り込みは公開の列を書かず、同じ中身のレコードだけを出典として覚える", { skip: !testUrl }, async () => {
  config.emojiExplanationSource = "db";
  const review = { status: "pending", cid: "cid", ...V1, reasons: ["x"], heldAt: "2026-11-30T00:00:00.000Z" };
  const uri = await emoji({ review });
  assert.equal(await approveHeldExplanation(uri), "done");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1)]);

  // 中身の違うレコードは公開の列を書き換えず、出典にもしない。
  await ingest(uri, V2, { recordCid: "rec2" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1)]);
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1, { uri: recordUri(uri), cid: "rec1" })]);
  // 段階1では履歴は調整ワーカーが足すので、取り込みでは足さない。
  assert.equal((await history(uri)).length, 0);

  // 削除は出典を外すだけで、DB が正本なので公開の列は残す。
  await ingestDelete(uri);
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, [view(uri, V1)]);
});

test("db と pds を行き来しても、データを移さずに同じ結果を返す", { skip: !testUrl }, async () => {
  config.emojiExplanationSource = "db";
  const uri = await emoji();
  await db.update(nagiEmojis).set(explanationWriteSet({ ...V1, cid: "cid", writtenAt: new Date() })).where(eq(nagiEmojis.uri, uri));
  await ingest(uri, V1, { recordCid: "rec1" });
  const expected = [view(uri, V1, { uri: recordUri(uri), cid: "rec1" })];
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, expected);
  config.emojiExplanationSource = "pds";
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, expected);
  // 照合で同じレコードが届き直しても変わらない。
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, expected);
  config.emojiExplanationSource = "db";
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, expected);
});

test("公開している解説を公開したい解説へ写す。何度呼んでも同じで、取り下げたものは写さない", { skip: !testUrl }, async () => {
  const published = await emoji({ published: V1 });
  const both = await emoji({ desired: V2, published: V1 });
  const none = await emoji();
  assert.equal(await backfillDesiredExplanations(), 1);
  assert.equal(await backfillDesiredExplanations(), 0);
  const rows = await client`select uri, desired_short_ja, desired_cid, desired_written_at from nagi.emojis order by uri`;
  const byUri = new Map(rows.map((row) => [row.uri, row]));
  assert.equal(byUri.get(published)!.desired_short_ja, V1.short.ja);
  assert.equal(byUri.get(published)!.desired_cid, "cid");
  // 書いた時刻が無い既存の解説は、登録時刻にする。
  assert.equal(new Date(byUri.get(published)!.desired_written_at).toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(byUri.get(both)!.desired_short_ja, V2.short.ja);
  assert.equal(byUri.get(none)!.desired_cid, null);
});

test("書き込みの日時は型付きの列で渡し、params に Date を残さない", () => {
  for (const source of ["db", "pds"] as const) {
    config.emojiExplanationSource = source;
    const query = db
      .update(nagiEmojis)
      .set(explanationWriteSet({ ...V1, cid: "cid", writtenAt: new Date("2026-12-01T00:00:00Z") }))
      .where(eq(nagiEmojis.uri, "at://x/blue.moji.collection.item/y"))
      .toSQL();
    assert.equal(query.params.some((param) => param instanceof Date), false, source);
    assert.ok(query.params.includes("2026-12-01T00:00:00.000Z"), source);
  }
});

test("pds: 取り込んで公開の文が変わったときだけ、埋め込みの版を古くする（#380）", { skip: !testUrl }, async () => {
  const uri = await emoji({ desired: V1 });
  const version = async () => {
    const [row] = await client`select embedding_version from nagi.emojis where uri = ${uri}`;
    return row!.embedding_version;
  };
  const current = () => client`update nagi.emojis set embedding_version = 2 where uri = ${uri}`;

  // 公開の列に初めて文が入る。
  await current();
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.equal(await version(), null);

  // 同じ文の取り込み直しでは公開の文は変わらない。
  await current();
  await ingest(uri, V1, { recordCid: "rec1" });
  assert.equal(await version(), 2);

  // 公開したい解説だけを書いても、公開の列はまだ変わらない。
  await db.update(nagiEmojis).set(explanationWriteSet({ ...V2, cid: "cid", writtenAt: new Date() })).where(eq(nagiEmojis.uri, uri));
  assert.equal(await version(), 2);

  // 取り込んで公開の文が変わったら作り直させる。
  await ingest(uri, V2, { recordCid: "rec2" });
  assert.equal(await version(), null);

  // 削除で公開の列が空になっても作り直させる。
  await current();
  await ingestDelete(uri);
  assert.equal(await version(), null);
});
