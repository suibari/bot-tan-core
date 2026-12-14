/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-23）の候補づくり。DB に依存しない純粋な計算だけを置く。
 *
 * 候補は機械的に拾い、最終選考と一言は LLM が文脈を見て決める（bot_brain の generateWrappedBuzzwords）。
 * ここでは「ポジティブな投稿でよく使った、その人らしい言葉・言い回し」を拾う。頻度だけで並べると
 * 「好き」「ありがとう」のような誰でも使う言葉ばかりになるため、ほかの利用者があまり使わない言葉ほど
 * 高く評価し（TF-IDF の考え方）、汎用的なポジティブワードは外す。ネガティブな言葉・つらい時期の言葉も外す。
 */

import {
  isCountableWord,
  localParts,
  stripNonWords,
  weekStartOf,
  type WrappedPostInput,
  type WrappedWeek,
} from "./wrappedStats.js";

/** ポジティブな投稿がこれより少なければ流行語大賞を出さない。 */
export const BUZZWORD_MIN_POSITIVE_POSTS = 5;
/** 候補にする言葉が出てくるポジティブな投稿の最小件数。 */
export const BUZZWORD_MIN_TERM_POSTS = 3;
/** ポジティブな投稿がこれより少ない人は、中立の投稿も材料にし、2件の投稿に出た言葉から拾う。 */
export const BUZZWORD_SMALL_POSITIVE_POSTS = 150;
export const BUZZWORD_MAX_CANDIDATES = 40;
/** 大賞1語とノミネート2語。 */
export const BUZZWORD_MAX_AWARDS = 3;
/** ほかの人も使うが本人がよく話題にする名前（作品名など）を、候補に足す上限。 */
export const BUZZWORD_MAX_FAVORITES = 5;
const EXCERPTS_PER_TERM = 3;
const EXCERPT_RADIUS = 45;
/** その言葉が出た気分の読める投稿のうち、マイナスの割合がこれ以上なら外す。 */
const NEGATIVE_SHARE = 1 / 3;
/** 週の気分の中央値がこれ以下なら「つらい週」。 */
const TOUGH_WEEK_MEDIAN = -1;
/** その言葉が出た投稿のうち、つらい週の割合がこれ以上なら外す。 */
const TOUGH_WEEK_SHARE = 0.5;
/** 気分によらず、言葉そのものが否定的なもの。部分一致で外す。 */
const NEGATIVE_FRAGMENTS = [
  "つら", "辛い", "しんど", "疲れ", "つかれ", "不安", "憂鬱", "鬱", "死", "病", "痛", "泣", "悲し", "かなし",
  "寂し", "さみし", "さびし", "嫌い", "嫌な", "最悪", "無理", "苦し", "くるし", "怖", "ムカ", "腹立", "イライラ",
  "落ち込", "凹", "悩", "体調", "風邪", "寝不足", "眠れ", "不調", "失敗", "後悔", "頭痛", "孤独", "絶望", "ストレス", "アル中",
];
const NEGATIVE_ENGLISH = /^(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|cry\w*|worst|angry|stress\w*|hurt\w*|ill)$/;
const NEGATIVE_ENGLISH_IN_TEXT = /\b(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|worst|angry|stress\w*|hurt\w*)\b/i;

/**
 * 誰でも使う、汎用的なポジティブワード。これだけでは「その人らしい言葉」にならないので候補にしない
 * （2026-12-14 オーナー判定：「好き／つながり／肯定」は汎用的すぎて面白くない）。
 * 言い回しの一部としては残す（「ねこ好き」は候補になる）。
 */
/**
 * 文をつなぐだけの言葉（機能語）。言い回しを優先して並べると上に来やすいが、その人らしさは無いので外す。
 * 「という〜」「を〜」で始まるものも同じ理由で外す（looksLikeFunctionWord）。
 */
const FUNCTION_WORDS = new Set([
  "にとって", "について", "によって", "として", "ところが", "ところで", "ちなみに", "もっとも", "こういう", "そういう",
  "ああいう", "どういう", "たくさん", "そのもの", "それぞれ", "いろいろ", "いろんな", "みたいな", "なんだか", "なんとなく",
  "やっぱり", "やはり", "けっこう", "わりと", "とにかく", "しっかり", "ちゃんと", "そもそも", "あらためて", "ついに",
]);
/**
 * 誰でも使う形容・強調・ネットの決まり文句。汎用的なポジティブワードとこれらだけでできた言い回し
 * （「好きすぎる」「ほんとすき」「とてもいい」「すぎて草」）は、その人しか書かない形でも汎用的とみなす（オーナー判定、2026-12-14）。
 */
const GENERIC_PARTS = [
  "おもしろい", "面白い", "すばらしい", "素晴らしい", "すばらしさ", "美しい", "きれい", "綺麗", "かっこいい", "やばい", "エモい",
  "尊い", "いい", "良い", "よい", "ほんとうに", "ほんとに", "本当に", "ほんとう", "本当", "ほんと", "とても", "すごく", "めっちゃ",
  "めちゃくちゃ", "まじで", "まじ", "マジ", "かなり", "すぎる", "すぎて", "すぎ", "過ぎる", "過ぎ", "草", "ｗ", "w",
  "感じ", "みたいな", "みたい", "こんな", "そんな", "あんな", "かも", "だけど", "けど", "だから", "こそ", "かな", "思う", "思",
  "してやる", "やる", "してる", "している", "しちゃう", "しまう", "して",
  "みなさん", "皆さん", "よろしく", "お願い", "いたします", "致します", "します",
];
const GENERIC_WORDS_LONGEST_FIRST = (() => {
  const all = new Set<string>();
  return () => {
    if (!all.size) for (const w of [...GENERIC_POSITIVE, ...GENERIC_PARTS]) all.add(w);
    return [...all].sort((a, b) => b.length - a.length);
  };
})();

/** 汎用語・強調・決まり文句と、助詞（ひらがな1〜2文字）を除くと何も残らないか。 */
/**
 * よく使われる英単語。英語の投稿では、これらだけでできた単語・言い回し（「and not」「again」「so good」）は
 * Nagi の利用者が少なく珍しく見えても、その人らしさが無いので汎用とみなす。
 */
const COMMON_ENGLISH = new Set(
  `a about above across actually after again against ago ahead all almost alone along already also although always am among an and another any anyone anything anyway anywhere are aren't around as ask asked at away back bad be became because become been before began begin behind being believe below best better between big bit both bring but buy by call called came can can't cannot care case cause certain change check clear close come comes coming could couldn't day days did didn't different do does doesn't doing don't done down during each early easy either else end enough entire especially even ever every everyone everything exactly except fact far feel feeling feels felt few find fine first for found free from full fun funny gave get gets getting give given go goes going gone good got great guess had hadn't half happen happened happening happens hard has hasn't have haven't having he he's head hear heard help her here here's hers herself high him himself his hold home hope how however huge i i'd i'll i'm i've idea if important in instead into is isn't it it's its itself just keep kind kinda knew know known last late later least leave left less let let's life like liked likes line little live long look looked looking looks lot lots love loved made main make makes making man many may maybe me mean means meant might mind mine more most mostly move much must my myself name need needed needs never new next nice no nobody none nor not nothing now of off often oh ok okay old on once one ones only or other others our ours out over own part people perhaps person place play played playing point post posted posts pretty probably put quite rather read real really reason right said same saw say saying says see seem seemed seems seen self send sent set she she's should shouldn't show side since small so some someone something sometimes somewhere soon sort start started stay still stop stuff such sure take taken talk talking tell than thank thanks that that's the their theirs them themselves then there there's these they they're thing things think thinking this those though thought through time times to today together too took top toward tried true try trying turn two under understand until up upon us use used using usually very via want wanted wants was wasn't watch watching way ways we we're we've week well went were weren't what what's whatever when where whether which while who whole whom whose why will wish with within without won't wonder word words work worked works world would wouldn't wow yeah year years yes yet you you'd you'll you're you've your yours yourself able amazing awesome beautiful cool cute excited exciting enjoy enjoyed glad happy lovely nice wonderful lol lmao omg idk tbh btw imo yup nope hey hi hello thx pls please sorry game games video videos thing music song songs movie show art picture photo image link site app website account bot dev version update feature character characters story friend friends`.split(" "),
);

export function isGenericExpression(term: string): boolean {
  const lower = term.toLowerCase();
  if (/^[a-z0-9'’ -]+$/.test(lower)) return lower.split(/[\s-]+/).filter(Boolean).every((word) => COMMON_ENGLISH.has(word));
  let rest = term.toLowerCase();
  for (const word of GENERIC_WORDS_LONGEST_FIRST()) rest = rest.split(word).join(" ");
  return rest
    .split(/\s+/)
    .filter(Boolean)
    .every((piece) => /^[\p{Script=Hiragana}ー]{1,2}$/u.test(piece));
}

/** Nagi と botたん自身の名前。botたんが自分やこのサービスの名前を表彰するのは不自然なので外す。 */
export const SELF_NAMES = /botたん|bot-tan|ボットたん|nagi|全肯定/iu;

const looksLikeFunctionWord = (unit: string) =>
  FUNCTION_WORDS.has(unit) || /^(という|といった|を|にとって|として|について)/u.test(unit);

const GENERIC_POSITIVE = new Set([
  "好き", "大好き", "すき", "だいすき", "ありがとう", "ありがとうございます", "感謝", "楽しい", "たのしい", "楽しみ",
  "楽しかった", "うれしい", "嬉しい", "うれしかった", "嬉しかった", "最高", "素敵", "すてき", "すごい", "凄い",
  "かわいい", "可愛い", "よかった", "良かった", "おめでとう", "幸せ", "しあわせ", "つながり", "肯定", "全肯定",
  "大切", "大事", "元気", "笑顔", "応援", "がんばる", "頑張る", "頑張った", "がんばった", "おいしい", "美味しい",
  "love", "happy", "fun", "thanks", "thank", "great", "nice", "cute", "good", "awesome", "amazing", "wonderful",
]);

export type BuzzwordRarity = "only" | "rare" | "common";

/**
 * ほかの利用者がその言葉をどれだけ使っているか。12/25 24:00 の固定時に、その年の全員の公開投稿から作る。
 * usersByTerm は、その言葉（言い回し）を1回以上使った利用者の数（本人を含む）。
 */
export type BuzzwordBackground = { users: number; usersByTerm: Map<string, number> };

export type BuzzwordTimeOfDay = "morning" | "daytime" | "evening" | "night";

export type BuzzwordCandidate = {
  term: string;
  /** その言葉を使ったポジティブな投稿の抜粋（言葉の前後を切り出したもの。年間に散らして数件）。 */
  excerpts: string[];
  /** よく使った月（1〜12、多い順に最大3つ）。 */
  months: number[];
  /** 使った投稿の半分以上が同じ時間帯なら、その時間帯。 */
  timeOfDay?: BuzzwordTimeOfDay;
  /** ほかの利用者と比べた珍しさ。only: 本人しか使っていない / rare: ほとんど使われていない。 */
  rarity?: BuzzwordRarity;
};

/** 流行語大賞の材料。集計と同じ時点で固定する（SEASON-04）。 */
export type WrappedBuzzwordInput = {
  japanese: boolean;
  /** その人らしさ（ポジティブな投稿での多さ×ほかの人と比べた珍しさ）の高い順。 */
  candidates: BuzzwordCandidate[];
};

/** 保存・応答する流行語大賞の1語。先頭が大賞。 */
export type WrappedBuzzword = { term: string; comment: string };

const KATAKANA_ONLY = /^[\p{Script=Katakana}ー・]+$/u;

/**
 * 流行語大賞の言葉の切り出し。extractWords と同じ単語境界だが、続けて書かれたカタカナの語は
 * 1つにつなぐ（Intl.Segmenter は「ガンダム」を「ガン」「ダム」に切ることがあり、断片が候補に残るため）。
 */
export function extractBuzzwordTerms(text: string): string[] {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const terms: string[] = [];
  let katakana = "";
  const flush = () => {
    if (katakana && isCountableWord(katakana)) terms.push(katakana);
    katakana = "";
  };
  for (const segment of segmenter.segment(stripNonWords(text))) {
    const word = segment.segment.trim().toLowerCase();
    if (segment.isWordLike && word && KATAKANA_ONLY.test(word)) {
      katakana += word;
      continue;
    }
    flush();
    if (segment.isWordLike && isCountableWord(word)) terms.push(word);
  }
  flush();
  return terms;
}

const HIRAGANA = /^[\p{Script=Hiragana}ー]+$/u;
const LATIN = /^[a-z0-9'’-]+$/;
const PHRASE_MIN = 3;
const PHRASE_MAX = 16;
/** 言い回しにつなぐ語の数の上限。フレーズ（「〇〇を△△する」）も拾えるよう4語まで。 */
const PHRASE_WORDS = 4;

type Token = { text: string; word: boolean };

/** 単語境界で区切った語の並び（続けて書かれたカタカナは1語）。区切り記号は word: false。 */
function tokenize(text: string): Token[] {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const tokens: Token[] = [];
  for (const segment of segmenter.segment(stripNonWords(text))) {
    const raw = segment.segment.toLowerCase();
    const word = raw.trim();
    const last = tokens[tokens.length - 1];
    if (segment.isWordLike && word && KATAKANA_ONLY.test(word) && last?.word && KATAKANA_ONLY.test(last.text)) {
      last.text += word;
      continue;
    }
    // 英語の単語の間の空白1つは、言い回しの中にあってよい。
    if (!segment.isWordLike && raw === " " && last?.word && LATIN.test(last.text)) {
      tokens.push({ text: " ", word: true });
      continue;
    }
    tokens.push({ text: word, word: !!segment.isWordLike && !!word });
  }
  return tokens;
}

/** 言い回しの端に来ると切れ端に見える助詞・助動詞。ひらがな1文字はすべてこちら（「ねこ」は名詞なので残す）。 */
const PARTICLES = new Set([
  "から", "まで", "より", "って", "けど", "ので", "のに", "です", "ます", "でも", "など", "とか", "たり", "ない",
  "なり", "れる", "られ", "させ", "たい", "てる", "でる", "した", "して", "する", "され", "いる", "ある", "なる",
  "だっ", "でし", "まし", "ませ", "しか", "こと", "もの", "よう", "そう", "だけ", "ほど", "くらい", "ぐらい",
]);
/** 英語の言い回しの端に来ると切れ端に見える語（「in gamma」「your fault」「unfair to」）。 */
const ENGLISH_EDGES = new Set(
  "a an the in on at to of for from by with as into about my your his her its our their it this that and or but so is are was i you we they me".split(" "),
);
const weakEdge = (token: string) =>
  token === " " ||
  (HIRAGANA.test(token) && ([...token].length === 1 || PARTICLES.has(token))) ||
  ENGLISH_EDGES.has(token);

/** 言い回しの終わりに来ると、続きのある切れ端になる形式名詞（「艦これの方|は」）。 */
const FORMAL_NOUN_ENDS = new Set(["方", "事", "こと", "時", "とき", "ところ", "ため", "もの", "感じ"]);

/** 言い回しの頭に来ると、その人らしさではなく文の書き出しになる語（「自分はBluesky」「この記事」）。 */
const PHRASE_STARTERS = new Set([
  "自分", "この", "その", "あの", "どの", "これ", "それ", "あれ", "私", "わたし", "僕", "俺", "今日", "今回",
  // 形式名詞で始まると、前の言葉から切り離された切れ端になる（「艦これの|方はE5」）。
  "方", "事", "こと", "時", "とき", "ところ", "感じ", "人", "ため", "もの",
]);

const HIRAGANA_CHAR = /^\p{Script=Hiragana}$/u;
/** 名前のあとにつく呼び方。言い回しの頭に来ると「ルーチェ|ちゃんがまじ」のような切れ端になる。 */
const NAME_SUFFIXES = new Set(["ちゃん", "さん", "くん", "君", "様", "さま", "氏", "たち", "達"]);
const KANJI_CHAR = /^\p{Script=Han}$/u;
const KATAKANA_CHAR = /^[\p{Script=Katakana}ー]$/u;
/**
 * 2つの文字が同じ漢字どうし・カタカナどうしで続いているか。Intl.Segmenter は「頑|張|って|乗り|越|え」「出勤|日」のように
 * 1語の途中でも切るので、ここで切ると言葉の途中になる。
 */
const joinsWord = (before: string | undefined, after: string | undefined) =>
  !!before && !!after && ((KANJI_CHAR.test(before) && KANJI_CHAR.test(after)) || (KATAKANA_CHAR.test(before) && KATAKANA_CHAR.test(after)));
const WORD_CHAR = /[\p{L}\p{N}ー]/u;

/**
 * ひらがなで終わる言葉が、どの投稿でも同じ続き方をしていれば、その続きまでを1つの言葉にする。
 * 単語境界の切り方で「超かぐ|や|姫」のように作品名の途中で切れるため。続きがひらがなで終わるだけなら
 * （「カレー|を」のような助詞）伸ばさない。
 */
export function completeFragment(term: string, texts: string[]): string {
  return completeRight(completeLeft(term, texts), texts);
}

/**
 * どの投稿でも、言葉の直前に同じ英字・カタカナ・漢字が続いていれば、そこまでを1つの言葉にする
 * （英字とかなの境目で「bot|たんのお部屋」と切れるため）。ひらがなは助詞なので伸ばさない。
 */
function completeLeft(term: string, texts: string[]): string {
  if (texts.length < 2) return term;
  const befores = texts.map((text) => {
    const lower = text.toLowerCase();
    const at = lower.indexOf(term);
    return at < 0 ? "" : lower.slice(0, at);
  });
  let head = "";
  for (let i = 1; i <= PHRASE_MAX; i += 1) {
    const prev = befores[0].at(-i);
    if (!prev || !WORD_CHAR.test(prev) || HIRAGANA_CHAR.test(prev) || befores.some((b) => b.at(-i) !== prev)) break;
    head = prev + head;
  }
  return head && [...head + term].length <= PHRASE_MAX + 3 ? head + term : term;
}

function completeRight(term: string, texts: string[]): string {
  if (!HIRAGANA_CHAR.test([...term].at(-1) ?? "") || texts.length < 2) return term;
  const rests = texts.map((text) => {
    const lower = text.toLowerCase();
    const at = lower.indexOf(term);
    return at < 0 ? "" : lower.slice(at + term.length);
  });
  let tail = "";
  for (let i = 0; i < PHRASE_MAX; i += 1) {
    const next = rests[0][i];
    if (!next || !WORD_CHAR.test(next) || rests.some((rest) => rest[i] !== next)) break;
    tail += next;
  }
  // 続きの最後がひらがな以外になる位置まで（「や姫」は採るが「を」「って」は採らない）。
  // 削った先が送りがな（「よろしく|お願|いします」「や姫を|観|たい」）なら言葉の途中なので、その漢字の手前まで戻す。
  for (;;) {
    while (tail && HIRAGANA_CHAR.test([...tail].at(-1)!)) tail = tail.slice(0, -1);
    const after = rests[0][tail.length];
    if (!tail || !KANJI_CHAR.test([...tail].at(-1)!) || !after || !HIRAGANA_CHAR.test(after) || BREAK_AFTER.has(after)) break;
    while (tail && KANJI_CHAR.test([...tail].at(-1)!)) tail = tail.slice(0, -1);
  }
  return tail && [...term + tail].length <= PHRASE_MAX + 3 ? term + tail : term;
}

/** 言葉のあとに続いても、そこで言葉が切れているとみなせるひらがな（助詞など）。 */
const BREAK_AFTER = new Set([..."をがにはでともへやよねなかわぞさ", ...PARTICLES]);

/**
 * 次の語に続けて書かれていて、そこで切ると活用の途中（「おわっ|た」「仕込|んだ」「おい|しかっ」）になるか。
 */
const cutsMidWord = (last: string, next: Token | undefined) => {
  if (last.endsWith("っ") || (next?.word && next.text.startsWith("っ"))) return true;
  if (next?.word && joinsWord([...last].at(-1), [...next.text][0])) return true;
  if (!next?.word || !HIRAGANA.test(next.text)) return false;
  // ひらがなの語のあとにひらがなが続くときは、1文字の助詞だけを切れ目とみなす（「おい|しか|っ|た」）。
  if (HIRAGANA.test(last)) return !(next.text.length === 1 && BREAK_AFTER.has(next.text));
  return !BREAK_AFTER.has(next.text) && !BREAK_AFTER.has(next.text[0]);
};

/**
 * 前の語に続けて書かれていて、ここから始めると言葉の途中（「頑|張って」「お|やつ」）や、
 * 形容詞に修飾された名詞の切れ端（「早い|時刻の出勤日」）になるか。
 */
const startsMidWord = (prev: Token | undefined, text: string) => {
  if (!prev?.word || prev.text === " ") return false;
  const before = [...prev.text].at(-1)!;
  if (joinsWord(before, [...text][0])) return true;
  if (prev.text === "お" || prev.text === "ご") return true;
  return before === "い" && !HIRAGANA.test(prev.text);
};

/**
 * 短い言い回し（続けて書かれた2〜3語）。「ねこ好き」「しか勝たん」「〇〇すぎる」のような、
 * 単語に切ると消えてしまうその人らしさを拾う。端が助詞だけのものや、短すぎ・長すぎるものは除く。
 */
export function extractBuzzwordPhrases(text: string): string[] {
  const tokens = tokenize(text);
  const phrases: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    let phrase = tokens[i].text;
    let words = 1;
    const honorific = (tokens[i].text === "お" || tokens[i].text === "ご") && !!tokens[i + 1]?.word;
    if (!tokens[i].word || (weakEdge(tokens[i].text) && !honorific) || PHRASE_STARTERS.has(tokens[i].text)) continue;
    if (NAME_SUFFIXES.has(tokens[i].text) || startsMidWord(tokens[i - 1], tokens[i].text)) continue;
    for (let j = i + 1; j < tokens.length && words < PHRASE_WORDS; j += 1) {
      if (!tokens[j].word) break;
      phrase += tokens[j].text;
      if (tokens[j].text === " ") continue;
      words += 1;
      const length = [...phrase].length;
      if (length > PHRASE_MAX) break;
      if (weakEdge(tokens[j].text) || FORMAL_NOUN_ENDS.has(tokens[j].text) || length < PHRASE_MIN) continue;
      if (cutsMidWord(tokens[j].text, tokens[j + 1])) continue;
      if (HIRAGANA.test(phrase) && length < 5) continue;
      if (!isCountableWord(phrase)) continue;
      phrases.push(phrase);
    }
  }
  return phrases;
}

const KAOMOJI = /[(（][^()（）\n]{1,12}[)）]/gu;
const SYMBOL = /[^\p{L}\p{N}\s]/u;

/**
 * 顔文字（「(｀・ω・´)」「(笑)」のような括弧でくくった短い表情）。Intl.Segmenter では記号が単語にならず消えるため、
 * 別に拾う。中身に記号を含むか、2文字以下のもの（「(笑)」「(仮)」）だけ。
 */
export function extractKaomoji(text: string): string[] {
  return [...stripNonWords(text).matchAll(KAOMOJI)]
    .map((m) => m[0].toLowerCase())
    .filter((k) => {
      const inner = [...k].slice(1, -1).join("");
      return SYMBOL.test(inner) || [...inner.trim()].length <= 2;
    })
    .filter((k) => [...k.slice(1, -1).trim()].length > 0);
}

/**
 * ハッシュタグ（「#月曜日撲滅委員会」「#Nagiポケモン部」）。その人が作った独自のタグは、その人らしい言い回しになる。
 * stripNonWords は単語の集計のためにタグを消すので、ここで元の文から拾う。
 */
const HASHTAG = /(?:^|\s)[#＃]([^\s#＃]{2,20}?)(?=[\s、。！？!?.,…]|$)/gu;
export function extractHashtags(text: string): string[] {
  return [...text.matchAll(HASHTAG)]
    .map((m) => m[1].replace(/[、。！？!?.,…]+$/u, "").toLowerCase())
    .filter((tag) => isCountableWord(tag) || /\p{Script=Han}|\p{Script=Katakana}/u.test(tag))
    .map((tag) => `#${tag}`);
}

/**
 * 英語圏の顔文字（「=w=」「>_<」「^^」「uwu」）。括弧を使わないので extractKaomoji では拾えない。
 */
const EMOTICON = /(?<![\p{L}\p{N}])(=w=|[=^>;tT][wωoO_.][=^<;tT]|\^\^|uwu|owo|xd)(?![\p{L}\p{N}])/giu;
export function extractEmoticons(text: string): string[] {
  return [...stripNonWords(text).matchAll(EMOTICON)].map((m) => m[1].toLowerCase());
}

/**
 * 口ぐせ・言い回し・顔文字らしい単位（ひらがなを含む4文字以上か、顔文字）。流行語大賞は大きな名詞より
 * その人の言い回しを優先する方針（2026-12-14、オーナー判定）なので、候補の並びで少し前に出す。
 */
const EXPRESSION_BOOST = 1.5;
function looksLikeExpression(term: string): boolean {
  if (/^[(（].*[)）]$/u.test(term) || term.startsWith("#") || !/[\p{L}\p{N}]{2}/u.test(term)) return true;
  return [...term].length >= 4 && /\p{Script=Hiragana}/u.test(term);
}

/**
 * 短いほうの言葉が、長いほうの一部としてではなく単独でも抜粋に出てくるか（「超かぐや姫」と、その略し方の「超かぐ」）。
 * 単独で使っているなら、略し方や口ぐせとして別の言葉とみなす。
 */
function standsAlone(a: { term: string; excerpts: string[] }, b: { term: string; excerpts: string[] }): boolean {
  const [short, long] = a.term.length <= b.term.length ? [a, b] : [b, a];
  if (short.term === long.term) return false;
  return short.excerpts.some((e) => {
    const lower = e.toLowerCase();
    return lower.includes(short.term) && lower.split(long.term).join("").includes(short.term);
  });
}

/**
 * Nagi・botたん自身の名前か。ハッシュタグは、名前のほかに中身があれば（「#Nagiラーメン部」のような Nagi の部活）
 * その人の活動なので残し、名前だけのタグ（「#nagi」「#全肯定botたん」）は除く。
 */
export function mentionsSelf(term: string): boolean {
  if (!term.startsWith("#")) return SELF_NAMES.test(term);
  // Nagi・botたんの開発報告のタグ（「#Nagi開発部」）は、その人の言葉ではなくサービス自身の話。
  if (SELF_NAMES.test(term) && term.includes("開発")) return true;
  const rest = term.slice(1).replace(new RegExp(SELF_NAMES.source, "giu"), "").replace(/[の_\-・]/gu, "");
  return [...rest].length < 2;
}

/** 候補にする単位（単語と言い回し）。1つの投稿の中では重複しない。汎用的なポジティブワードは除く。 */
export function extractBuzzwordUnits(text: string): Set<string> {
  const units = new Set([
    ...extractBuzzwordTerms(text),
    ...extractBuzzwordPhrases(text),
    ...extractKaomoji(text),
    ...extractEmoticons(text),
    ...extractHashtags(text),
  ]);
  for (const unit of units)
    if (GENERIC_POSITIVE.has(unit) || looksLikeFunctionWord(unit) || mentionsSelf(unit)) units.delete(unit);
  return units;
}

/** その年の全員の公開投稿から、言葉ごとの利用者数を数える。 */
export function buildBuzzwordBackground(posts: Iterable<{ did: string; text: string }>): BuzzwordBackground {
  const byUser = new Map<string, Set<string>>();
  for (const post of posts) {
    const units = byUser.get(post.did) ?? new Set<string>();
    for (const unit of extractBuzzwordUnits(post.text)) units.add(unit);
    byUser.set(post.did, units);
  }
  const usersByTerm = new Map<string, number>();
  for (const units of byUser.values())
    for (const unit of units) usersByTerm.set(unit, (usersByTerm.get(unit) ?? 0) + 1);
  return { users: byUser.size, usersByTerm };
}

/** 珍しさを測れるだけの利用者がいないときは、頻度だけで並べる。 */
const MIN_BACKGROUND_USERS = 5;
const RARE_SHARE = 0.05;

const othersUsing = (term: string, background: BuzzwordBackground) =>
  Math.max(0, (background.usersByTerm.get(term) ?? 1) - 1);
const isCommon = (term: string, background: BuzzwordBackground) =>
  othersUsing(term, background) > Math.max(1, Math.floor(background.users * RARE_SHARE));

function isCommonCombination(term: string, background: BuzzwordBackground): boolean {
  const parts = extractBuzzwordTerms(term).filter((part) => part !== term);
  return parts.length > 0 && parts.join("").length >= [...term].length / 2 && parts.every((part) => isCommon(part, background));
}

/** 「ご機嫌」の「嫌」は否定ではないので、部分一致の前に除く。 */
const notNegative = (text: string) => text.replace(/機嫌/g, "");

export function isNegativeTerm(term: string): boolean {
  return NEGATIVE_ENGLISH.test(term) || NEGATIVE_FRAGMENTS.some((fragment) => notNegative(term).includes(fragment));
}

/** 文の中に否定的な言葉が入っているか（botたんの一言の検査に使う）。 */
export function containsNegativeWord(text: string): boolean {
  return NEGATIVE_ENGLISH_IN_TEXT.test(text) || NEGATIVE_FRAGMENTS.some((fragment) => notNegative(text).includes(fragment));
}

function timeOfDay(hour: number): BuzzwordTimeOfDay {
  if (hour >= 4 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "daytime";
  if (hour >= 17 && hour < 22) return "evening";
  return "night";
}

/** 言葉の前後だけを切り出した抜粋。言葉が見つからなければ先頭から。 */
export function buzzwordExcerpt(text: string, term: string): string {
  // ハッシュタグの抜粋では、そのタグ自体を消さない（stripNonWords はタグを消す）。
  const base = term.startsWith("#")
    ? text.replace(/https?:\/\/\S+/g, " ").replace(/(^|\s)@[\w.:-]+/g, " ").replace(/:[a-zA-Z0-9_-]{1,32}:/g, " ")
    : stripNonWords(text);
  const clean = base.replace(/\s+/g, " ").trim();
  const chars = [...clean];
  const lower = [...clean.toLowerCase()];
  const termChars = [...term];
  let at = -1;
  for (let i = 0; i + termChars.length <= lower.length; i += 1) {
    if (termChars.every((c, j) => lower[i + j] === c)) {
      at = i;
      break;
    }
  }
  const start = Math.max(0, (at < 0 ? 0 : at) - EXCERPT_RADIUS);
  const end = Math.min(chars.length, (at < 0 ? 0 : at + termChars.length) + EXCERPT_RADIUS);
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`;
}

/** 等間隔に count 件を選ぶ（年間に散らすため）。 */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]);
}

/**
 * 流行語大賞の候補（SEASON-23）。ポジティブな投稿（valence > 0）で使った言葉・言い回しを、
 * その人らしさ（ポジティブな投稿での多さ×ほかの人と比べた珍しさ）の高い順に拾う。
 * ネガティブな投稿や、つらい週（weeks の中央値が低い週）によく出てくる言葉は外す。
 * 同じものを指す単語と言い回し（「ねこ」と「ねこ好き」）は、出てくる投稿が重なっていれば長いほうだけ残す。
 * ポジティブな投稿が少なすぎれば候補を返さない。
 */
/**
 * 多くの投稿で、言葉の直前に Nagi・botたんの名前が付いているか（「botたんの|お部屋」「bot-tan|ドットコム」）。
 * そのときはbotたん自身の話の切れ端なので、その人の言葉として表彰しない。
 */
function followsSelfName(term: string, texts: string[]): boolean {
  const selfBefore = new RegExp(`(?:${SELF_NAMES.source})の?$`, "iu");
  let hits = 0;
  for (const text of texts) {
    const at = text.toLowerCase().indexOf(term);
    if (at > 0 && selfBefore.test(text.slice(Math.max(0, at - 12), at))) hits += 1;
  }
  return hits * 2 >= texts.length;
}

export function pickBuzzwordCandidates(input: {
  posts: WrappedPostInput[];
  weeks: WrappedWeek[];
  timeZone: string;
  japanese: boolean;
  background?: BuzzwordBackground;
}): WrappedBuzzwordInput {
  const empty = { japanese: input.japanese, candidates: [] };
  const positive = input.posts.filter((p) => p.valence !== null && p.valence > 0);
  if (positive.length < BUZZWORD_MIN_POSITIVE_POSTS) return empty;
  // ポジティブな投稿が少ない人は、気分が読めない・中立の投稿も材料にし、2件の投稿に出た言葉から拾う。
  // 英語で投稿する人は、ポジティブと読めた投稿が数十件しかなく、候補がほとんど残らなかったため（2026-12-15、オーナー判定）。
  const small = positive.length < BUZZWORD_SMALL_POSITIVE_POSTS;
  const minTermPosts = small ? 2 : BUZZWORD_MIN_TERM_POSTS;
  const toughWeeks = new Set(
    input.weeks.filter((w) => w.median !== undefined && w.median <= TOUGH_WEEK_MEDIAN).map((w) => w.start),
  );

  type Usage = { post: WrappedPostInput; positive: boolean; neutral: boolean; tough: boolean; hour: number; month: number };
  const usages = new Map<string, Usage[]>();
  for (const post of [...input.posts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const local = localParts(post.createdAt, input.timeZone);
    const usage = {
      post,
      positive: post.valence !== null && post.valence > 0,
      neutral: post.valence === null || post.valence === 0,
      tough: toughWeeks.has(weekStartOf(local.date)),
      hour: local.hour,
      month: Number(local.date.slice(5, 7)),
    };
    // 1つの投稿で同じ言葉を何度使っても1回と数える。
    for (const term of extractBuzzwordUnits(post.text)) usages.set(term, [...(usages.get(term) ?? []), usage]);
  }

  const background =
    input.background && input.background.users >= MIN_BACKGROUND_USERS ? input.background : undefined;
  const candidates: Array<BuzzwordCandidate & { score: number; count: number }> = [];
  const commons: typeof candidates = [];
  for (const [unit, all] of usages) {
    const good = all.filter((u) => u.positive || (small && u.neutral));
    // 中立の投稿も材料にするときも、うれしい場面の言葉にするため、ポジティブな投稿に1回は出ていること。
    if (good.length < minTermPosts || !good.some((u) => u.positive) || isNegativeTerm(unit)) continue;
    const term = unit.startsWith("#") ? unit : completeFragment(unit, good.map((u) => u.post.text));
    if (mentionsSelf(term) || isGenericExpression(term) || followsSelfName(term, good.map((u) => u.post.text))) continue;
    const moody = all.filter((u) => u.post.valence !== null);
    const negative = moody.filter((u) => (u.post.valence ?? 0) < 0).length;
    if (moody.length && negative / moody.length >= NEGATIVE_SHARE) continue;
    if (all.filter((u) => u.tough).length / all.length >= TOUGH_WEEK_SHARE) continue;

    const monthCounts = new Map<number, number>();
    const timeCounts = new Map<BuzzwordTimeOfDay, number>();
    for (const u of good) {
      monthCounts.set(u.month, (monthCounts.get(u.month) ?? 0) + 1);
      timeCounts.set(timeOfDay(u.hour), (timeCounts.get(timeOfDay(u.hour)) ?? 0) + 1);
    }
    const [peakTime, peakCount] = [...timeCounts].sort((a, b) => b[1] - a[1])[0];
    const excerpts: string[] = [];
    for (const u of spread(good, EXCERPTS_PER_TERM)) {
      const text = buzzwordExcerpt(u.post.text, term);
      if (text && !excerpts.includes(text)) excerpts.push(text);
    }
    // 本人を除いた、その言葉を使った利用者の数。
    const others = background ? othersUsing(term, background) : 0;
    const idf = background ? Math.log(background.users / (others + 1)) : 1;
    const rarity: BuzzwordRarity | undefined = !background
      ? undefined
      : others === 0
        ? "only"
        : !isCommon(term, background)
          ? "rare"
          : "common";
    // ほかの利用者もよく使う言葉は、その人らしさが無いので候補にしない（オーナー判定、2026-12-14）。
    // ただし、その人がよく話題にする作品名などの名前（ひらがなを含まない言葉）は、ノミネート枠のために少しだけ残す（下で投稿の多い順に足す）。
    if (rarity === "common" && /\p{Script=Hiragana}/u.test(term)) continue;
    // 言い回しは、組み立てている単語がどれもほかの人もよく使うものなら、ありふれた組み合わせとみなす（「ゲームのアイデア」）。
    if (background && isCommonCombination(term, background)) continue;
    (rarity === "common" ? commons : candidates).push({
      term,
      count: good.length,
      // 珍しさを強く効かせるため idf を二乗する。
      score: Math.log2(1 + good.length) * Math.max(idf, 0.05) ** 2 * (looksLikeExpression(term) ? EXPRESSION_BOOST : 1),
      ...(rarity ? { rarity } : {}),
      excerpts,
      months: [...monthCounts]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 3)
        .map(([month]) => month),
      ...(peakCount * 2 >= good.length ? { timeOfDay: peakTime } : {}),
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.term.localeCompare(b.term));
  const accepted: typeof candidates = [];
  for (const candidate of candidates) {
    if (accepted.length >= BUZZWORD_MAX_CANDIDATES) break;
    // 片方がもう片方を含み、出てくる投稿の数が近ければ同じものとみなし、長い（具体的な）ほうを残す。
    const at = accepted.findIndex(
      (a) =>
        (a.term.includes(candidate.term) || candidate.term.includes(a.term)) &&
        Math.min(a.count, candidate.count) / Math.max(a.count, candidate.count) >= 0.6 &&
        !standsAlone(a, candidate),
    );
    if (at < 0) accepted.push(candidate);
    else if ([...candidate.term].length > [...accepted[at].term].length) accepted[at] = candidate;
  }
  // よく話題にする作品名などは、ほかの人も使う言葉でも、その人にとって大事なことがある。投稿の多い順に少しだけ
  // 加え、選考ではノミネート枠にだけ入れる（オーナー判定、2026-12-14）。
  for (const common of commons.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))) {
    if (accepted.filter((a) => a.rarity === "common").length >= BUZZWORD_MAX_FAVORITES) break;
    if (accepted.some((a) => a.term.includes(common.term) || common.term.includes(a.term))) continue;
    accepted.push(common);
  }
  return {
    japanese: input.japanese,
    candidates: accepted.map(({ score: _score, count: _count, ...candidate }) => candidate),
  };
}
