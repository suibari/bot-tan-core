import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import { cidForCbor } from "@atproto/common";

// Dedicated disposable database only; never run fixtures against the app database.
// スキーマは drizzle:push で作る（CI の "Apply schema for tests that require it"）。
const testUrl = process.env.NAGI_EMOJI_RECORD_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_record_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_emoji_record_test";
}
process.env.NAGI_BOT_DID = "did:plc:emojirecordbot";
// 退会処理が bot サーバーへ日記の掃除を頼む。テストでは到達しない宛先にして即失敗させる。
process.env.NAGI_BOT_SERVER_URL = "http://127.0.0.1:9";
process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS = "false";

const database = await import("@bsky-affirmative-bot/database");
const { client, db } = database;
const { NAGI, emojiExplanationRkey } = await import("@bsky-affirmative-bot/nagi-lexicon");
const publisher = await import("../src/ingest/emojiExplanationPublisher.js");
const records = await import("../src/services/emojiExplanationRecords.js");
const { getEmojiExplanations, publishableExplanation } = await import("../src/services/emojiExplanations.js");
const review = await import("../src/services/emojiExplanationReview.js");
const reports = await import("../src/services/emojiExplanationReports.js");
const { applyMutation } = await import("../src/ingest/applyMutation.js");
const { deleteAccountData } = await import("../src/services/deleteAccountData.js");
const { backfillDesiredExplanations, explanationWriteSet } = await import("../src/services/emojiExplanationSource.js");
const { eq } = await import("drizzle-orm");

const skip = testUrl ? false : "NAGI_EMOJI_RECORD_TEST_DATABASE_URL が未設定";

/** botたんの PDS のモック。putRecord は本物と同じく中身から cid を計算する。 */
class FakePds {
  records = new Map<string, { cid: string; value: any }>();
  puts: string[] = [];
  deletes: string[] = [];
  failNext = false;
  async putRecord(collection: string, rkey: string, record: object) {
    assert.equal(collection, NAGI.emojiExplanation);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("PDS is down");
    }
    const cid = (await cidForCbor(record)).toString();
    this.records.set(rkey, { cid, value: record });
    this.puts.push(rkey);
    return { uri: `at://${process.env.NAGI_BOT_DID}/${collection}/${rkey}`, cid };
  }
  async deleteRecord(collection: string, rkey: string) {
    assert.equal(collection, NAGI.emojiExplanation);
    this.records.delete(rkey);
    this.deletes.push(rkey);
  }
  async listAllRecords(collection: string) {
    return [...this.records].map(([rkey, { cid, value }]) => ({
      uri: `at://${process.env.NAGI_BOT_DID}/${collection}/${rkey}`,
      cid,
      value,
    }));
  }
}

let pds: FakePds;
const deps = () => ({ client: pds, sleep: async () => {} });
const sync = () => publisher.publishEmojiExplanations(deps());

beforeEach(async () => {
  publisher.resetEmojiExplanationPublisher();
  pds = new FakePds();
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.actors, nagi.emoji_explanation_records, nagi.emoji_explanation_history,
    nagi.emoji_explanation_reports, nagi.operator_actions`;
});
after(async () => {
  await client.end();
});

let seq = 0;
const INDEXED_AT = "2026-10-01T00:00:00.000Z";
async function emoji(
  opts: { did?: string; explained?: boolean; writtenAt?: string | null; labels?: string[] } = {},
): Promise<string> {
  const did = opts.did ?? "did:plc:alice";
  const name = `e${++seq}`;
  const uri = `at://${did}/blue.moji.collection.item/${name}`;
  const formats = { version: 1, asset: { kind: "bytes", value: Buffer.from("x").toString("base64"), mediaType: "image/png" } };
  const explained = opts.explained ?? true;
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     explanation_short_ja, explanation_short_en, explanation_long_ja, explanation_long_en, explanation_cid,
     explanation_written_at)
    values (${uri}, 'bafyimage1', ${did}, ${`:${name}:`}, ${JSON.stringify(formats)}::jsonb, false,
      ${opts.labels ?? []}, 'test-rule', ${INDEXED_AT}, ${INDEXED_AT},
      ${explained ? `${name}の短い解説` : null}, ${explained ? `${name} short` : null},
      ${explained ? `${name}の解説` : null}, ${explained ? `${name} explanation` : null},
      ${explained ? "bafyimage1" : null}, ${opts.writtenAt ?? null})`;
  // 公開している解説は「公開したい解説」にも写っている（#385 の起動時の写し）。調整ワーカーはこちらから作る。
  await backfillDesiredExplanations();
  return uri;
}
const rkey = (uri: string) => emojiExplanationRkey(uri);
const onPds = (uri: string) => pds.records.get(rkey(uri));
async function history(uri: string) {
  return client`select record_cid, short_ja, subject_cid, published_at, replaced_at, withdrawn_at
    from nagi.emoji_explanation_history where emoji_uri = ${uri} order by id`;
}
async function marks() {
  return client`select emoji_uri, rkey, record_cid from nagi.emoji_explanation_records order by emoji_uri`;
}

test("公開できる解説はレコードを作り、中身は設計どおり（根拠などを入れない）で、履歴に1行足す", { skip }, async () => {
  const uri = await emoji({ writtenAt: "2026-12-01T09:00:00.000Z" });
  assert.equal(await sync(), 1);
  const record = onPds(uri)!;
  const name = uri.split("/").at(-1)!;
  assert.deepEqual(record.value, {
    $type: "com.suibari.nagi.emojiExplanation",
    subject: { uri, cid: "bafyimage1" },
    short: { ja: `${name}の短い解説`, en: `${name} short` },
    long: { ja: `${name}の解説`, en: `${name} explanation` },
    createdAt: "2026-12-01T09:00:00.000Z",
  });
  assert.deepEqual([...await marks()], [{ emoji_uri: uri, rkey: rkey(uri), record_cid: record.cid }]);
  const rows = await history(uri);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.record_cid, record.cid);
  assert.equal(rows[0]!.subject_cid, "bafyimage1");
  // 2回目は何もしない（印とあるべき状態が同じ）。
  assert.equal(await sync(), 0);
  assert.equal(pds.puts.length, 1);
});

test("書いた時刻の無い既存の解説は、登録時刻（indexed_at）を createdAt にする", { skip }, async () => {
  const uri = await emoji({ writtenAt: null });
  await sync();
  assert.equal(onPds(uri)!.value.createdAt, INDEXED_AT);
});

test("解説の無い・判定が allow でない絵文字には作らない", { skip }, async () => {
  await emoji({ explained: false });
  await emoji({ labels: ["!reject"] });
  assert.equal(await sync(), 0);
  assert.equal(pds.records.size, 0);
});

test("確認待ちは作らず、承認したら生成した時刻（heldAt）で作る", { skip }, async () => {
  const uri = await emoji({ explained: false });
  await review.holdExplanation(uri, {
    cid: "bafyimage1",
    short: { ja: "止めた短い解説", en: "held short" },
    long: { ja: "止めた解説", en: "held long" },
    reasons: ["テスト"],
    sources: null as any,
  });
  assert.equal(await sync(), 0);
  const [{ held_at }] = await client`select explanation_review->>'heldAt' as held_at from nagi.emojis where uri = ${uri}`;
  assert.equal(await review.approveHeldExplanation(uri), "done");
  assert.equal(await sync(), 1);
  assert.equal(onPds(uri)!.value.createdAt, new Date(held_at).toISOString());
  assert.equal(onPds(uri)!.value.short.ja, "止めた短い解説");
});

test("取り下げはレコードを消し、公開の履歴の版に取り下げの印を付ける", { skip }, async () => {
  const uri = await emoji();
  await sync();
  assert.ok(onPds(uri));
  assert.equal(await reports.withdrawReportedExplanation(uri), "done");
  assert.equal(await sync(), 1);
  assert.equal(onPds(uri), undefined);
  assert.equal((await marks()).length, 0);
  const rows = await history(uri);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0]!.withdrawn_at, null);
});

test("作り直しは消してから書き直し、文が変われば cid が変わって履歴が増え、前の版に置き換わった時刻が入る", { skip }, async () => {
  const uri = await emoji();
  await sync();
  const first = onPds(uri)!.cid;
  assert.equal(await reports.regenerateReportedExplanation(uri), "done");
  await sync();
  assert.equal(onPds(uri), undefined);
  // 作り直しのワーカーが書いたことにする（ワーカーと同じ書き先。#385）。
  await db
    .update(database.nagiEmojis)
    .set(
      explanationWriteSet({
        short: { ja: "書き直した短い解説", en: "rewritten" },
        long: { ja: "書き直した解説", en: "rewritten long" },
        cid: "bafyimage1",
        writtenAt: new Date("2026-12-22T00:00:00Z"),
      }),
    )
    .where(eq(database.nagiEmojis.uri, uri));
  await sync();
  assert.notEqual(onPds(uri)!.cid, first);
  const rows = await history(uri);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0]!.replaced_at, null);
  assert.equal(rows[0]!.withdrawn_at, null, "作り直しだけなら取り下げの印は付けない");
  assert.equal(rows[1]!.replaced_at, null);
});

test("画像を差し替えたらすぐ消す", { skip }, async () => {
  const uri = await emoji();
  await sync();
  await client`update nagi.emojis set cid = 'bafyimage2' where uri = ${uri}`;
  await sync();
  assert.equal(onPds(uri), undefined);
});

test("判定が外れたら消し、allow に戻れば同じ cid で作り直して履歴は増やさない", { skip }, async () => {
  const uri = await emoji();
  await sync();
  const cid = onPds(uri)!.cid;
  await client`update nagi.emojis set moderation_labels = '{"nudity"}' where uri = ${uri}`;
  await sync();
  assert.equal(onPds(uri), undefined);
  await client`update nagi.emojis set moderation_labels = '{}' where uri = ${uri}`;
  await sync();
  assert.equal(onPds(uri)!.cid, cid);
  assert.equal((await history(uri)).length, 1);
});

test("作者が停止・凍結されたら API でも返さず、レコードも消す。戻れば同じ cid", { skip }, async () => {
  const uri = await emoji({ did: "did:plc:bob" });
  await sync();
  const cid = onPds(uri)!.cid;
  await client`insert into nagi.actors (did, handle, pds_url, status) values ('did:plc:bob', 'bob.test', 'https://pds.test', 'takendown')`;
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  await sync();
  assert.equal(onPds(uri), undefined);
  await client`update nagi.actors set status = 'active' where did = 'did:plc:bob'`;
  assert.equal((await getEmojiExplanations([uri])).explanations.length, 1);
  await sync();
  assert.equal(onPds(uri)!.cid, cid);
  assert.equal((await history(uri)).length, 1);
});

test("絵文字の削除の後も印は残り、レコードを消してから外す。履歴は消える", { skip }, async () => {
  const uri = await emoji();
  await sync();
  await applyMutation({
    did: "did:plc:alice",
    time_us: Date.now() * 1000,
    commit: { operation: "delete", collection: "blue.moji.collection.item", rkey: uri.split("/").at(-1) },
  });
  assert.equal((await marks()).length, 1);
  assert.equal((await history(uri)).length, 0);
  await sync();
  assert.equal(onPds(uri), undefined);
  assert.equal((await marks()).length, 0);
});

test("退会の後も印は残り、レコードを消してから外す", { skip }, async () => {
  const uri = await emoji({ did: "did:plc:carol" });
  const other = await emoji({ did: "did:plc:dave" });
  await sync();
  await deleteAccountData("did:plc:carol").catch(() => {});
  const [{ count }] = await client`select count(*)::int as count from nagi.emojis where did = 'did:plc:carol'`;
  assert.equal(count, 0);
  assert.equal((await history(uri)).length, 0);
  assert.equal((await history(other)).length, 1);
  await sync();
  assert.equal(onPds(uri), undefined);
  assert.ok(onPds(other));
  assert.deepEqual((await marks()).map((row) => row.emoji_uri), [other]);
});

test("PDS が落ちていたら印を変えず、次の tick で追いつく", { skip }, async () => {
  const uri = await emoji();
  pds.failNext = true;
  await assert.rejects(sync(), /PDS is down/);
  assert.equal((await marks()).length, 0);
  await sync();
  assert.ok(onPds(uri));
});

test("公開漏れの監視：あるべきでないレコードを警告して消し、無いものは書き直させる", { skip }, async () => {
  const kept = await emoji();
  const lost = await emoji();
  await sync();
  // 誰かが直に書いた・消し損ねたレコード（あるべき状態に無い）。
  pds.records.set("leakedleakedleakedleakedle", { cid: "bafyleak", value: {} });
  // 印はあるのに PDS から消えたレコード。
  pds.records.delete(rkey(lost));
  const warn = mock.method(console, "warn", () => {});
  try {
    const result = await publisher.auditEmojiExplanationRecords(deps());
    assert.equal(result.unexpected, 1);
    assert.equal(result.missing, 1);
    assert.equal(result.stale, 0);
    assert.deepEqual(result.deleted, ["leakedleakedleakedleakedle"]);
    assert.equal(warn.mock.callCount(), 1);
    const logged = JSON.stringify(warn.mock.calls[0]!.arguments);
    assert.match(logged, /\[WARN\]\[EMOJI_EXPLANATION_RECORD\]/);
    assert.doesNotMatch(logged, /did:plc|解説/, "ログに DID と本文を出さない");
  } finally {
    warn.mock.restore();
  }
  assert.equal(pds.records.has("leakedleakedleakedleakedle"), false);
  assert.deepEqual(publisher.emojiExplanationRecordStats().emojiExplanationRecords?.unexpected, 1);
  await sync();
  assert.ok(onPds(lost));
  assert.ok(onPds(kept));
});

test("停止したら次の1件の手前で抜ける", { skip }, async () => {
  await emoji();
  await emoji();
  let slept = 0;
  const done = await publisher.publishEmojiExplanations({
    client: pds,
    sleep: async () => {
      slept++;
      publisher.stopEmojiExplanationPublisher();
    },
  });
  assert.equal(done, 1);
  assert.equal(slept, 1);
});

test("日時は型付きの演算子で渡し、生成した SQL の params に Date が残らない", { skip }, async () => {
  const uri = await emoji();
  const queries: { sql: string; params: unknown[] }[] = [];
  // あるべき状態の問い合わせ（raw sql の coalesce を含む）と、履歴の更新を実ドライバ越しに通す。
  const desired = await records.desiredEmojiExplanations(db, [uri]);
  assert.ok(desired.get(uri)!.writtenAt instanceof Date);
  const query = db
    .select({ writtenAt: records.explanationWrittenAt })
    .from(database.nagiEmojis)
    .where(publishableExplanation);
  queries.push(query.toSQL());
  for (const { params } of queries) assert.ok(params.every((param) => !(param instanceof Date)));
  await db.transaction(async (tx) => {
    assert.equal(
      await records.appendExplanationHistory(tx, {
        emojiUri: uri,
        recordCid: "bafyrecord",
        subjectCid: "bafyimage1",
        short: { ja: "a", en: "a" },
        long: { ja: "b", en: "b" },
        now: new Date("2026-12-22T00:00:00Z"),
      }),
      true,
    );
    assert.equal(await records.markExplanationWithdrawn(tx, uri, "bafyrecord", new Date()), 1);
  });
});

test("pds（#385）：公開したい解説からレコードを作り、書いた直後に取り込んで公開する。履歴は取り込みが1行だけ足す", { skip }, async (t) => {
  const { config } = await import("../src/config.js");
  config.emojiExplanationSource = "pds";
  t.after(() => {
    config.emojiExplanationSource = "db";
  });
  const uri = await emoji({ explained: false });
  await db
    .update(database.nagiEmojis)
    .set(
      explanationWriteSet({
        short: { ja: "短い解説", en: "short" },
        long: { ja: "解説", en: "long" },
        cid: "bafyimage1",
        writtenAt: new Date("2026-12-22T00:00:00Z"),
      }),
    )
    .where(eq(database.nagiEmojis.uri, uri));
  // 公開の列は取り込みを待つ。
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);

  // ensurePdsRecord の代わりに、モックの PDS の今の状態をそのまま取り込む。
  const ensured: Array<[string, string | undefined]> = [];
  const ensure = async (key: string, cid?: string) => {
    ensured.push([key, cid]);
    const current = pds.records.get(key);
    await applyMutation({
      did: process.env.NAGI_BOT_DID,
      commit: current
        ? { operation: "update", collection: NAGI.emojiExplanation, rkey: key, cid: current.cid, record: current.value }
        : { operation: "delete", collection: NAGI.emojiExplanation, rkey: key },
    });
  };
  assert.equal(await publisher.publishEmojiExplanations({ ...deps(), ensure }), 1);
  const written = onPds(uri)!;
  assert.deepEqual(ensured, [[rkey(uri), written.cid]]);
  const [view] = (await getEmojiExplanations([uri])).explanations;
  assert.equal(view!.short.ja, "短い解説");
  assert.deepEqual(view!.record, { uri: `at://${process.env.NAGI_BOT_DID}/${NAGI.emojiExplanation}/${rkey(uri)}`, cid: written.cid });
  const rows = await history(uri);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.record_cid, written.cid);

  // 作り直しはその場で隠し、調整ワーカーがレコードを消して取り込む（cid は渡さない）。
  assert.equal(await reports.regenerateReportedExplanation(uri), "done");
  assert.deepEqual((await getEmojiExplanations([uri])).explanations, []);
  assert.equal(await publisher.publishEmojiExplanations({ ...deps(), ensure }), 1);
  assert.equal(onPds(uri), undefined);
  assert.deepEqual(ensured.at(-1), [rkey(uri), undefined]);
  assert.equal((await history(uri)).length, 1);
});

test("取り込みに失敗しても、調整ワーカーは書き込みを止めない（Jetstream と照合が後で拾う）", { skip }, async () => {
  const uri = await emoji();
  const ensure = async () => {
    throw new Error("PDS read failed");
  };
  assert.equal(await publisher.publishEmojiExplanations({ ...deps(), ensure }), 1);
  assert.ok(onPds(uri));
  assert.equal([...(await marks())].length, 1);
});
