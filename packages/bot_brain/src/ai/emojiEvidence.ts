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
    .replace(/[\s・☆★!?、。,.:;"'“”‘’「」『』()\[\]【】〜~ー―‐\-_/]/g, "");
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
export function mentionsPhrase(text: string, phrase: string): boolean {
  const target = normalizeForMatch(phrase);
  if (!target) return false;
  const haystack = [...normalizeForMatch(text)];
  if (haystack.join("").includes(target)) return true;
  const size = [...target].length;
  if (size < 3) return false;
  const width = Math.ceil(size * 1.5) + 2;
  for (let start = 0; start === 0 || start + width <= haystack.length; start++)
    if (overlap(haystack.slice(start, start + width).join(""), phrase) >= 0.6) return true;
  return false;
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
