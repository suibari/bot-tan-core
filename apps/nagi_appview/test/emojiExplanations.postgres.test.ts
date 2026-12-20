import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";

// Dedicated disposable database only; never run fixtures against the app database.
const testUrl = process.env.NAGI_EMOJI_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_emoji_test");
  process.env.DATABASE_URL = testUrl;
} else {
  process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_emoji_test";
}
process.env.OLLAMA_BASE_URL = "http://ollama.test/v1";
process.env.OLLAMA_MODEL = "test-model";
const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig } = await import("drizzle-orm/pg-core");
const { getEmojiExplanations, getEmojiGuide, parseGuideLimit } = await import(
  "../src/services/emojiExplanations.js"
);
const { EMOJI_REJECTED_LABEL } = await import("../src/services/emoji.js");
const { explainPendingEmojis } = await import("../src/ingest/emojiExplainWorker.js");

const GOOD = {
  ja: "うれしい気持ちを伝えたいときに使う絵文字だよ。わたしもいっしょに喜んじゃう！",
  en: '"Ureshii" means "happy." Use it when something makes you smile. I\'m so happy with you!',
};
/** Ollama の呼び出しを記録し、決まった解説を返す。 */
let ollamaPrompts: string[] = [];
const fetchMock = mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
  assert.equal(url, "http://ollama.test/api/chat");
  const body = JSON.parse(String(init.body));
  ollamaPrompts.push(body.messages.at(-1).content);
  return Response.json({ message: { content: JSON.stringify(GOOD) } });
});

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of [database.nagiEmojis, database.nagiOperatorActions]) {
    const { schema = "public", name, columns } = getTableConfig(table);
    const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)}`);
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((column) => `${quote(column.name)} ${column.getSQLType()}${column.primary ? " primary key" : ""}`)
        .join(", ")})`,
    );
  }
});
beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.emojis, nagi.operator_actions`;
  ollamaPrompts = [];
});
after(async () => {
  fetchMock.mock.restore();
  await client.end();
});

let seq = 0;
async function emoji(
  name: string,
  opts: {
    did?: string;
    adultOnly?: boolean;
    /** null は判定待ち。既定は判定済み（allow）。 */
    moderationVersion?: string | null;
    moderationLabels?: string[];
    /** 既定は今の画像について読み取り済み。 */
    searchTextCid?: string | null;
    explanation?: { cid?: string };
    indexedAt?: string;
  } = {},
) {
  const did = opts.did ?? "did:plc:alice";
  const uri = `at://${did}/blue.moji.collection.item/${name}-${++seq}`;
  // 資産は bytes にして、ワーカーが PDS へ取りに行かないようにする（壊れた画像なので名前と読み取りだけで書く）。
  const formats = { version: 1, asset: { kind: "bytes", value: Buffer.from("x").toString("base64"), mediaType: "image/png" } };
  await client`insert into nagi.emojis
    (uri, cid, did, name, formats, adult_only, moderation_labels, moderation_version, created_at, indexed_at,
     search_text, search_text_cid, explanation_ja, explanation_en, explanation_cid)
    values (${uri}, 'cid', ${did}, ${`:${name}:`}, ${JSON.stringify(formats)}::jsonb, ${opts.adultOnly ?? false},
      ${opts.moderationLabels ?? []},
      ${opts.moderationVersion === undefined ? "test-rule" : opts.moderationVersion},
      '2026-10-01T00:00:00Z', ${opts.indexedAt ?? "2026-10-01T00:00:00Z"},
      ${"うれしい\n笑顔の猫\n喜び"}, ${opts.searchTextCid === undefined ? "cid" : opts.searchTextCid},
      ${opts.explanation ? `${name}の解説` : null}, ${opts.explanation ? `${name} explanation` : null},
      ${opts.explanation ? (opts.explanation.cid ?? "cid") : null})`;
  return uri;
}

test("解説は判定 allow で、今の画像について書いた絵文字だけ返す（API-17・API-19）", { skip: !testUrl }, async () => {
  const allow = await emoji("allow", { explanation: {} });
  const noExplanation = await emoji("plain");
  const stale = await emoji("stale", { explanation: { cid: "old-cid" } });
  const pending = await emoji("pending", { moderationVersion: null, explanation: {} });
  const legacy = await emoji("legacy", { moderationVersion: "legacy", explanation: {} });
  const labeled = await emoji("labeled", { moderationLabels: ["sexual"], explanation: {} });
  const rejected = await emoji("rejected", { moderationLabels: [EMOJI_REJECTED_LABEL], explanation: {} });
  const adult = await emoji("adult", { adultOnly: true, explanation: {} });
  const hidden = await emoji("hidden", { explanation: {} });
  const hiddenAuthor = await emoji("byhidden", { did: "did:plc:hidden", explanation: {} });
  await client`insert into nagi.operator_actions (target_type, target_key) values
    ('emoji', ${hidden}), ('emoji_author', 'did:plc:hidden')`;

  const { explanations } = await getEmojiExplanations([
    allow,
    noExplanation,
    stale,
    pending,
    legacy,
    labeled,
    rejected,
    adult,
    hidden,
    hiddenAuthor,
  ]);
  assert.deepEqual(explanations, [{ uri: allow, ja: "allowの解説", en: "allow explanation" }]);
});

test("解説の照会は Bluemoji の URI を1〜50件だけ受け付ける", { skip: !testUrl }, async () => {
  await assert.rejects(getEmojiExplanations([]), /1-50/);
  await assert.rejects(
    getEmojiExplanations(Array.from({ length: 51 }, (_, i) => `at://did:plc:a/blue.moji.collection.item/${i}`)),
    /1-50/,
  );
  await assert.rejects(getEmojiExplanations(["at://did:plc:a/app.bsky.feed.post/1"]), /Invalid/);
});

test("えもじずかんは allow だけを、解説ありを先に無作為で返し、回数や順位を持たない（#481）", { skip: !testUrl }, async () => {
  const explained = [];
  for (let i = 0; i < 4; i++) explained.push(await emoji(`ex${i}`, { explanation: {} }));
  const plain = await emoji("plain");
  await emoji("pending", { moderationVersion: null, explanation: {} });
  await emoji("labeled", { moderationLabels: ["sexual"], explanation: {} });
  const hidden = await emoji("hidden", { explanation: {} });
  await client`insert into nagi.operator_actions (target_type, target_key) values ('emoji', ${hidden})`;

  const all = await getEmojiGuide(30);
  assert.deepEqual(
    all.emojis.map((item) => item.emoji.uri).sort(),
    [...explained, plain].sort(),
  );
  // 解説のある絵文字が先、足りない分を解説なしで埋める。
  assert.deepEqual(
    all.emojis.map((item) => Boolean(item.explanation)),
    [true, true, true, true, false],
  );
  for (const item of all.emojis) {
    assert.deepEqual(Object.keys(item).sort(), item.explanation ? ["emoji", "explanation"] : ["emoji"]);
    assert.equal("count" in item.emoji, false);
  }
  const few = await getEmojiGuide(2);
  assert.equal(few.emojis.length, 2);
  assert.ok(few.emojis.every((item) => item.explanation));

  // 無作為に選ぶ（何度か引けば並びが変わる）。
  const orders = new Set<string>();
  for (let i = 0; i < 20; i++)
    orders.add((await getEmojiGuide(4)).emojis.map((item) => item.emoji.uri).join(","));
  assert.ok(orders.size > 1);
});

test("ずかんの件数は既定30・上限60", () => {
  assert.equal(parseGuideLimit(undefined), 30);
  assert.equal(parseGuideLimit("12"), 12);
  for (const bad of ["0", "61", "abc", "1.5"]) assert.throws(() => parseGuideLimit(bad), /1-60/);
});

test("ワーカーは allow で読み取り済みの絵文字にだけ解説を書く", { skip: !testUrl }, async () => {
  const fresh = await emoji("fresh", { indexedAt: "2026-12-01T00:00:00Z" });
  const replaced = await emoji("replaced", { explanation: { cid: "old-cid" } });
  await emoji("done", { explanation: {} });
  await emoji("uncaptioned", { searchTextCid: null });
  await emoji("pending", { moderationVersion: null });
  await emoji("labeled", { moderationLabels: ["sexual"] });
  await emoji("adult", { adultOnly: true });
  const hidden = await emoji("hidden");
  await client`insert into nagi.operator_actions (target_type, target_key) values ('emoji', ${hidden})`;

  assert.equal(await explainPendingEmojis(), 2);
  const rows = await client`select uri, explanation_ja, explanation_en, explanation_cid
    from nagi.emojis where explanation_cid = cid and explanation_ja = ${GOOD.ja} order by uri`;
  assert.deepEqual(rows.map((row) => row.uri).sort(), [fresh, replaced].sort());
  assert.equal(ollamaPrompts.length, 2);
  // 読み取り（search_text）を材料に渡す。
  assert.match(ollamaPrompts[0], /画像の文字: うれしい\n絵柄: 笑顔の猫\n連想語: 喜び/);
  assert.equal(await explainPendingEmojis(), 0);
});
