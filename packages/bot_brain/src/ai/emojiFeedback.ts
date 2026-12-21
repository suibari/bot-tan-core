/**
 * 絵文字解説の検証に落ちた理由へ、書き直しで何をすればよいかを添える（nagi_client #480）。
 * Gemma は理由だけだと同じ誤りを繰り返す。
 *
 * 検証（explanationProblem など）の理由を足したり変えたりしたら、ここにも足す。
 * 漏れは emojiFeedback.test.ts が、検証関数の return を全部拾って確かめる。
 */
const HINTS: readonly [RegExp, (...groups: string[]) => string][] = [
  [/^not JSON$/, () => "指定した欄だけを持つ JSON を1つだけ返す。前置き・説明・``` は付けない。"],

  // 長さ
  [
    /^ja が\d+字で長い/,
    () => "同じことの言い換えと、なくても通じる修飾を消す。1文に1つのことだけを書き、作品名と使う場面は残す。",
  ],
  [
    /^ja が\d+字で短い/,
    () => "言葉の意味か、使う場面の具体例（いつ・どんな気持ちのとき）を足す。知らない名前や由来では埋めない。",
  ],
  [
    /^en is \d+ characters, too long/,
    () => "en は、言い換えと修飾語を削って短い文にする。英語の題名と使う場面は残す。",
  ],
  [
    /^en is \d+ characters, too short/,
    () => "en に、言葉の意味か使う場面の具体例を1つ足す。知らない名前や由来では埋めない。",
  ],

  // 言語・形
  [/^メモの見出し/, () => "見出しや項目名を付けず、「元ネタは〜だよ」のようなふつうの文で書き始める。"],
  [/^ja is not Japanese/, () => "ja は日本語の文で書く。英語の文は en にだけ書く。"],
  [
    /^en is not English: Japanese text "(.*)"/,
    (text) =>
      `en から日本語の「${text}」を消し、英語の意味かローマ字の読みに置き換える。裏の取れていない題名・台詞は、読みも書かず「a line from a story」のように種類で言う。`,
  ],
  [/^en is not English: no English words/, () => "en は英語の文で書く。"],
  [/^en has Japanese punctuation/, () => "en の「」『』、。を、\" \" , . に置き換える。"],
  [/^en sentences must start/, () => "en のどの文も、最初の1字を大文字にする。"],
  [
    /^en repeats the reading/,
    () =>
      "en で「〜 means 〜」に名前をそのまま繰り返さない。固有名詞の技名・台詞なら、意味ではなく何の名前・台詞かを書く。",
  ],
  [
    /^(ja|en) has a foreign script/,
    (lang) => `${lang} に混じったハングル・キリル文字などを消し、${lang === "ja" ? "日本語" : "英語"}の言葉に書き直す。`,
  ],
  [/^(ja|en) has a link or mention/, (lang) => `${lang} から URL・@・# を消す。代わりの宛先やタグも書かない。`],
  [/^(ja|en) has an emoji/, (lang) => `${lang} から絵文字記号（🔥 など）を消し、気持ちは言葉で書く。`],
  [
    /^ja uses keigo(?: \((.*)\))?/,
    (text) =>
      `${text ? `「${text}」のような` : ""}敬語（です・ます・でした・でしょう・ください）をやめ、「〜だよ」「〜だね」「〜してね」で書く。敬語の台詞は、絵文字の言葉そのものを「」で囲むときだけ書いてよい。`,
  ],

  // 短い版のひとこと
  [
    /^短い版に botたんのひとこと/,
    () => "ja の「わたし〜」の文を消し、代わりに使う場面を書く。自分の感想は書かない。",
  ],
  [/^short en must not include/, () => "en の I / my / me を使った文を消し、\"Use it when ...\" のように使う場面を書く。"],

  // 元ネタ・名前
  [/^mentions unverified name (.+)$/, (name) => `「${name}」は裏が取れていないので、ja にも en にも書かない。`],
  [
    /^mentions unverified title 『(.+)』$/,
    (title) =>
      `『${title}』は裏の取れた題名ではないので、囲みを外しても書かない。『』で囲むのは、元ネタのメモにある作品名を、その表記のまま書くときだけにする。`,
  ],
  [
    /^ja claims an origin/,
    () =>
      "元ネタは確かめられていないので、「元ネタ」「由来」「発祥」「〜から生まれた」「〜に登場」などの由来の話を ja からも en からも消し、言葉の意味と使う場面だけを書く。",
  ],
  [
    /^ja must name the origin work (.+)$/,
    (works) => `ja の最初の文に、作品名 ${works.replaceAll(" or ", " か ")} を、この表記のまま『』で囲んで書く（例: 元ネタは『〜』だよ）。`,
  ],
  [
    /^en must name the origin work (.+)$/,
    (works) => `en の最初の文に、英語の題名 ${works.replaceAll(" or ", " か ")} を、このつづりのまま書く（例: It comes from ...）。`,
  ],
  [
    /^ja must name (.+) as the origin$/,
    (people) => `ja の最初の文に、${people.replaceAll(" or ", " か ")} の言葉・場面だと書く。`,
  ],
  [
    /^ja must explain the origin first/,
    () => "ja の最初の文に、元ネタのメモの「説明」か「種類」に書かれた言葉を使って、何から来た言葉かを書く。使う場面はその後に書く。",
  ],
  [
    /^ja mentions (.+), which is not in the search results$/,
    (name) => `「${name}」は検索で確かめられていないので、ja から消し、「ある作品」「登場人物」のように種類で言う。`,
  ],
  [
    /^en mentions (.+), which is not a verified name$/,
    (name) => `en から「${name}」を消し、「the main character」「a manga series」のように種類で言う。`,
  ],

  // 絵柄・描写
  [
    /^(ja|en) asserts the look of the picture \((.*)\)$/,
    (lang, text) =>
      `${lang} の「${text}」をやめる。絵柄の見た目（描かれているもの・表情・色）は書かず、どんな場面・気持ちで使うかを書く。言葉の意味と元ネタは残す。`,
  ],
  [
    /^ja に描写の botたんが無い|^en does not say what Bot-tan is doing/,
    () =>
      "描写に書かれた botたん（ja は「botたん」、en は「Bot-tan」と書く）の様子を、三人称で1つの文に入れる。短い版では ja_detail と en_detail に書く。",
  ],
];

/** 検証の理由に対する書き直しの指示。知らない理由なら空。 */
export function feedbackHint(problem: string): string {
  for (const [pattern, hint] of HINTS) {
    const match = problem.match(pattern);
    if (match) return hint(...match.slice(1));
  }
  return "";
}
