import {
  containsName,
  enoughSupport,
  isTrusted,
  normalizeForMatch,
  type EmojiEvidence,
} from "./emojiEvidence.js";

/**
 * 短い題名（副題・略称）から正式名を確かめる（nagi_client #480、2段階裏取りの第2段階）。
 *
 * 「機動戦士ガンダム 水星の魔女」のような題名は、言葉について書いた根拠では「水星の魔女」とだけ書かれる
 * ことが多い。言葉と短い題名は explainEmoji.ts の verifyName（第1段階）で、短い題名と正式名はここで、
 * 別々の根拠で確かめる。
 *
 * 短い題名と正式名の関係は次の2つだけを認める。シリーズ名から個別の題名（「ジョジョの奇妙な冒険」→
 * 「ジョジョの奇妙な冒険 黄金の風」）へは広げない。1つのシリーズ名に題名がいくつもあり、選べない。
 *   - 副題：正式名が「<シリーズ名><空白など><短い題名>」の形で、根拠に題名として書かれている。
 *   - 略称：根拠が、短い題名を正式名の略称・通称だと書いている。
 */

const SEPARATOR = /[\s　:：~〜～\-−–—]+/;
/** 副題として扱う短い題名の下限（正規化後）。「祝福」「進撃」のような短い語は別の作品にも付く。 */
const MIN_SUBTITLE = 4;
/** 題名の前に付く、シリーズ名ではない語。 */
const GENERIC_PREFIX =
  /^(?:劇場版|映画|TV|テレビ|アニメ|アニメーション|漫画|マンガ|コミック|小説|ライトノベル|ゲーム|ドラマ|舞台|実写版?|実写映画|朗読劇|総集編|特別編|新作|公式|シリーズ|作品|連載|新|続|the|a)$/i;

const sameName = (left: string, right: string) => normalizeForMatch(left) === normalizeForMatch(right);
const textOf = (item: EmojiEvidence) => `${item.title} ${item.snippet}`;
const isWikipedia = (item: EmojiEvidence) => /(?:^|\.)wikipedia\.org$/.test(item.domain);

/** 題名の前に付いた「TVアニメ」などを外す。 */
function stripGeneric(title: string): string {
  const parts = title.trim().split(/([\s　]+)/);
  while (parts.length > 2 && isGenericPrefix(parts[0])) parts.splice(0, 2);
  return parts.join("").trim();
}
const isGenericPrefix = (value: string): boolean => {
  const words = value.split(SEPARATOR).filter(Boolean);
  return words.every((word) => GENERIC_PREFIX.test(word) || /^(?:TV|テレビ)アニメ$/i.test(word));
};

/** 空白の後ろの部分（「機動戦士ガンダム 水星の魔女」→「水星の魔女」）。無ければ空文字。 */
export const subtitleOf = (name: string): string => name.trim().split(/[\s　]+/).slice(1).join(" ");

/** 記事の見出し。「祝福 (YOASOBIの曲)」「水星の魔女とは【ピクシブ百科事典】」の補足とサイト名を落とす。 */
export const articleHead = (item: Pick<EmojiEvidence, "title">): string =>
  item.title.split(/\s*(?:とは(?:[\s(（【[]|$)|[(（【[|｜]|\s[-–—]\s)/)[0].trim();

/** 根拠が題名として書いているもの（『』の中と、辞典の見出し）。 */
const titlesIn = (item: EmojiEvidence): string[] =>
  [
    ...[...textOf(item).matchAll(/『([^『』]+)』/g)].map((match) => match[1]),
    ...(isTrusted(item.domain) ? [articleHead(item)] : []),
  ]
    .map(stripGeneric)
    .filter((title) => title && [...title].length <= 60);

/** 根拠が、この題名をそのまま題名として書いているか（長い題名の一部としての一致は数えない）。 */
const attests = (item: EmojiEvidence, title: string): boolean =>
  [
    ...titlesIn(item),
    articleHead(item),
    ...[...textOf(item).matchAll(/「([^「」]+)」/g)].map((match) => match[1]),
  ].some((written) => sameName(written, title));

/** 正式名が「<シリーズ名><区切り><短い題名>」の形か。 */
function isSubtitleOf(title: string, short: string): boolean {
  const target = normalizeForMatch(short);
  if ([...target].length < MIN_SUBTITLE || sameName(title, short)) return false;
  for (const match of title.matchAll(new RegExp(SEPARATOR, "g"))) {
    const prefix = title.slice(0, match.index);
    if (
      normalizeForMatch(title.slice(match.index + match[0].length)) === target &&
      normalizeForMatch(prefix).length >= 2 &&
      !isGenericPrefix(prefix)
    )
      return true;
  }
  return false;
}

/** 名前を、字の間の飾り記号・空白を許して探す正規表現の部品。 */
const loose = (name: string) =>
  [...name.normalize("NFKC").toLowerCase().replace(/[\s☆★・]/g, "")]
    .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s☆★・]*");
const LABEL = "(?:略称|通称|愛称|略して|略記)";
const prose = (item: EmojiEvidence) => textOf(item).normalize("NFKC").toLowerCase();

/** 根拠が、短い題名をこの正式名の略称だと書いているか。 */
function statesAbbreviation(item: EmojiEvidence, title: string, short: string): boolean {
  if (normalizeForMatch(short).length < 2 || sameName(title, short)) return false;
  const text = prose(item);
  const full = loose(title);
  const word = loose(short);
  // 「このすばファンタスティックデイズ」の「このすば」のような、長い略称の一部は数えない。
  const abbreviated = `(?:「${word}」|『${word}』|"${word}"|(?<![a-z0-9「『"])${word}(?=[\\s。、,.)(]|と|で|$))`;
  const patterns = [
    // 『魔法少女まどか☆マギカ』（…）は…。略称は「まどマギ」。間に別の題名を挟まない。
    `${full}[^『]{0,60}${LABEL}[^『。]{0,12}${abbreviated}`,
    // 「まどマギ」とは『魔法少女まどか☆マギカ』の略称。
    `${abbreviated}[^。『]{0,10}['"「『]?${full}['"」』]?の(?:略|通称|愛称)`,
    // ソードアート・オンライン(SAO)
    `${full}['"」』]?\\s*\\(${word}\\)`,
    // 正式名の記事の中の「略称は「まどマギ」」。
    ...(sameName(articleHead(item), title) ? [`${LABEL}[^『。]{0,12}${abbreviated}`] : []),
  ];
  return patterns.some((pattern) => new RegExp(pattern).test(text));
}

/** 根拠が、この題名の略称として書いている言葉。 */
export function statedAbbreviations(title: string, evidence: readonly EmojiEvidence[]): string[] {
  const found = evidence.flatMap((item) =>
    [...textOf(item).normalize("NFKC").matchAll(new RegExp(`${LABEL}[^『「。]{0,6}[『「]([^』」]{2,12})[』」]`, "g"))]
      .map((match) => match[1])
      .filter((short) => statesAbbreviation(item, title, short)),
  );
  return [...new Set(found)];
}

/**
 * 短い題名の正式名かもしれない題名。根拠に題名として書かれたものと、モデル・ヒントが挙げた名前（candidates）から
 * 集める。ここに出ただけでは書いてよいことにならない。
 */
export function relatedTitles(
  short: string,
  evidence: readonly EmojiEvidence[],
  candidates: readonly string[] = [],
): string[] {
  const seen = new Set<string>();
  return [...candidates.map(stripGeneric), ...evidence.flatMap(titlesIn)].filter((title) => {
    const key = normalizeForMatch(title);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return isSubtitleOf(title, short) || evidence.some((item) => statesAbbreviation(item, title, short));
  });
}

/** 題名を裏付ける根拠。short を渡すと、略称の関係ではその根拠が略称だと書いているものだけを数える。 */
export function titleSupport(
  title: string,
  evidence: readonly EmojiEvidence[],
  short?: string,
): EmojiEvidence[] {
  if (short && !isSubtitleOf(title, short)) return evidence.filter((item) => statesAbbreviation(item, title, short));
  return evidence.filter((item) => attests(item, title));
}

/**
 * 根拠の中の名前が、別の長い題名の一部としてだけ書かれているのでないか。
 * 『機動戦士ガンダム 水星の魔女』だけを書いた根拠は、『機動戦士ガンダム』（別の作品）の裏付けにならない。
 * 長い題名の後ろの部分（「水星の魔女」）は短い題名なので認める。known は根拠に題名として書かれたもの、
 * rest は、いま確かめている長い題名の残り（「ジョジョの奇妙な冒険 第五部 黄金の風」の「第五部 黄金の風」）で、
 * それに続く形は同じ作品なので認める。
 */
export function namedOnItsOwn(item: EmojiEvidence, name: string, known: readonly string[], rest = ""): boolean {
  const plain = (value: string) => normalizeForMatch(value).replace(/[#＃]/g, "");
  const text = plain(textOf(item));
  const target = plain(name);
  if (!target) return false;
  const remainder = plain(rest);
  const longer = [...new Set(known.map(plain))].flatMap((title) => {
    const at = title.indexOf(target);
    const tail = at < 0 ? "" : title.slice(at + target.length);
    return tail && !(remainder && remainder.includes(tail)) ? [{ title, at }] : [];
  });
  for (let i = text.indexOf(target); i >= 0; i = text.indexOf(target, i + 1))
    if (!longer.some(({ title, at }) => i >= at && text.startsWith(title, i - at))) return true;
  return false;
}

/** 根拠に題名として書かれているもの全部。 */
export const writtenTitles = (evidence: readonly EmojiEvidence[]): string[] => [...new Set(evidence.flatMap(titlesIn))];

/** 片方がもう片方の短い題名か（正式名の後ろの部分か、根拠が略称だと書いているもの）。 */
export const isShortFormOf = (short: string, title: string, evidence: readonly EmojiEvidence[]): boolean =>
  !sameName(short, title) &&
  (normalizeForMatch(title).endsWith(normalizeForMatch(short)) ||
    evidence.some((item) => statesAbbreviation(item, title, short)));

/** 短い題名そのものの記事が Wikipedia にある（それが正式名なので広げない）。 */
export const isStandaloneTitle = (short: string, evidence: readonly EmojiEvidence[]): boolean =>
  evidence.some((item) => isWikipedia(item) && sameName(articleHead(item), short));

/**
 * 第2段階。第1段階に使っていない根拠だけで、正式名を1つに決められるときに返す。
 * 正式名の候補が2つ以上裏付けられたら、どれか選べないので広げない。
 */
export function expandTitle(
  short: string,
  stageOne: readonly number[],
  evidence: readonly EmojiEvidence[],
  candidates: readonly string[] = [],
): { title: string; evidence: number[] } | undefined {
  // 副題は、それ自体が題名なら広げない。略称は根拠が明言しているので見ない（「SAO」のような略称には
  // 曖昧さ回避のページがある）。
  const standalone = isStandaloneTitle(short, evidence);
  const fresh = evidence.filter((item) => !stageOne.includes(item.id));
  const supported = relatedTitles(short, evidence, candidates)
    .filter((title) => !standalone || !isSubtitleOf(title, short))
    .map((title) => ({ title, items: titleSupport(title, fresh, short) }))
    .filter(({ items }) => enoughSupport(items));
  // 「ガンダム 水星の魔女」と「機動戦士ガンダム 水星の魔女」のように、片方がもう片方の縮めた形なら長いほう。
  const longest = supported.filter(
    ({ title }) =>
      !supported.some((other) => other.title !== title && containsName(other.title, title)),
  );
  if (longest.length !== 1) return undefined;
  const [{ title, items }] = longest;
  return { title, evidence: items.map((item) => item.id) };
}
