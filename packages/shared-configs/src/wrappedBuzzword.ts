/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-18）の候補づくり。DB に依存しない純粋な計算だけを置く。
 *
 * 候補は機械的に拾い、最終選考と一言は LLM が文脈を見て決める（bot_brain の generateWrappedBuzzwords）。
 * ここでは「ポジティブな投稿でよく使った言葉」を拾い、ネガティブな言葉・つらい時期の言葉を外す。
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
export const BUZZWORD_MAX_CANDIDATES = 15;
/** 大賞1語とノミネート2語。 */
export const BUZZWORD_MAX_AWARDS = 3;
const EXCERPTS_PER_TERM = 4;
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
  "落ち込", "凹", "悩", "体調", "風邪", "寝不足", "眠れ", "不調", "失敗", "後悔", "頭痛", "孤独", "絶望", "ストレス",
];
const NEGATIVE_ENGLISH = /^(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|cry\w*|worst|angry|stress\w*|hurt\w*|ill)$/;
const NEGATIVE_ENGLISH_IN_TEXT = /\b(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|worst|angry|stress\w*|hurt\w*)\b/i;

export type BuzzwordTimeOfDay = "morning" | "daytime" | "evening" | "night";

export type BuzzwordCandidate = {
  term: string;
  /** その言葉を使ったポジティブな投稿の抜粋（言葉の前後を切り出したもの。年間に散らして数件）。 */
  excerpts: string[];
  /** よく使った月（1〜12、多い順に最大3つ）。 */
  months: number[];
  /** 使った投稿の半分以上が同じ時間帯なら、その時間帯。 */
  timeOfDay?: BuzzwordTimeOfDay;
};

/** 流行語大賞の材料。集計と同じ時点で固定する（SEASON-04）。 */
export type WrappedBuzzwordInput = {
  japanese: boolean;
  /** 出てきたポジティブな投稿の多い順。 */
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
  const clean = stripNonWords(text).replace(/\s+/g, " ").trim();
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
 * 流行語大賞の候補（SEASON-18）。ポジティブな投稿（valence > 0）で使った言葉を、出てきた投稿の多い順に拾う。
 * ネガティブな投稿や、つらい週（weeks の中央値が低い週）によく出てくる言葉は外す。
 * ポジティブな投稿が少なすぎれば候補を返さない。
 */
export function pickBuzzwordCandidates(input: {
  posts: WrappedPostInput[];
  weeks: WrappedWeek[];
  timeZone: string;
  japanese: boolean;
}): WrappedBuzzwordInput {
  const empty = { japanese: input.japanese, candidates: [] };
  const positive = input.posts.filter((p) => p.valence !== null && p.valence > 0);
  if (positive.length < BUZZWORD_MIN_POSITIVE_POSTS) return empty;
  const toughWeeks = new Set(
    input.weeks.filter((w) => w.median !== undefined && w.median <= TOUGH_WEEK_MEDIAN).map((w) => w.start),
  );

  type Usage = { post: WrappedPostInput; positive: boolean; tough: boolean; hour: number; month: number };
  const usages = new Map<string, Usage[]>();
  for (const post of [...input.posts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const local = localParts(post.createdAt, input.timeZone);
    const usage = {
      post,
      positive: post.valence !== null && post.valence > 0,
      tough: toughWeeks.has(weekStartOf(local.date)),
      hour: local.hour,
      month: Number(local.date.slice(5, 7)),
    };
    // 1つの投稿で同じ言葉を何度使っても1回と数える。
    for (const term of new Set(extractBuzzwordTerms(post.text))) usages.set(term, [...(usages.get(term) ?? []), usage]);
  }

  const candidates: Array<BuzzwordCandidate & { score: number }> = [];
  for (const [term, all] of usages) {
    const good = all.filter((u) => u.positive);
    if (good.length < BUZZWORD_MIN_TERM_POSTS || isNegativeTerm(term)) continue;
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
    candidates.push({
      term,
      score: good.length,
      excerpts,
      months: [...monthCounts]
        .sort((a, b) => b[1] - a[1] || a[0] - b[0])
        .slice(0, 3)
        .map(([month]) => month),
      ...(peakCount * 2 >= good.length ? { timeOfDay: peakTime } : {}),
    });
  }
  return {
    japanese: input.japanese,
    candidates: candidates
      .sort((a, b) => b.score - a.score || a.term.localeCompare(b.term))
      .slice(0, BUZZWORD_MAX_CANDIDATES)
      .map(({ score: _score, ...candidate }) => candidate),
  };
}
