import { normalizeForMatch } from "./emojiEvidence.js";

/**
 * 絵文字解説の検証で、引用をどこまで見逃すか（nagi_client #480）。
 *
 * 引用は、絵文字の言葉（別の書き方を含む）と裏の取れた名前（作品名・人物名の ja / en）だけを検証の対象から
 * 外し、残りの地の文だけを見る。中身がそれ以外の引用は、裏が取れていないので外さない。
 */

type NamedOrigin = {
  works: readonly { ja: string; en?: string }[];
  people: readonly { ja: string; en?: string }[];
  rejected: readonly string[];
};

const sameName = (a: string, b: string) => {
  const target = normalizeForMatch(a);
  // 記号だけの引用は、正規化すると空になって何とでも一致してしまう。
  return target !== "" && target === normalizeForMatch(b);
};

/** 引用してよい言葉か（表記の揺れは許し、一部だけ同じものや、含むだけの長いものは認めない）。 */
export const isQuotable = (text: string, quotable: readonly string[]): boolean =>
  quotable.some((name) => sameName(name, text));

/** 引用してよい言葉の一覧。words は絵文字の言葉と別の書き方。書いてはいけない名前そのものは入れない。 */
export const quotableNames = (origin: NamedOrigin, words: readonly string[] = []): string[] =>
  [...words, ...[...origin.works, ...origin.people].flatMap((item) => [item.ja, item.en ?? ""])].filter(
    (name) => name && !isQuotable(name, origin.rejected),
  );

/** 英語の ' は、語の途中（It's）を引用の始まりとみなさない。 */
const QUOTES = [
  /(『)([^『』]+)(』)/g,
  /(《)([^《》]+)(》)/g,
  /(「)([^「」]+)(」)/g,
  /(“)([^“”]+)(”)/g,
  /(")([^"]+)(")/g,
  /(‘)([^‘’]+)(’)/g,
  /(?<![A-Za-z])(')([^']+)(')/g,
];

/** 引用してよい言葉の引用だけ、中身を伏せる。文の切れ目が変わらないよう、末尾の ! ? . は残す。 */
export const maskQuoted = (text: string, quotable: readonly string[]): string =>
  QUOTES.reduce(
    (out, pattern) =>
      out.replace(pattern, (whole, open: string, inner: string, close: string) =>
        isQuotable(inner, quotable) ? `${open}＿${inner.match(/[.!?！？]*$/)![0]}${close}` : whole,
      ),
    text,
  );

// ---------------------------------------------------------------------------
// 敬語
// ---------------------------------------------------------------------------

const END = "[、。，,！!？?」』》”\"（()）…‥〜～ー♪☆★\\s]|$";
/**
 * です・ますの後ろに続くもの。文の終わりか、終助詞・接続助詞だけを見る。
 * 後ろを見ないと「みんなですごい」「みんなでしたい」「いますぐ」に当たる。「〜ますって伝えたいとき」
 * 「ありがとうございますの気持ち」は、あいさつを引いた言い方で地の文の敬語ではないので、入れない。
 */
const TAIL = `(?=${END}|${[
  "ね(?![てたる])", // 「みんなですねて」
  "よ",
  "ぞ",
  "か(?!さず|っと|す|れ|し)", // 「ですかさず」。「ですから」「ですかね」は敬語
  "が(?!すが|[らりるれろっ])", // 「ですがすがしい」「ですがる」
  "けど|けれど|っけ|もの|もん",
  `し(?=${END}|[ねよァ-ヶ]|(?!屋)[一-鿿])`,
  `[なわ](?=${END}|[ねよ])`,
  `の(?=${END}|[でによねか])`,
  "と(?=、)",
].join("|")})`;

/**
 * 「ます」の前。丁寧の「ます」は動詞の連用形（い段・え段、「見」など1字の漢字）にだけ付く。
 * 「済ます」「励ます」「覚ます」「だます」「なりすます」のような、ふつうの動詞の終わりは当てない。
 */
const STEM = "(?:[いきぎしじちにびぴみりえけせぜてでねへべぺめれひぢ]|(?<!は)げ|[見来出寝得居経着煮似観看診射])";

const KEIGO = new RegExp(
  [
    `です${TAIL}`,
    `でした(?:${TAIL}|(?=ら))`,
    // 「しょうがない」「しょうもない」「しょうゆ」の「しょう」ではないもの。
    "でしょう(?!が[なね]|も|ゆ|ら)",
    `${STEM}(?:ます${TAIL}|ました(?:${TAIL}|(?=ら))|ましょう|ません(?:${TAIL}|(?=でした)))`,
    `(?:ください|下さい)(?:${TAIL}|(?=ませ))`,
    "(?:いらっしゃい|なさい)ませ",
  ].join("|"),
  "u",
);

/** 敬語（です・ます）で書いた部分。無ければ undefined。引用は maskQuoted で伏せてから渡す。 */
export const keigoIn = (text: string): string | undefined => text.match(KEIGO)?.[0];
