import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { feedbackHint } from "../src/ai/emojiFeedback.js";
import {
  buildEmojiExplainMessages,
  buildShortExplainMessages,
  type EmojiOrigin,
} from "../src/ai/explainEmoji.js";

/** 検証関数の return に書かれた理由を全部拾う。`${lang}` は en、ほかの埋め込みは数字の 9 にする。 */
function problemsOf(file: string, names: readonly string[]): Map<string, string[]> {
  const source = ts.createSourceFile(file, readFileSync(new URL(file, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const found = new Map<string, string[]>();
  const texts = (node: ts.Expression): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue), ...texts(node.whenFalse)];
    if (ts.isParenthesizedExpression(node)) return texts(node.expression);
    if (ts.isTemplateExpression(node))
      return [
        node.head.text +
          node.templateSpans
            .map((span) => (/lang$/.test(span.expression.getText()) ? "en" : "9") + span.literal.text)
            .join(""),
      ];
    assert.equal(node.getText(), "undefined", "理由は return に直に書く（テストが拾えなくなる）");
    return [];
  };
  const visit = (node: ts.Node, list?: string[]) => {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? "")) {
      const own: string[] = [];
      found.set(node.name!.text, own);
      ts.forEachChild(node, (child) => visit(child, own));
      return;
    }
    // 中のコールバックの return は理由ではない。
    if (list && ts.isFunctionLike(node)) return;
    if (list && ts.isReturnStatement(node) && node.expression) list.push(...texts(node.expression));
    ts.forEachChild(node, (child) => visit(child, list));
  };
  visit(source);
  return found;
}

test("検証関数が返す理由のすべてに、書き直しの指示がある", () => {
  const counts = { explanationProblem: 15, shortCommentProblem: 2, originProblem: 7, unsupportedNameProblem: 2, descriptionProblem: 2, appearanceProblem: 1 };
  const all = new Map([
    ...problemsOf("../src/ai/explainEmoji.ts", Object.keys(counts)),
    ...problemsOf("../src/ai/emojiAppearance.ts", Object.keys(counts)),
  ]);
  for (const [name, count] of Object.entries(counts)) {
    const problems = all.get(name) ?? [];
    // 数が変わったら、下の代表例と emojiFeedback.ts も見直す。
    assert.equal(problems.length, count, `${name}: ${problems.join(" | ")}`);
    for (const problem of problems) assert.notEqual(feedbackHint(problem), "", `${name}: ${problem}`);
  }
  assert.notEqual(feedbackHint("not JSON"), "");
  assert.equal(feedbackHint("知らない理由"), "");
});

test("書き直しの指示は、何をどう直すかを理由ごとに言う", () => {
  const cases: [string, RegExp][] = [
    ["ja が120字で長い。110字以内に縮める（ひとことを削る。元ネタは残す）", /消す/],
    ["ja が10字で短い。30字以上にする", /具体例.*足す/],
    ["en is 400 characters, too long. Keep it under 330 (…)", /en は.*削って/],
    ["en is 30 characters, too short. Make it at least 60", /en に.*足す/],
    ['en is not English: Japanese text "鋼の戦記"', /en から日本語の「鋼の戦記」を消し/],
    ["ja uses keigo (ですね)", /「ですね」のような敬語.*「〜だよ」/],
    ["ja has an emoji", /^ja から絵文字記号/],
    ["en has a link or mention", /^en から URL/],
    ["mentions unverified title 『鋼の戦記』", /^『鋼の戦記』は裏の取れた題名ではない/],
    ["mentions unverified name Yu-Gi-Oh, GX", /「Yu-Gi-Oh, GX」は裏が取れていない/],
    ["ja mentions セト・カイバ, which is not in the search results", /「セト・カイバ」.*ja から消し/],
    ["en mentions Golem, which is not a verified name", /en から「Golem」を消し/],
    ["ja claims an origin that the search could not confirm", /「由来」.*消し/],
    ["ja must name the origin work 『A』 or 『B』", /ja の最初の文に、作品名 『A』 か 『B』/],
    ["en must name the origin work Yu-Gi-Oh!", /en の最初の文に、英語の題名 Yu-Gi-Oh!/],
    ["ja must name 城之内 as the origin", /城之内 の言葉・場面だと書く/],
    ["ja must explain the origin first, not only restate the name or the usage", /「説明」か「種類」/],
    ["en asserts the look of the picture (this cute cat)", /「this cute cat」をやめる/],
  ];
  for (const [problem, expected] of cases) assert.match(feedbackHint(problem), expected, problem);
});

test("書き直しの指示は、長い版と短い版の両方のプロンプトに入る", async () => {
  const origin: EmojiOrigin = {
    hasOrigin: false, summaryJa: "", summaryEn: "", kindJa: "", kindEn: "", works: [], people: [], rejected: [],
  };
  const problem = "ja uses keigo (ですね)";
  const long = await buildEmojiExplainMessages({ name: ":x:" }, origin, problem);
  const short = buildShortExplainMessages({ ja: "あ", en: "a" }, origin, problem);
  for (const messages of [long, short])
    assert.ok(messages.at(-1)!.content.includes(`前回の出力の問題: ${problem}。${feedbackHint(problem)}`));
});
