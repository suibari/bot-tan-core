import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { OMIKUJI_ITEMS, OMIKUJI_TITLES } from "@bsky-affirmative-bot/shared-configs";
import { validateRecord } from "../src/ingest/validateRecord.js";

// 本人の repo の com.suibari.nagi.omikuji に載せる紙の写し（#439）。
// 表示・照合は AppView の omikuji_draws が正本で、写しは形も中身も取り込みの可否に関わらない。

const base = { $type: NAGI.omikuji, year: 2027, slot: 5, createdAt: "2027-01-01T00:10:00.000Z" };
const paper = {
  title: "オラオラ大吉",
  items: [
    { key: "wish", labelJa: "願望", labelEn: "Wishes", commentJa: "かなうよ！", commentEn: "It comes true!" },
    { key: "love", labelJa: "恋愛", labelEn: "Love" },
    { key: "business", labelJa: "商売", labelEn: "Business" },
  ],
  commentJa: "ことしもよろしくね",
  commentEn: "Happy new year!",
};

test("紙の無い古い控えはこれまでどおり有効", () => {
  assert.equal(validateRecord(NAGI.omikuji, base), true);
});

test("紙の写しが付いた控えを受け付ける（解説がまだ無いものも）", () => {
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper }), true);
  const { commentJa: _ja, commentEn: _en, ...withoutComment } = paper;
  assert.equal(
    validateRecord(NAGI.omikuji, { ...base, ...withoutComment, items: withoutComment.items.map(({ key, labelJa, labelEn }) => ({ key, labelJa, labelEn })) }),
    true,
  );
});

test("写しの型が壊れていても控え全体は弾かない（弾くと照合が削除に流し、結び目が外れる）", () => {
  for (const broken of [
    { title: 123 },
    { items: "wish" },
    { items: [null, { key: 1 }] },
    { items: Array.from({ length: 50 }, () => ({ key: "wish" })) },
    { commentJa: { text: "x" } },
    { title: "あ".repeat(10_000) },
  ])
    assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, ...broken }), true, JSON.stringify(broken).slice(0, 80));
});

test("年・結び目・作成日時・$type の検証はこれまでどおり", () => {
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, year: 2026 }), false);
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, slot: -1 }), false);
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, slot: "5" }), false);
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, createdAt: "not a date" }), false);
  assert.equal(validateRecord(NAGI.omikuji, { ...base, ...paper, $type: NAGI.cardGet }), false);
});

test("lexicon の上限は実際の紙（タイトル・項目・解説の指示した長さ）を十分に収める", () => {
  const lexicon = JSON.parse(
    readFileSync(new URL("../../../packages/nagi-lexicon/lexicons/com/suibari/nagi/omikuji.json", import.meta.url), "utf8"),
  );
  const record = lexicon.defs.main.record;
  const item = lexicon.defs.item;
  // 紙のフィールドはすべて optional（古い控えを無効にしない）。
  assert.deepEqual(record.required, ["year", "slot", "createdAt"]);
  assert.deepEqual(item.required, ["key", "labelJa", "labelEn"]);
  const graphemes = (value: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)].length;
  const fits = (def: { maxLength: number; maxGraphemes: number }, value: string) =>
    graphemes(value) <= def.maxGraphemes && Buffer.byteLength(value) <= def.maxLength;
  for (const title of OMIKUJI_TITLES) assert.ok(fits(record.properties.title, title), title);
  for (const entry of OMIKUJI_ITEMS) {
    assert.ok(Buffer.byteLength(entry.key) <= item.properties.key.maxLength, entry.key);
    assert.ok(fits(item.properties.labelJa, entry.labelJa), entry.labelJa);
    assert.ok(fits(item.properties.labelEn, entry.labelEn), entry.labelEn);
  }
  // 紙は3項目（SEASON-10）。
  assert.equal(record.properties.items.maxLength, 3);
  // 解説の指示は 欄の一言 60字 / 120 chars、締め 120字 / 240 chars（generateNagiOmikuji.ts）。
  // 生成は長さを切り詰めないので、指示の2.5倍の余裕を持たせる。日本語は1文字3バイト、絵文字の書記素はもっと長い。
  assert.ok(item.properties.commentJa.maxGraphemes >= 60 * 2.5);
  assert.ok(item.properties.commentEn.maxGraphemes >= 120 * 2.5);
  assert.ok(record.properties.commentJa.maxGraphemes >= 120 * 2.5);
  assert.ok(record.properties.commentEn.maxGraphemes >= 240 * 2.5);
  for (const def of [item.properties.commentJa, item.properties.commentEn, record.properties.commentJa, record.properties.commentEn])
    assert.ok(def.maxLength >= def.maxGraphemes * 10);
});
