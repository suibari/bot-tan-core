import assert from "node:assert/strict";
import { test } from "node:test";
import { FOREIGN_SCRIPT_IN_JA, buildNagiOmikujiPrompt, stripItemLabel } from "../src/ai/generateNagiOmikuji.js";

test("欄の見出しの重複を外す", () => {
  assert.equal(stripItemLabel("恋愛：想いが届くよ。", ["恋愛"]), "想いが届くよ。");
  assert.equal(stripItemLabel("Love: it blooms.", ["Love", "love"]), "it blooms.");
  assert.equal(stripItemLabel("想いが届くよ。", ["恋愛"]), "想いが届くよ。");
});

test("日本語の欄に別の文字体系が混ざったら弾く", () => {
  assert.equal(FOREIGN_SCRIPT_IN_JA.test("最高の результата が待ってるよ"), true);
  assert.equal(FOREIGN_SCRIPT_IN_JA.test("最高の結果が待ってるよ！"), false);
});

test("おみくじのプロンプトに利用者の情報を入れない（SEASON-10）", () => {
  const prompt = buildNagiOmikujiPrompt({ title: "よきかな大吉", items: ["wish", "love", "study"] });
  assert.match(prompt, /よきかな大吉/);
  assert.doesNotMatch(prompt, /ユーザ名|User Name|1年前/);
});
