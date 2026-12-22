import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const BOT = "did:plc:bottanwritetest";
process.env.NAGI_BOT_DID = BOT;
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";

const { NAGI, NAGI_INGEST_COLLECTIONS } = await import("@bsky-affirmative-bot/nagi-lexicon");
const { validateRecord } = await import("../src/ingest/validateRecord.js");
const { isReconcilableCollection } = await import("../src/ingest/reconcileRepo.js");

const SRC = new URL("../src/", import.meta.url).pathname;
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });

/**
 * 公開の列（解説の文）を書いてよいのは、書き先を切り替える1か所と、botたんのレコードの取り込みだけ（#385）。
 * ほかの経路が直に書くと、正本が pds のときに正本が二つになる。読み出しの `shortJa: nagiEmojis.explanationShortJa`
 * や、列を外すための分割代入（`explanationShortJa: _x`）は書き込みではないので数えない。
 */
test("公開の解説の列を書くのは emojiExplanationSource.ts と emojiExplanationIngest.ts だけ", () => {
  const allowed = new Set(["services/emojiExplanationSource.ts", "ingest/emojiExplanationIngest.ts"]);
  const write = /\bexplanation(?:Short|Long)(?:Ja|En)\s*:(?!\s*(?:nagiEmojis\.|_))/;
  const offenders = files(SRC)
    .map((path) => relative(SRC, path))
    .filter((path) => !allowed.has(path) && write.test(readFileSync(join(SRC, path), "utf8")));
  assert.deepEqual(offenders, []);
});

const valid = {
  $type: NAGI.emojiExplanation,
  subject: { uri: "at://did:plc:alice/blue.moji.collection.item/abc", cid: "bafy" },
  short: { ja: "うれしい気持ち", en: "Feeling happy" },
  long: { ja: "うれしい気持ちを表すよ", en: "It shows you are happy." },
  createdAt: "2026-12-01T00:00:00.000Z",
};

test("解説レコードの形：subject は絵文字への strongRef、日英は上限まで、createdAt は日時", () => {
  assert.equal(validateRecord(NAGI.emojiExplanation, valid), true);
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, short: { ja: "あ".repeat(100), en: "a".repeat(260) } }), true);
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, short: { ja: "あ".repeat(101), en: "a" } }), false);
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, long: { ja: "あ", en: "a".repeat(401) } }), false);
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, long: { ja: " ", en: "a" } }), false);
  assert.equal(
    validateRecord(NAGI.emojiExplanation, { ...valid, subject: { uri: "at://did:plc:alice/com.suibari.nagi.post/abc", cid: "bafy" } }),
    false,
  );
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, subject: { uri: valid.subject.uri } }), false);
  assert.equal(validateRecord(NAGI.emojiExplanation, { ...valid, createdAt: "yesterday" }), false);
});

test("解説レコードは Jetstream で購読し、照合は botたんのリポジトリだけで行う", () => {
  assert.ok((NAGI_INGEST_COLLECTIONS as readonly string[]).includes(NAGI.emojiExplanation));
  assert.equal(isReconcilableCollection(BOT, NAGI.emojiExplanation), true);
  assert.equal(isReconcilableCollection("did:plc:alice", NAGI.emojiExplanation), false);
});
