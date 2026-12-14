import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildBuzzwordCommentInstruction,
  buildBuzzwordCommentMaterial,
  buildBuzzwordPickCandidates,
  buildBuzzwordPickInstruction,
  buzzwordCommentProblem,
  dropJoinedPicks,
} from "../src/ai/generateWrappedBuzzwords.js";

const input = {
  japanese: true,
  candidates: [
    { term: "カレー", excerpts: ["休みの日にカレー作った！"], months: [3, 4], timeOfDay: "evening" as const },
    { term: "散歩", excerpts: ["朝の散歩きもちいい"], months: [6] },
  ],
};

test("選考の候補は番号つきで、本人の抜粋は指示のあとに置く", () => {
  const instruction = buildBuzzwordPickInstruction(input);
  const candidates = buildBuzzwordPickCandidates(input);
  assert.match(instruction, /大賞をいちばん先頭に/);
  assert.match(instruction, /人の名前/);
  assert.equal(instruction.includes("休みの日"), false);
  assert.match(candidates, /1\. 「カレー」\n（よく使った月: 3月・4月 \/ よく使った時間帯: 夕方〜夜）\n- 休みの日にカレー作った！/);
  assert.match(candidates, /2\. 「散歩」\n（よく使った月: 6月）/);
});

test("一言の指示は大賞とノミネートで書き分け、数字を禁じる", () => {
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: true }), /大賞おめでとう/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: false }), /さらっと/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: false, grand: false }), /英語/);
  assert.match(buildBuzzwordCommentInstruction({ japanese: true, grand: true }), /数字・回数・順位を書かない/);
  assert.match(buildBuzzwordCommentMaterial(input.candidates[0]), /「カレー」/);
});

test("一言の検査", () => {
  const ok = "休みの日にカレーを作っては、うれしそうに報告してたね。大賞おめでとう！";
  assert.equal(buzzwordCommentProblem(ok, true), undefined);
  assert.equal(buzzwordCommentProblem("カレーを30回も作ってたね、すごいよ！おめでとう", true), "number");
  assert.equal(buzzwordCommentProblem("いちばん多く使った言葉だね、カレー大好きなんだね！", true), "counted");
  assert.equal(buzzwordCommentProblem("休みの日にカレーを作っていましたね。おめでとうございます", true), "polite");
  assert.equal(buzzwordCommentProblem("一言：カレーが好きなんだね、休みの日はいつもカレー！", true), "meta leaked");
  assert.equal(buzzwordCommentProblem("短い", true), "length");
  assert.equal(buzzwordCommentProblem("You always said this on cozy weekend cooking days!", false), undefined);
  assert.equal(buzzwordCommentProblem("You always said 休みの日 on cozy weekend days!", false), "english has japanese");
});

test("ネガティブな場面や比較に触れた一言は通さない", () => {
  assert.equal(buzzwordCommentProblem("仕事の憂鬱を吹き飛ばしたいときに使ってたんだね、えらいよ！", true), "negative");
  assert.equal(buzzwordCommentProblem("自分の作品と比べながら、新しいのを買うときに使ってたね！", true), "negative");
  assert.equal(buzzwordCommentProblem("ご機嫌な休日にカレーを作るとき、いつもこの言葉だったね！", true), undefined);
});

test("ふだん続けて書く言葉は、先に選んだほうだけ残す", () => {
  const candidates = [
    { term: "音楽", excerpts: ["新しい音楽プレーヤー届いた", "音楽プレーヤーで散歩", "音楽聴きながら作業"], months: [] },
    { term: "プレーヤー", excerpts: ["新しい音楽プレーヤー届いた", "音楽プレーヤーで散歩", "プレーヤーの構造"], months: [] },
    { term: "散歩", excerpts: ["音楽プレーヤーで散歩", "朝の散歩"], months: [] },
  ];
  assert.deepEqual(dropJoinedPicks([2, 1, 3], candidates), [2, 3]);
});
