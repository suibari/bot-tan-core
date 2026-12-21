/** 絵文字解説の根拠と、言葉・名前の照合の土台（explainEmoji.ts と emojiTitle.ts が使う）。 */

export type EmojiEvidence = {
  id: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  kind: "wikipedia" | "web";
  /** Web 検索で答えた API（exa / tavily など）。 */
  provider?: string;
  query: string;
};

/** 百科事典・用語辞典に近いドメイン。表記と名前を同時に書いていれば1件で裏取りに足りるとみなす。 */
export const TRUSTED_DOMAINS = [
  "wikipedia.org",
  "dic.nicovideo.jp",
  "dic.pixiv.net",
  "kotobank.jp",
  "yugipedia.com",
  "zokugo-dict.com",
  "weblio.jp",
] as const;

// ---------------------------------------------------------------------------
// 文字列の正規化と照合
// ---------------------------------------------------------------------------

const SMALL_KANA = "ぁぃぅぇぉっゃゅょゎ";
const LARGE_KANA = "あいうえおつやゆよわ";

/** 照合用。全角半角・大小・カタカナとひらがな・小書き・空白・記号・長音の揺れを畳む。 */
export function normalizeForMatch(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/[ぁぃぅぇぉっゃゅょゎ]/g, (ch) => LARGE_KANA[SMALL_KANA.indexOf(ch)])
    .replace(/[\s・☆★♪♫♡♥※*!?、。,.:;"'“”‘’「」『』()\[\]【】〜~ー―‐\-_/]/g, "");
}

const bigrams = (value: string): Set<string> => {
  const chars = [...value];
  const out = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]);
  if (chars.length === 1) out.add(chars[0]);
  return out;
};

export const overlap = (text: string, phrase: string): number => {
  const grams = bigrams(normalizeForMatch(phrase));
  if (!grams.size) return 0;
  const haystack = normalizeForMatch(text);
  let hit = 0;
  for (const gram of grams) if (haystack.includes(gram)) hit++;
  return hit / grams.size;
};

/**
 * 根拠が表記について書いているか。表記そのものか、表記と同じくらいの長さの範囲（1.5倍＋2字）に、表記の
 * 2文字組の6割以上がまとまってあるとき。文章全体で数えると、「スターバースト・ストリーム」が、別々の所に
 * 「バースト」「エクストリーム」「スタジアム」を含むベイブレードの記事に当たってしまう。
 */
export function mentionsPhrase(text: string, phrase: string, threshold = 0.6): boolean {
  const target = normalizeForMatch(phrase);
  if (!target) return false;
  const haystack = [...normalizeForMatch(text)];
  if (haystack.join("").includes(target)) return true;
  const size = [...target].length;
  if (size < 3) return false;
  const width = Math.ceil(size * 1.5) + 2;
  for (let start = 0; start === 0 || start + width <= haystack.length; start++)
    if (overlap(haystack.slice(start, start + width).join(""), phrase) >= threshold) return true;
  return false;
}

/** これより短い言葉は、別の長い言葉の一部として偶然出てくる（正規化後の字数）。 */
const SPECIFIC_LENGTH = 7;
const DELIMITER = /[\s「」『』"“”'‘’()（）\[\]【】《》〈〉、。,.!?…・|｜/:;~〜\-–—]+/;
/** 言葉の後ろに続いてよいもの（正規化後）。「大丈夫だ、問題ない」の「だ」や「おけまる」の「まる」は別の言葉。 */
const AFTER_WORD = /^(?:とは|という|つて|は|が|を|も|構文|の(?:もとねた|元ねた|意味|由来|語源|使い方|せりふ|台詞|名言|略))/;

/** 言葉が、別の長い言葉の一部ではなく、それだけで書かれているか。 */
function standsAlone(text: string, target: string): boolean {
  const parts = text.normalize("NFKC").split(DELIMITER).map(normalizeForMatch).filter(Boolean);
  return parts.some((_, start) => {
    let joined = "";
    for (let i = start; i < parts.length && joined.length < target.length; i++) joined += parts[i];
    return joined === target || (joined.startsWith(target) && AFTER_WORD.test(joined.slice(target.length)));
  });
}

/**
 * このページの題名か抜粋に、絵文字の言葉が書かれているか。元ネタを1ページで認める条件なので、mentionsPhrase より厳しい。
 * 短い言葉（「大丈夫」「おけ」）はそれだけで書かれているとき、長い言葉はそのままか、ほぼ同じ（8割以上）形であるとき。
 */
export function quotesPhrase(text: string, phrase: string): boolean {
  const target = normalizeForMatch(phrase);
  if (target.length < 2) return false;
  return target.length < SPECIFIC_LENGTH ? standsAlone(text, target) : mentionsPhrase(text, phrase, 0.8);
}

export const containsName = (text: string, name: string): boolean => {
  const target = normalizeForMatch(name);
  return target.length >= 2 && normalizeForMatch(text).includes(target);
};

export const domainOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

export const isTrusted = (domain: string) =>
  TRUSTED_DOMAINS.some((item) => domain === item || domain.endsWith(`.${item}`));

/** 同じ運営元を1つと数えるため、末尾2つ（co.jp などは3つ）のラベルにする。 */
export const siteOf = (domain: string) => {
  const labels = domain.split(".");
  return labels.slice(/\.(co|or|ne|ac|go)\.jp$/.test(domain) ? -3 : -2).join(".");
};

/** 根拠の数が足りるか：信頼できるドメイン1件以上、または別々のサイト2件以上。 */
export const enoughSupport = (items: readonly EmojiEvidence[]): boolean =>
  items.some((item) => isTrusted(item.domain)) || new Set(items.map((item) => siteOf(item.domain))).size >= 2;
