/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-25）の材料づくり。DB に依存しない純粋な計算だけを置く。
 *
 * 言い回しを拾うのも選ぶのも LLM が投稿を読んで行う（二段階方式。bot_brain の generateWrappedBuzzwords）。
 * ここでは、その材料にする投稿の選び方と、LLM が拾った言葉を投稿と突き合わせてまとめる処理、
 * 選考の前にコードで外す言葉（Nagi・botたんの名前、誰でも使う言葉、ネガティブな言葉）の判定を持つ。
 */

import { localParts, stripNonWords, weekStartOf, type WrappedPostInput, type WrappedWeek } from "./wrappedStats.js";

/** ポジティブな投稿がこれより少なければ流行語大賞を出さない。 */
export const BUZZWORD_MIN_POSITIVE_POSTS = 5;
/** ポジティブな投稿がこれより少ない人は、気分の読めない・中立の投稿も材料にする。 */
export const BUZZWORD_SMALL_POSITIVE_POSTS = 150;
/**
 * 材料にする投稿の上限と、1件の長さの上限。材料は集計と一緒に保存し、1件ずつ LLM に読ませるので、
 * 保存の大きさと1人ぶんの生成時間（ワーカーの1件の持ち時間）に収まるようにする。
 */
export const BUZZWORD_MAX_POSTS = 1000;
export const BUZZWORD_POST_MAX_CHARS = 280;
/** 一度に読ませる投稿の数。1か月ぶんを丸ごと渡すと、投稿に無い言葉を作ることが増えた（2026-12-15 試作）。 */
export const BUZZWORD_CHUNK_POSTS = 60;
/** 受賞する言葉の長さの上限（共有画像に1行で載る長さ）。 */
export const BUZZWORD_MAX_TERM_CHARS = 15;
/** 大賞1語とノミネート2語。 */
export const BUZZWORD_MAX_AWARDS = 3;
const EXCERPTS_PER_TERM = 3;
const EXCERPT_RADIUS = 45;
/** 週の気分の中央値がこれ以下なら「つらい週」。その週の投稿は材料にしない。 */
const TOUGH_WEEK_MEDIAN = -1;
/** 気分によらず、言葉そのものが否定的なもの。部分一致で外す。 */
const NEGATIVE_FRAGMENTS = [
  "つら", "辛い", "しんど", "疲れ", "つかれ", "不安", "憂鬱", "鬱", "死", "病", "痛", "泣", "悲し", "かなし",
  "寂し", "さみし", "さびし", "嫌い", "嫌な", "最悪", "無理", "苦し", "くるし", "怖", "ムカ", "腹立", "イライラ",
  "落ち込", "凹", "悩", "体調", "風邪", "寝不足", "眠れ", "不調", "失敗", "後悔", "頭痛", "孤独", "絶望", "ストレス", "アル中",
];
const NEGATIVE_ENGLISH = /^(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|cry\w*|worst|angry|stress\w*|hurt\w*|ill)$/;
const NEGATIVE_ENGLISH_IN_TEXT = /\b(sad|tired|anxious|anxiety|depress\w*|hate|pain|sick|lonely|worst|angry|stress\w*|hurt\w*)\b/i;

/**
 * 誰でも使う、汎用的なポジティブワード。これだけでは「その人らしい言葉」にならないので選ばない
 * （2026-12-14 オーナー判定：「好き／つながり／肯定」は汎用的すぎて面白くない）。
 */
const GENERIC_POSITIVE = new Set([
  "好き", "大好き", "すき", "だいすき", "ありがとう", "ありがとうございます", "感謝", "楽しい", "たのしい", "楽しみ",
  "楽しかった", "うれしい", "嬉しい", "うれしかった", "嬉しかった", "最高", "素敵", "すてき", "すごい", "凄い",
  "かわいい", "可愛い", "よかった", "良かった", "おめでとう", "幸せ", "しあわせ", "つながり", "肯定", "全肯定",
  "大切", "大事", "元気", "笑顔", "応援", "がんばる", "頑張る", "頑張った", "がんばった", "おいしい", "美味しい",
  "love", "happy", "fun", "thanks", "thank", "great", "nice", "cute", "good", "awesome", "amazing", "wonderful",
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


/**
 * よく使われる英単語。英語の投稿では、これらだけでできた単語・言い回し（「and not」「again」「so good」）は
 * Nagi の利用者が少なく珍しく見えても、その人らしさが無いので汎用とみなす。
 */
const COMMON_ENGLISH = new Set(
  `a about above across actually after again against ago ahead all almost alone along already also although always am among an and another any anyone anything anyway anywhere are aren't around as ask asked at away back bad be became because become been before began begin behind being believe below best better between big bit both bring but buy by call called came can can't cannot care case cause certain change check clear close come comes coming could couldn't day days did didn't different do does doesn't doing don't done down during each early easy either else end enough entire especially even ever every everyone everything exactly except fact far feel feeling feels felt few find fine first for found free from full fun funny gave get gets getting give given go goes going gone good got great guess had hadn't half happen happened happening happens hard has hasn't have haven't having he he's head hear heard help her here here's hers herself high him himself his hold home hope how however huge i i'd i'll i'm i've idea if important in instead into is isn't it it's its itself just keep kind kinda knew know known last late later least leave left less let let's life like liked likes line little live long look looked looking looks lot lots love loved made main make makes making man many may maybe me mean means meant might mind mine more most mostly move much must my myself name need needed needs never new next nice no nobody none nor not nothing now of off often oh ok okay old on once one ones only or other others our ours out over own part people perhaps person place play played playing point post posted posts pretty probably put quite rather read real really reason right said same saw say saying says see seem seemed seems seen self send sent set she she's should shouldn't show side since small so some someone something sometimes somewhere soon sort start started stay still stop stuff such sure take taken talk talking tell than thank thanks that that's the their theirs them themselves then there there's these they they're thing things think thinking this those though thought through time times to today together too took top toward tried true try trying turn two under understand until up upon us use used using usually very via want wanted wants was wasn't watch watching way ways we we're we've week well went were weren't what what's whatever when where whether which while who whole whom whose why will wish with within without won't wonder word words work worked works world would wouldn't wow yeah year years yes yet you you'd you'll you're you've your yours yourself able amazing awesome beautiful cool cute excited exciting enjoy enjoyed glad happy lovely nice wonderful lol lmao omg idk tbh btw imo yup nope hey hi hello thx pls please sorry game games video videos thing music song songs movie show art picture photo image link site app website account bot dev version update feature character characters story friend friends`.split(" "),
);

/**
 * 汎用語どうしをつなぐ助詞・助動詞。「頑張るどん」の「どん」のような語尾は、その人らしさなのでここに入れない
 * （2026-12-15、オーナーの例）。
 */
const PARTICLES = new Set(
  "の が は を に で と も へ や な ね よ か て た だ し わ さ ぞ ぜ っ ー ので のに から まで より って けど てる ない よね かな だね だよ だな です ます った たい".split(" "),
);
/** 汎用語・強調・決まり文句と、助詞・助動詞を除くと何も残らないか。英語はよく使う単語だけでできているか。 */
export function isGenericExpression(term: string): boolean {
  const lower = term.toLowerCase();
  if (/^[a-z0-9'’ -]+$/.test(lower)) return lower.split(/[\s-]+/).filter(Boolean).every((word) => COMMON_ENGLISH.has(word));
  let rest = term.toLowerCase();
  for (const word of GENERIC_WORDS_LONGEST_FIRST()) rest = rest.split(word).join(" ");
  return rest
    .split(/\s+/)
    .filter(Boolean)
    .every((piece) => PARTICLES.has(piece));
}

/** Nagi と botたん自身の名前。botたんが自分やこのサービスの名前を表彰するのは不自然なので外す。 */
export const SELF_NAMES = /botたん|bot-tan|ボットたん|nagi|全肯定/iu;

/** Nagi・botたんの名前を含む言葉か。Nagi の部活のハッシュタグ（「#Nagiラーメン部」）は、その人の活動なので含めない。 */
export function mentionsSelf(term: string): boolean {
  if (!term.startsWith("#")) return SELF_NAMES.test(term);
  // Nagi・botたんの開発報告のタグ（「#Nagi開発部」）は、その人の言葉ではなくサービス自身の話。
  if (SELF_NAMES.test(term) && term.includes("開発")) return true;
  const rest = term.slice(1).replace(new RegExp(SELF_NAMES.source, "giu"), "").replace(/[の_\-・]/gu, "");
  return [...rest].length < 2;
}

const notNegative = (text: string) => text.replace(/機嫌/g, "");

export function isNegativeTerm(term: string): boolean {
  return NEGATIVE_ENGLISH.test(term) || NEGATIVE_FRAGMENTS.some((fragment) => notNegative(term).includes(fragment));
}

/** 文の中に否定的な言葉が入っているか（botたんの選評の検査に使う）。 */
export function containsNegativeWord(text: string): boolean {
  return NEGATIVE_ENGLISH_IN_TEXT.test(text) || NEGATIVE_FRAGMENTS.some((fragment) => notNegative(text).includes(fragment));
}

/**
 * 材料にする投稿1件。month は本人のタイムゾーンでの月（1〜12）。
 * uri は元の投稿の AT-URI で、言葉から代表ポストへリンクするためだけに持つ（LLM には読ませない）。
 * uri を持つ前に固定した材料（review_input）には無い。
 */
export type BuzzwordPost = { text: string; month: number; uri?: string };

/** 流行語大賞の材料。集計と同じ時点で固定する（SEASON-04）。 */
export type WrappedBuzzwordInput = {
  japanese: boolean;
  /** 材料にする投稿（古い順）。空なら流行語大賞を出さない。 */
  posts: BuzzwordPost[];
};

/** 選考に回す言葉。LLM が拾った言葉を、材料の投稿と突き合わせてまとめたもの。 */
export type BuzzwordCandidate = {
  /** 投稿に書かれているとおりの形。 */
  term: string;
  /** その言葉が出てくる投稿の抜粋（言葉の前後を切り出したもの。年間に散らして数件）。 */
  excerpts: string[];
  /** その言葉が出てきた月（1〜12、古い順）。 */
  months: number[];
  /** その言葉が出てくる材料の投稿の数。選考の並べ替えにだけ使い、画面には出さない。 */
  posts: number;
  /** 拾ったときの種類（口ぐせ・顔文字など）。 */
  kinds: string[];
  /**
   * 代表ポストの AT-URI。その言葉が出てくる材料の投稿のうち、いちばん古いもの。
   * uri を持たない材料（旧い review_input）からは付かない。LLM には読ませない。
   */
  postUri?: string;
};

/**
 * 保存・応答する流行語大賞の1語。先頭が大賞。
 * postUri は代表ポスト（その言葉が出てくる材料の投稿のうち、いちばん古いもの）の AT-URI。
 * 材料が uri を持つ前の結果には無い（リンクなしで出す）。
 */
export type WrappedBuzzword = { term: string; comment: string; postUri?: string };

/** 材料にする形。URL・メンション・カスタム絵文字の記法を外す。ハッシュタグはその人の言葉なので残す。 */
export function cleanBuzzwordText(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(^|\s)@[\w.:-]+/g, " ")
    .replace(/:[a-zA-Z0-9_-]{1,32}:/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 等間隔に count 件を選ぶ（年間に散らすため）。 */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  if (count <= 1) return items.slice(0, count);
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]);
}

/**
 * 流行語大賞の材料にする投稿を選ぶ（SEASON-25）。気分がプラスの投稿を使い、つらい週の投稿は使わない。
 * ポジティブな投稿が少ない人は、気分の読めない・中立の投稿も加える（英語で投稿する人は気分がプラスと
 * 読める投稿が少なく、材料がほとんど残らなかったため。2026-12-15、オーナー判定）。
 */
export function selectBuzzwordPosts(input: {
  /** uri は任意。持っていれば材料に残し、代表ポストのリンクに使う。 */
  posts: Array<WrappedPostInput & { uri?: string }>;
  weeks: WrappedWeek[];
  timeZone: string;
  japanese: boolean;
}): WrappedBuzzwordInput {
  const positive = input.posts.filter((p) => p.valence !== null && p.valence > 0).length;
  if (positive < BUZZWORD_MIN_POSITIVE_POSTS) return { japanese: input.japanese, posts: [] };
  const small = positive < BUZZWORD_SMALL_POSITIVE_POSTS;
  const toughWeeks = new Set(
    input.weeks.filter((w) => w.median !== undefined && w.median <= TOUGH_WEEK_MEDIAN).map((w) => w.start),
  );
  const posts: BuzzwordPost[] = [];
  for (const post of [...input.posts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const good = post.valence !== null && post.valence > 0;
    const neutral = post.valence === null || post.valence === 0;
    if (!good && !(small && neutral)) continue;
    const local = localParts(post.createdAt, input.timeZone);
    if (toughWeeks.has(weekStartOf(local.date))) continue;
    const text = [...cleanBuzzwordText(post.text)].slice(0, BUZZWORD_POST_MAX_CHARS).join("");
    if (text) posts.push({ text, month: Number(local.date.slice(5, 7)), ...(post.uri ? { uri: post.uri } : {}) });
  }
  return { japanese: input.japanese, posts: spread(posts, BUZZWORD_MAX_POSTS) };
}

/** 一度に読ませる投稿のまとまり。月ごとに分け、多い月は同じくらいの件数に割る。 */
export function chunkBuzzwordPosts(posts: BuzzwordPost[]): Array<{ month: number; posts: BuzzwordPost[] }> {
  const chunks: Array<{ month: number; posts: BuzzwordPost[] }> = [];
  for (const month of [...new Set(posts.map((p) => p.month))].sort((a, b) => a - b)) {
    const ofMonth = posts.filter((p) => p.month === month);
    const parts = Math.ceil(ofMonth.length / BUZZWORD_CHUNK_POSTS);
    const size = Math.ceil(ofMonth.length / parts);
    for (let i = 0; i < parts; i += 1) chunks.push({ month, posts: ofMonth.slice(i * size, (i + 1) * size) });
  }
  return chunks;
}

/**
 * LLM が拾った言葉のうち、渡した投稿に書かれているとおりに出てくるものだけを返す（投稿に無い言葉を作らせないため）。
 * 大文字・小文字の違いは見ない。
 */
export function verifiedBuzzwordFinds(
  items: unknown,
  posts: BuzzwordPost[],
): Array<{ expression: string; kind: string }> {
  if (!Array.isArray(items)) return [];
  const texts = posts.map((p) => p.text.toLowerCase());
  const found: Array<{ expression: string; kind: string }> = [];
  for (const item of items as Array<{ expression?: unknown; kind?: unknown }>) {
    const expression = String(item?.expression ?? "").replace(/\s+/g, " ").trim();
    const key = expression.toLowerCase();
    if (!expression || !texts.some((t) => t.includes(key))) continue;
    if (found.some((f) => f.expression.toLowerCase() === key)) continue;
    found.push({ expression, kind: String(item?.kind ?? "") });
  }
  return found;
}

/** 選考に回せない言葉か。長すぎる・助詞で終わる切れ端・Nagi や botたんの名前を含む・誰でも使う・ネガティブ・数字や記号だけ。 */
export function isUnfitBuzzword(term: string): boolean {
  const key = term.toLowerCase();
  const length = [...term].length;
  if (length < 2 || length > BUZZWORD_MAX_TERM_CHARS) return true;
  if (/https?:|^@|[\n\r]/.test(term) || /^[\p{N}\s.,:/-]+$/u.test(term)) return true;
  // 助詞で終わる言葉は文の切れ端（「ノミどもの」）。言葉だけを見ても何の話か分からない。
  if (/[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}ー][のをがにへ]$/u.test(term)) return true;
  return mentionsSelf(key) || isGenericExpression(key) || isNegativeTerm(key);
}

/** 言葉の前後だけを切り出した抜粋。言葉が見つからなければ先頭から。term は小文字で渡す。 */
export function buzzwordExcerpt(text: string, term: string): string {
  // ハッシュタグの抜粋では、そのタグ自体を消さない（stripNonWords はタグを消す）。
  const base = term.startsWith("#") ? cleanBuzzwordText(text) : stripNonWords(text);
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

/**
 * 言葉の代表ポスト：出てくる材料の投稿のうち、uri を持ついちばん古いもの。
 * 材料は古い順に並べて固定している（selectBuzzwordPosts）が、それに頼らず月で先に比べ、
 * 同じ月の中は材料の並び（作成時刻の古い順）で決める。uri を持つものが無ければ undefined。
 */
function representativeUri(hits: BuzzwordPost[]): string | undefined {
  let best: BuzzwordPost | undefined;
  for (const hit of hits) {
    if (!hit.uri) continue;
    if (!best || hit.month < best.month) best = hit;
  }
  return best?.uri;
}

/**
 * 拾った言葉を、材料の全投稿と突き合わせてまとめる。同じ言葉（大文字・小文字の違いだけのもの）は1つにし、
 * 出てくる投稿の数・月・抜粋・代表ポストを付ける。選考に回せない言葉（isUnfitBuzzword）は外す。出てくる投稿の多い順。
 */
export function collectBuzzwordCandidates(
  finds: Array<{ expression: string; kind: string }>,
  posts: BuzzwordPost[],
): BuzzwordCandidate[] {
  const byKey = new Map<string, { term: string; kinds: Set<string> }>();
  for (const find of finds) {
    const key = find.expression.toLowerCase();
    const entry = byKey.get(key) ?? { term: find.expression, kinds: new Set<string>() };
    if (find.kind) entry.kinds.add(find.kind);
    byKey.set(key, entry);
  }
  const candidates: BuzzwordCandidate[] = [];
  for (const [key, { term, kinds }] of byKey) {
    if (isUnfitBuzzword(term)) continue;
    const hits = posts.filter((p) => p.text.toLowerCase().includes(key));
    if (!hits.length) continue;
    const postUri = representativeUri(hits);
    const excerpts: string[] = [];
    for (const hit of spread(hits, EXCERPTS_PER_TERM)) {
      const excerpt = buzzwordExcerpt(hit.text, key);
      if (excerpt && !excerpts.includes(excerpt)) excerpts.push(excerpt);
    }
    candidates.push({
      term,
      excerpts,
      months: [...new Set(hits.map((h) => h.month))].sort((a, b) => a - b),
      posts: hits.length,
      kinds: [...kinds],
      ...(postUri ? { postUri } : {}),
    });
  }
  return candidates.sort((a, b) => b.posts - a.posts || a.term.localeCompare(b.term));
}
