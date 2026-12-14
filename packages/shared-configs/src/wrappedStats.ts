/**
 * ふりかえり（nagi_client openspec SEASON-04/05）の集計。DB に依存しない純粋な計算だけを置く。
 *
 * 入力は「その年の公開投稿」「送ったリアクション」「本人から他の人への関わり」。
 * こっそり投稿を除くのは呼び出し側の責任。
 * ここでは件数を数えるが、どの数値を誰に見せるかは AppView の応答で決める
 * （本人には言葉・絵文字の回数だけ、シェアした画面には一切出さない）。
 */

import { WRAPPED_TOP_EMOJIS, WRAPPED_TOP_PEOPLE, WRAPPED_TOP_WORDS } from "./seasonalEvents.js";

export type WrappedPostInput = {
  text: string;
  /** レコードの facets。カスタム絵文字（Bluemoji）の参照を拾う。 */
  facets?: unknown;
  createdAt: Date;
  /** 本人の修正を優先した気分（-5〜+5）。気分が読み取れなかった投稿は null。 */
  valence: number | null;
};

export type WrappedReactionInput = {
  emoji: string;
  emojiUri: string | null;
};

/** 本人から他の人への関わり（リアクション・返信・引用の1回）。 */
export type InteractionEvent = { targetDid: string; at: Date };
export type InteractionRank = { did: string; count: number; latest: number };

/**
 * 関わった相手の順位。日記の「関わった人」とふりかえりの「よく関わった人」で共有する。
 * 回数の多い順、同数なら最後に関わった時刻の新しい順、それでも並べば DID 順。
 */
export function rankInteractionTargets(
  events: InteractionEvent[],
  selfDid: string,
  limit: number,
): InteractionRank[] {
  const totals = new Map<string, { count: number; latest: number }>();
  for (const event of events) {
    if (event.targetDid === selfDid) continue;
    const at = event.at.getTime();
    const current = totals.get(event.targetDid);
    totals.set(event.targetDid, {
      count: (current?.count ?? 0) + 1,
      latest: Math.max(current?.latest ?? 0, at),
    });
  }
  return [...totals]
    .sort(
      ([leftDid, left], [rightDid, right]) =>
        right.count - left.count || right.latest - left.latest || leftDid.localeCompare(rightDid),
    )
    .slice(0, limit)
    .map(([did, { count, latest }]) => ({ did, count, latest }));
}

export type WrappedWeek = {
  /** 週の初日（月曜）"YYYY-MM-DD"（本人のタイムゾーン）。 */
  start: string;
  /** その週の気分の中央値と中央50%帯。気分の読み取れた投稿が無ければ付かない。 */
  median?: number;
  q1?: number;
  q3?: number;
};

export type WrappedTermCount = { term: string; count: number };
export type WrappedEmojiCount = {
  /** Unicode 絵文字、またはカスタム絵文字の ":name:"。 */
  emoji: string;
  /** カスタム絵文字の blue.moji.collection.item の AT-URI。 */
  emojiUri?: string;
  count: number;
};

export type WrappedStats = {
  /** 集計の起点と終点（本人のタイムゾーンの日付）。 */
  from: string;
  to: string;
  timeZone: string;
  postCount: number;
  weeks: WrappedWeek[];
  /** 0〜23時の投稿数。 */
  hours: number[];
  /** 月〜日の投稿数（本人のタイムゾーン）。この項目より前に作った集計には無い。 */
  weekdays?: number[];
  words: WrappedTermCount[];
  emojis: WrappedEmojiCount[];
  /** よく関わった人（本人から多く関わった順）。この項目より前に作った集計には無い。 */
  people?: WrappedPersonCount[];
};

export type WrappedPersonCount = { did: string; count: number };

/** 指定タイムゾーンでの日付と時。Intl が知らないゾーンなら Asia/Tokyo に倒す。 */
export function localParts(date: Date, timeZone: string): { date: string; hour: number; weekday: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    }).formatToParts(date);
  } catch {
    return localParts(date, "Asia/Tokyo");
  }
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")) % 24,
    weekday,
  };
}

/** "YYYY-MM-DD" に日数を足す。 */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** その日が属する週の月曜。 */
export function weekStartOf(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

/** 線形補間の分位点。sorted は昇順。 */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/*
 * 言葉の抽出。形態素解析器は入れず Intl.Segmenter の単語境界を使う。
 * 助詞・助動詞の多くはひらがな3文字以下なので落とし、よく出る機能語は除外語で落とす。
 */
const STOP_WORDS = new Set([
  // 日本語の機能語・言いよどみ
  "ください", "ている", "でした", "ました", "ません", "けれど", "だけど", "なんか", "やっぱり",
  "ところ", "みたい", "かもしれ", "という", "として", "について", "あります", "います", "します",
  "ですね", "ですが", "でしょう", "だった", "だから", "それから", "そして", "けど", "こと", "もの",
  "これ", "それ", "あれ", "ここ", "そこ", "今日", "自分", "感じ", "時間", "ちょっと",
  "思う", "思い", "思っ", "考え", "考える", "言う", "言っ", "なる", "できる", "やる",
  // 英語の機能語
  "the", "and", "for", "you", "that", "this", "with", "are", "was", "but", "not", "have", "has",
  "just", "from", "your", "they", "them", "what", "when", "will", "can", "all", "its", "it's",
  "i'm", "out", "about", "there", "would", "been", "were", "our", "too", "very", "some", "into",
]);

const HIRAGANA_ONLY = /^[\p{Script=Hiragana}ー]+$/u;
const HAS_LETTER = /[\p{L}]/u;
const DIGITS_ONLY = /^[\p{N}\p{P}\p{S}]+$/u;

/** 本文から、言葉の集計に使わない部分（URL・メンション・ハッシュタグ・:emoji:）を除く。 */
export function stripNonWords(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(^|\s)@[\w.:-]+/g, " ")
    .replace(/(^|\s)[#＃][^\s#＃]+/g, " ")
    .replace(/:[a-zA-Z0-9_-]{1,32}:/g, " ");
}

/** 言葉として数えるか（短いひらがな・数字だけ・除外語を落とす）。word は小文字化済み。 */
export function isCountableWord(word: string): boolean {
  const length = [...word].length;
  if (length < 2 || !HAS_LETTER.test(word) || DIGITS_ONLY.test(word)) return false;
  if (HIRAGANA_ONLY.test(word) && length <= 3) return false;
  if (/^[a-z]+$/.test(word) && length < 3) return false;
  return !STOP_WORDS.has(word);
}

export function extractWords(text: string): string[] {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const words: string[] = [];
  for (const segment of segmenter.segment(stripNonWords(text))) {
    if (!segment.isWordLike) continue;
    const word = segment.segment.trim().toLowerCase();
    if (isCountableWord(word)) words.push(word);
  }
  return words;
}

const EMOJI_GRAPHEME = /\p{Extended_Pictographic}|\p{Regional_Indicator}{2}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}|️|\p{Regional_Indicator}/u;

/**
 * 数えるときの形。肌の色と異体字セレクタの違いで別の絵文字にしない一方、
 * 文字表示が既定の1文字（☀ など）には異体字セレクタを付け、絵文字として表示されるようにする。
 */
export function displayEmoji(segment: string): string {
  const base = segment.replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, "");
  return [...base].length === 1 && !/\p{Emoji_Presentation}/u.test(base) ? `${base}\uFE0F` : base;
}

/** 本文の Unicode 絵文字（書記素単位）。©や™のような文字表示の記号は数えない。 */
export function extractUnicodeEmojis(text: string): string[] {
  const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
  const emojis: string[] = [];
  for (const { segment } of segmenter.segment(text)) {
    if (!EMOJI_GRAPHEME.test(segment) || !EMOJI_PRESENTATION.test(segment)) continue;
    emojis.push(displayEmoji(segment));
  }
  return emojis;
}

/** facets の中のカスタム絵文字（Bluemoji）。 */
export function extractCustomEmojis(facets: unknown): Array<{ emoji: string; emojiUri: string }> {
  if (!Array.isArray(facets)) return [];
  const found: Array<{ emoji: string; emojiUri: string }> = [];
  for (const facet of facets) {
    const features = (facet as { features?: unknown })?.features;
    if (!Array.isArray(features)) continue;
    for (const feature of features) {
      const f = feature as { $type?: string; name?: unknown; ref?: { uri?: unknown }; uri?: unknown };
      if (typeof f.$type !== "string" || !/bluemoji|blue\.moji/i.test(f.$type)) continue;
      const uri = typeof f.ref?.uri === "string" ? f.ref.uri : typeof f.uri === "string" ? f.uri : undefined;
      const name = typeof f.name === "string" ? f.name : undefined;
      if (!uri || !name) continue;
      found.push({ emoji: name.startsWith(":") ? name : `:${name}:`, emojiUri: uri });
    }
  }
  return found;
}

function topCounts<T>(counts: Map<string, { value: T; count: number }>, limit: number) {
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([, entry]) => entry);
}

/**
 * その年の公開投稿と送ったリアクションから、ふりかえりの集計を作る。
 * from / to は本人のタイムゾーンでの集計期間（to を含む）。
 */
export function computeWrappedStats(input: {
  posts: WrappedPostInput[];
  reactions: WrappedReactionInput[];
  timeZone: string;
  from: string;
  to: string;
  /** 本人から他の人への関わり。selfDid と組で渡す。 */
  interactions?: InteractionEvent[];
  selfDid?: string;
  /** 言葉と絵文字の上位の数。省略すると WRAPPED_TOP_WORDS / WRAPPED_TOP_EMOJIS。 */
  top?: number;
}): WrappedStats {
  const topWords = input.top ?? WRAPPED_TOP_WORDS;
  const topEmojis = input.top ?? WRAPPED_TOP_EMOJIS;
  const hours = Array.from({ length: 24 }, () => 0);
  const weekdays = Array.from({ length: 7 }, () => 0);
  const weekValues = new Map<string, number[]>();
  const words = new Map<string, { value: string; count: number }>();
  const emojis = new Map<string, { value: { emoji: string; emojiUri?: string }; count: number }>();
  const addEmoji = (emoji: string, emojiUri?: string) => {
    const key = emojiUri ?? emoji;
    const entry = emojis.get(key) ?? { value: { emoji, ...(emojiUri ? { emojiUri } : {}) }, count: 0 };
    entry.count += 1;
    emojis.set(key, entry);
  };

  for (const post of input.posts) {
    const local = localParts(post.createdAt, input.timeZone);
    hours[local.hour] += 1;
    // localParts の weekday は日曜=0。月曜始まりに並べ替える。
    weekdays[(local.weekday + 6) % 7] += 1;
    const week = weekStartOf(local.date);
    const values = weekValues.get(week) ?? [];
    if (post.valence !== null) values.push(post.valence);
    weekValues.set(week, values);
    for (const word of extractWords(post.text)) {
      const entry = words.get(word) ?? { value: word, count: 0 };
      entry.count += 1;
      words.set(word, entry);
    }
    for (const emoji of extractUnicodeEmojis(post.text)) addEmoji(emoji);
    for (const custom of extractCustomEmojis(post.facets)) addEmoji(custom.emoji, custom.emojiUri);
  }
  // SEASON-05: 送ったリアクションの絵文字も、投稿の絵文字と同じ順位にまとめる。
  for (const reaction of input.reactions) {
    if (reaction.emojiUri) addEmoji(reaction.emoji, reaction.emojiUri);
    else for (const emoji of extractUnicodeEmojis(reaction.emoji)) addEmoji(emoji);
  }

  const weeks: WrappedWeek[] = [];
  for (let start = weekStartOf(input.from); start <= input.to; start = addDays(start, 7)) {
    const values = [...(weekValues.get(start) ?? [])].sort((a, b) => a - b);
    weeks.push(
      values.length
        ? {
            start,
            median: round1(quantile(values, 0.5)),
            q1: round1(quantile(values, 0.25)),
            q3: round1(quantile(values, 0.75)),
          }
        : { start },
    );
  }

  return {
    from: input.from,
    to: input.to,
    timeZone: input.timeZone,
    postCount: input.posts.length,
    weeks,
    hours,
    weekdays,
    words: topCounts(words, topWords).map(({ value, count }) => ({ term: value, count })),
    emojis: topCounts(emojis, topEmojis).map(({ value, count }) => ({ ...value, count })),
    ...(input.selfDid
      ? {
          people: rankInteractionTargets(input.interactions ?? [], input.selfDid, WRAPPED_TOP_PEOPLE).map(
            ({ did, count }) => ({ did, count }),
          ),
        }
      : {}),
  };
}

/** 投稿が少なく、総評を短い一言にする目安（期間中の公開投稿の数）。 */
export const WRAPPED_MIN_POSTS_FOR_REVIEW = 10;
