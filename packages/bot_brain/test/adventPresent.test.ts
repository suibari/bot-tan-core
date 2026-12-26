import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adventPresentTextProblem,
  buildAdventPresentInstruction,
  buildAdventPresentPosts,
} from "../src/ai/generateAdventPresent.js";

const input = {
  displayName: "あい",
  posts: [
    { date: "2026-12-03", text: "庭のミニトマトが初めて赤くなった！" },
    { date: "2026-12-10", text: "届いた本を一気に読んだ" },
  ],
};

const ok = {
  titleJa: "赤くなったミニトマト",
  commentJa: "あいさんのミニトマト、赤くなってよかったね。ありがとう、メリークリスマス！",
  titleEn: "Ripe cherry tomatoes",
  commentEn: "So glad your tomatoes turned red. Thank you, and Merry Christmas!",
};

test("プロンプトは指示が先、投稿は最後のパートだけ", () => {
  const instruction = buildAdventPresentInstruction();
  assert.doesNotMatch(instruction, /ミニトマト/);
  const posts = buildAdventPresentPosts(input);
  assert.match(posts, /^# あいさんの12月の投稿/);
  assert.match(posts, /（2026-12-03）\n庭のミニトマトが初めて赤くなった！\n-----\n（2026-12-10）\n届いた本/);
});

test("プレゼントの文面の検査", () => {
  assert.equal(adventPresentTextProblem(ok, "あい"), undefined);
  // 日ごとのカードと同じ検査も通す。
  assert.equal(adventPresentTextProblem({ ...ok, titleJa: "あいのトマト" }, "あい"), "name in title");
  // 件数・回数に触れない。
  assert.equal(
    adventPresentTextProblem({ ...ok, commentJa: "12月に10回も投稿してくれてありがとう、メリークリスマス！" }, "あい"),
    "count mentioned",
  );
  assert.equal(
    adventPresentTextProblem({ ...ok, commentEn: "Thanks for your 5 posts this month!" }, "あい"),
    "count mentioned",
  );
  // 材料にしていないもの・選ばれなかったことに触れない。
  for (const commentJa of [
    "こっそり投稿も見ていたよ、ありがとう、メリークリスマス！",
    "リアクションもありがとう、うれしかったよ。メリークリスマス！",
    "今回は選ばれなかったけど、ありがとう、メリークリスマス！",
  ])
    assert.equal(adventPresentTextProblem({ ...ok, commentJa }, "あい"), "forbidden topic", commentJa);
  // トレカなど、投稿の話題としての「カード」は落とさない。
  assert.equal(adventPresentTextProblem({ ...ok, titleJa: "引き当てたレアカード", titleEn: "A rare card" }, "あい"), undefined);
  // URL を書かない。
  assert.equal(
    adventPresentTextProblem({ ...ok, commentJa: "https://example.com のトマト、よかったね！ありがとう" }, "あい"),
    "url",
  );
});

test("見出しから書き出す一言は許し、同じ文の繰り返しは落とす", () => {
  assert.equal(
    adventPresentTextProblem({ ...ok, titleJa: "推しのライブ当選", commentJa: "推しのライブ当選、本当におめでとう！ありがとう、メリークリスマス！" }, "あい"),
    undefined,
  );
  assert.equal(adventPresentTextProblem({ ...ok, titleJa: "推しのライブ当選です", commentJa: "推しのライブ当選です" }, "あい"), "comment repeats title");
});
