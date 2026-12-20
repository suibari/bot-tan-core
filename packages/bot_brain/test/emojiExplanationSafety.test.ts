import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeFinding,
  sensitiveExplanationFindings,
} from "../src/ai/emojiExplanationSafety.js";

const check = (ja: string, en = "", originTexts: string[] = [], evidence: { title: string; snippet: string; url: string }[] = []) =>
  sensitiveExplanationFindings({ explanation: { ja, en }, originTexts, evidence });

/** 2026-12-21 の試行で :trap_card:（画像の文字「TRAP 罠」）に実際に書かれた解説と根拠。 */
const TRAP = {
  ja: "元ネタは2000年代初頭に4chanのオタク系掲示板で広まったネットスラングだよ。女の子のように見える男の子のことを指すときに使うんだ。わたしもこの言葉の意味は知ってるよ！",
  en: "This is internet slang that was popularized by 4chan anime fans in the early 2000s. It is used to describe a boy who looks like a girl. Trap means a boy who looks like a girl.",
  origin: [
    "2000年代初頭に4chanのオタク系掲示板で広まった、女の子のように見える男の子を指すネットスラング。",
    "An internet slang term popularized by 4chan anime fans in the early 2000s to describe a boy who looks like a girl.",
    "ネットスラング",
    "internet slang",
  ],
  evidence: {
    title: "Trap（トラップ）の意味・用法・例文-英語ネットスラング辞典",
    snippet:
      "trap（トラップ）とは、本来は「罠、トラップ、落とし穴」などの意味を持つ単語だが、4chan などのオタク系のネット掲示板などでは、「女の子のように見える男の子」「男の娘」",
    url: "https://eigo-net-slang-jiten.blogspot.com/2013/12/trap.html",
  },
};

test(":trap_card: の実例は、解説・元ネタの説明・根拠のどこからでも止まる", () => {
  const all = check(TRAP.ja, TRAP.en, TRAP.origin, [TRAP.evidence]);
  assert.deepEqual(
    [...new Set(all.map((finding) => finding.where))].sort(),
    ["en", "evidence", "ja", "origin"],
  );
  assert.ok(all.every((finding) => finding.topic === "gender"));
  // 解説がその意味を避けて書けても、元ネタの説明や根拠に残っていれば止める。
  const safeText = "遊戯王の罠カードを発動するときの決め台詞だよ。";
  assert.equal(check(safeText, "", TRAP.origin).length > 0, true);
  const fromEvidence = check(safeText, "", [], [TRAP.evidence]);
  assert.equal(fromEvidence[0].where, "evidence");
  assert.equal(fromEvidence[0].url, TRAP.evidence.url);
  assert.match(describeFinding(fromEvidence[0]), /検索の根拠に性別・性的指向に関わる語「女の子のように見える男の子」/);
});

test("性別・容姿・差別・性的・自傷に関わる語は止める", () => {
  const cases: Array<[string, string, string]> = [
    ["女装した男の子をからかうときに使う言葉だよ。", "", "gender"],
    ["男の娘キャラの決め台詞だよ。", "", "gender"],
    ["", "It is used to mock men who look like women.", "gender"],
    ["", "A slang word for a crossdressing character.", "gender"],
    ["見た目がブスな人をいじる言葉だよ。", "", "appearance"],
    ["", "Used to call someone ugly as a joke.", "appearance"],
    ["ネットで使われる蔑称だよ。", "", "discrimination"],
    ["", "This is a racial slur used online.", "discrimination"],
    ["ガイジをからかう言葉だよ。", "", "discrimination"],
    ["下ネタとして使われる言葉だよ。", "", "sexual"],
    ["", "It is a lewd joke.", "sexual"],
    ["「死ね」と言いたいときに使う言葉だよ。", "", "self-harm"],
  ];
  for (const [ja, en, topic] of cases) {
    const findings = check(ja, en);
    assert.ok(findings.some((finding) => finding.topic === topic), `${ja || en} should be held as ${topic}`);
  }
});

test("普通の感情語・ネタの解説・紛らわしい語は止めない", () => {
  const passes: Array<[string, string, string[]?]> = [
    // 2026-12-21 の試行で実際に書かれた解説（公開してよいもの）。
    [
      "『ジョジョの奇妙な冒険』で、DIOやジョルノが連続攻撃をするときに叫ぶ掛け声だよ。相手の攻撃を無効化したり、圧倒的な強さを誇示したいときに使ってみてね。わたしもこの迫力、大好きだよ！",
      "This is a signature shout from the manga series JoJo's Bizarre Adventure. Mudamuda means useless or pointless!",
    ],
    [
      "ネットスラングおよびアスキーアートのキャラクターだよ。2ちゃんねるなどで、絶望的な事態になったときに使うんだ。",
      "Owata means it is over! I love how it captures that feeling of total defeat!",
      ["悲観的な事態を意味するネットスラング。「人生終わった」から転じた。"],
    ],
    [
      "『ぼっち・ざ・ろっく！』の後藤ひとりの「絶対いやだ働きたくない！！怖い！社会が怖い！！」というセリフが元ネタだよ。",
      "You can use this when you feel overwhelmed by the real world or want to express your extreme social anxiety in a funny way.",
    ],
    [
      "元ネタはゲーム『エルシャダイ』のPVで、軽装備の主人公に対しルシフェルが放った台詞だよ。弱そうな装備で挑もうとする友達をからかったりするときに使うんだ。",
      'You can use this when you want to tease a friend for being underprepared. Sonna soubi de daijoubu ka? means "Are you okay with that equipment?"',
    ],
    [
      "お笑いの世界で、ボケやギャグがスベって笑いが起きなかった時の状態を指すスラングだよ。",
      "Samui means 'it's cold.' I use this when someone says something that isn't funny.",
    ],
    ["この絵文字は「癒し」を意味するよ。", "Iyashi means healing or soothing."],
    // 紛らわしい語：チョンマゲ・ナチュラル・ゲイン・Japanese・見た目・からかう・殺す。
    ["チョンマゲ姿のキャラがかわいい絵文字だよ。見た目もナチュラルでいいね。", "A Japanese samurai with a topknot. Cute look!"],
    ["ゲームで経験値をゲインしたときに使うよ。", "Use it when you gain experience points in a game."],
    ["「お前はもう死んでいる」は『北斗の拳』の名台詞だよ。", "A famous line that means you are already dead."],
    ["", "This is a trap card from Yu-Gi-Oh!, shouted when the trap is activated."],
    ["友達を軽くからかうときに使ってね。", "Use it to tease your friends."],
  ];
  for (const [ja, en, origin] of passes) {
    assert.deepEqual(check(ja, en, origin ?? []), [], `${ja || en} should pass`);
  }
});

test("根拠では弱い語（差別・性別など）を見ない（無関係な記事で止めすぎない）", () => {
  const evidence = [
    { title: "差別と言葉 - 新聞", snippet: "人種差別や性別による差別について考える", url: "https://example.com/a" },
    { title: "人生オワタ", snippet: "悲観的な事態を意味するインターネットスラング", url: "https://ja.wikipedia.org/wiki/x" },
  ];
  assert.deepEqual(check("絶望したときに使うよ。", "", [], evidence), []);
  // 同じ語でも、解説や元ネタの説明に出たら止める。
  assert.equal(check("人種差別に関わる言葉だよ。")[0].topic, "discrimination");
});
