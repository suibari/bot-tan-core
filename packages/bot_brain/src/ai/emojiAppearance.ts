import { romajiToHiragana } from "./romajiKana.js";

/**
 * 絵柄（画像の見た目）の決めつけを見つける（nagi_client #480、2026-12-21 オーナー決定「案A」）。
 *
 * 絵柄は小さな画像からモデルが読んだ推測で、読み違える。「叫んでいる猫だよ」と言い切って外すより、
 * 使う場面・気持ちを書くほうがよい。弱めるのは絵柄だけで、言葉・元ネタとして裏付けのあるもの
 * （絵文字の名前・alt・言葉・元ネタのメモに出てくるもの）は、これまでどおり言い切ってよい。
 */

/** 絵に描かれるもの。日英で同じものを1組にし、どちらかの言語で裏付けがあれば両方で言い切ってよい。 */
const DEPICTED: readonly { ja: string; en: string }[] = [
  { ja: "猫|ねこ|ネコ|ニャンコ|にゃんこ", en: "cats?|kitt(?:y|en)s?" },
  { ja: "犬|いぬ|イヌ|わんこ|ワンコ", en: "dogs?|pupp(?:y|ies)" },
  { ja: "うさぎ|ウサギ|兎", en: "rabbits?|bunn(?:y|ies)" },
  { ja: "クマ|くま|熊", en: "bears?" },
  { ja: "ペンギン", en: "penguins?" },
  { ja: "鳥|とり|ひよこ|ヒヨコ", en: "birds?|chicks?" },
  { ja: "動物|生き物", en: "animals?|creatures?" },
  { ja: "女の子|少女|女性", en: "girls?|wom[ae]n" },
  { ja: "男の子|少年|男性", en: "boys?|m[ae]n" },
  { ja: "キャラクター|キャラ", en: "characters?" },
  { ja: "顔|表情", en: "faces?" },
  { ja: "ハート", en: "hearts?" },
  { ja: "ポーズ|姿", en: "poses?" },
  { ja: "イラスト|絵|画像|写真", en: "illustrations?|drawings?|pictures?|images?|photos?" },
];

const COLOR = "(?:赤|青|緑|黄|黒|白|紫|水|金|銀|虹|茶|灰|ピンク|オレンジ)(?:色|いろ)?[いの]?";
const COLORED = "文字|ハート|背景|髪|四角|正方形|丸|星|炎|光|グラデーション|画像";

/** 見た目を推測として書く言い方。これなら言い切っていない。 */
const HEDGED_JA = /に見え|っぽ|みたい|のよう[なに]|かも|かな|らしい/;
const HEDGED_EN = /\b(?:looks?|seems?|appears?|might|may|maybe|perhaps|kind of|sort of)\b/i;

const COPULA = "(?:だよ|だね|だ|なんだ|なの|なんだよ|なんだね)(?=[。！!？?、～〜ー]|$)";

/** 絵柄を言い切っている部分と、その対象（DEPICTED の番号。色は undefined）。 */
function* claims(ja: string, en: string): Generator<{ lang: "ja" | "en"; text: string; subject?: number }> {
  for (const sentence of ja.match(/[^。！!？?]+[。！!？?]*/gu) ?? []) {
    // 台詞・題名の中は見た目の説明ではない。
    const text = sentence.replace(/「[^」]*」|『[^』]*』/g, "＿");
    const hedged = HEDGED_JA.test(text);
    for (const [subject, item] of DEPICTED.entries()) {
      const noun = `(?:${item.ja})`;
      const patterns = [
        // 「この猫みたいに」は、言い切っていないようでも猫だと決めている。
        `この${noun}(?!文字)`,
        ...(hedged
          ? []
          : [
              // 叫んでいる猫だよ／笑顔の女の子の絵文字だよ
              `${noun}(?:の(?:絵文字|スタンプ|アイコン|イラスト|絵|画像|姿|顔))?${COPULA}`,
              // 猫が叫んでいるよ／猫が叫んでいる絵文字
              `${noun}が[^、。]{0,15}(?:て|で)い?る(?:よ|ね|んだ|絵文字|スタンプ|イラスト|絵|画像|ところ|姿)`,
              `${noun}が(?:描|えが)かれ`,
            ]),
      ];
      for (const pattern of patterns) {
        const match = text.match(new RegExp(pattern, "u"));
        if (match) yield { lang: "ja", text: match[0], subject };
      }
    }
    const colored = !hedged && text.match(new RegExp(`${COLOR}(?:${COLORED})`, "u"));
    if (colored) yield { lang: "ja", text: colored[0] };
  }
  for (const sentence of en.split(/(?<=[.!?]["”’']?)\s+/)) {
    const text = sentence.replace(/"[^"]*"/g, "_");
    const hedged = HEDGED_EN.test(text);
    for (const [subject, item] of DEPICTED.entries()) {
      // 「a character's line」「a girl group」は見た目ではないので、名詞の後ろが切れるところだけを見る。
      const noun = `(?:${item.en})\\b(?=\\s*(?:[.,!?]|$|who\\b|that\\b|with\\b|[a-z]+ing\\b))`;
      // 形容だけを挟む。前置詞を越えると「this to another character」のような別の語に当たる。
      const adjectives = "(?:(?!(?:to|by|of|for|from|in|on|at|and|or|as|with|made|used)\\b)[a-z-]+,? )";
      const patterns = [
        `\\bthis ${adjectives}{0,2}(?:${item.en})\\b(?!['’-]|\\s+(?:name|line|quote|emoji|type|group|book)\\b)`,
        ...(hedged
          ? []
          : [
              `(?:\\bis|'s) (?:an?|the) ${adjectives}{0,4}${noun}`,
              `\\b(?:shows|depicts|features|pictures) (?:an?|the) ${adjectives}{0,4}${noun}`,
            ]),
      ];
      for (const pattern of patterns) {
        const match = text.match(new RegExp(pattern, "i"));
        if (match) yield { lang: "en", text: match[0], subject };
      }
    }
  }
}

/**
 * 裏付けの無い絵柄の決めつけがあれば、その文を外す理由を返す。
 * backed は絵柄の読み取り以外の材料（alt・言葉・元ネタのメモ・裏の取れた名前）。
 */
export function appearanceProblem(
  explanation: { ja: string; en: string },
  emojiName: string,
  backed: readonly (string | null | undefined)[],
): string | undefined {
  const name = emojiName.replace(/^:|:$/g, "");
  const support = [name.replace(/[_-]+/g, " "), romajiToHiragana(name), ...backed].filter(Boolean).join("\n");
  for (const claim of claims(explanation.ja, explanation.en)) {
    if (claim.subject === undefined) {
      if (support.includes(claim.text)) continue;
    } else {
      const { ja, en } = DEPICTED[claim.subject];
      if (new RegExp(ja, "u").test(support) || new RegExp(`\\b(?:${en})\\b`, "i").test(support)) continue;
    }
    return `${claim.lang} asserts the look of the picture (${claim.text})`;
  }
  return undefined;
}
