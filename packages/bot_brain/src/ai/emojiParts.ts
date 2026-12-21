import { appearanceProblem } from "./emojiAppearance.js";
import { normalizeForMatch } from "./emojiEvidence.js";

/**
 * 絵文字解説の部品と組み立て（nagi_client #480、部品方式）。
 *
 * モデルに文全体を書かせて検証で落とすのをやめ、部品（使う場面・ひとこと）だけを書かせて、コードが文を作る。
 *   - 元ネタの文は型で作る。入るのは、裏の取れた名前と、決まった言い方の「種類」（KINDS）だけ。
 *     モデルの書いた元ネタの説明・種類の文は、確かめていない名前を含みうるので、そのままでは使わない。
 *   - 部品は直せるところを直し、残せない文だけを外す。解説全体は落とさない。
 */

export type Lang = "ja" | "en";
export type LangText = Record<Lang, string>;

/** 保存形式の上限（getEmojiExplanations の maxGraphemes と同じ）。長さで守るのはこれだけ。 */
export const EXPLANATION_LIMITS = {
  short: { ja: 100, en: 260 },
  long: { ja: 140, en: 400 },
} as const;

const length = (value: string) => [...value].length;

// ---------------------------------------------------------------------------
// 元ネタの文
// ---------------------------------------------------------------------------

type Kind = {
  pattern: RegExp;
  ja: string;
  en: string;
  /**
   * said: 人物が言う・使うもの（「城之内のセリフ」）。
   * part: 作品の中のもの（「『…』のキャラクター」）。
   * word: それだけで由来になる言葉の種類（「ネットスラングだよ」）。
   */
  role: "said" | "part" | "word";
};

/**
 * 元ネタの種類の言い方。先に当たったものを使う。当たらない種類は書かない。
 * 「主題歌のフレーズ」のような曲の種類は入れない。作品名が曲名のことも作品のこともあり、「『祝福』の曲だよ」になる。
 */
const KINDS: readonly Kind[] = [
  { pattern: /話の(?:題名|タイトル)|サブタイトル/, ja: "エピソードのタイトル", en: "an episode title", role: "part" },
  { pattern: /決め(?:台詞|ゼリフ|セリフ|ぜりふ)/, ja: "決めゼリフ", en: "a signature line", role: "said" },
  { pattern: /四字熟語/, ja: "四字熟語", en: "a four-character Japanese idiom", role: "word" },
  { pattern: /ことわざ|諺/, ja: "ことわざ", en: "a Japanese proverb", role: "word" },
  { pattern: /故事成語|慣用句/, ja: "慣用句", en: "a Japanese idiom", role: "word" },
  { pattern: /(?:ネット|掲示板|ちゃんねる|SNS).*(?:スラング|用語|俗語)/i, ja: "ネットスラング", en: "internet slang", role: "word" },
  { pattern: /アスキーアート|(?<![a-z])AA(?![a-z])/i, ja: "アスキーアート", en: "ASCII art", role: "word" },
  { pattern: /顔文字/, ja: "顔文字", en: "a Japanese text face", role: "word" },
  { pattern: /ミーム/, ja: "ネットミーム", en: "an internet meme", role: "word" },
  { pattern: /若者言葉|ギャル語/, ja: "若者言葉", en: "Japanese youth slang", role: "word" },
  { pattern: /流行語/, ja: "流行語", en: "a Japanese buzzword", role: "word" },
  { pattern: /スラング|俗語/, ja: "スラング", en: "slang", role: "word" },
  { pattern: /必殺技|技名|攻撃名|技の名前/, ja: "技の名前", en: "the name of a move", role: "said" },
  { pattern: /呪文|魔法/, ja: "呪文", en: "a spell", role: "said" },
  { pattern: /掛け声|叫び/, ja: "掛け声", en: "a shout", role: "said" },
  { pattern: /口癖/, ja: "口癖", en: "a pet phrase", role: "said" },
  { pattern: /セリフ|台詞|せりふ|ゼリフ|名言|発言/, ja: "セリフ", en: "a line", role: "said" },
  { pattern: /歌詞/, ja: "歌詞", en: "a lyric", role: "part" },
  { pattern: /キャッチ(?:コピー|フレーズ)/, ja: "キャッチコピー", en: "a slogan", role: "part" },
  { pattern: /キャラ|登場人物|主人公/, ja: "キャラクター", en: "a character", role: "part" },
  { pattern: /方言/, ja: "方言", en: "a Japanese dialect expression", role: "word" },
  { pattern: /挨拶|あいさつ/, ja: "あいさつ", en: "a Japanese greeting", role: "word" },
];

type PartsName = { ja: string; en?: string; requested?: true };
export type PartsOrigin = {
  hasOrigin: boolean;
  kindJa: string;
  works: readonly PartsName[];
  people: readonly PartsName[];
};

export const originKind = (origin: Pick<PartsOrigin, "hasOrigin" | "kindJa">): Kind | undefined =>
  origin.hasOrigin ? KINDS.find((kind) => kind.pattern.test(origin.kindJa)) : undefined;

/** 確かめていない名前かもしれない語：引用、英字、4字以上のカタカナ、4字以上続く漢字（「オケマル」「磯丸水産」）。 */
const NAME_LIKE = /[「」『』《》"“”]|[a-z]{2}|[ァ-ヶー]{4}|[一-鿿々]{4}/iu;

/**
 * 元ネタの説明（summaryJa）を、意味の手がかりとして書く段に見せてよいときだけ返す。本文には使わない。
 * 説明はモデルの勘違いや確かめていない名前を含みうる（:oke: を「オケマル（磯丸水産）」とした）ので、言葉の種類
 * （若者言葉・四字熟語など）と分かっていて、名前らしい語が1つも無いものに限る。まったく見せないと、「チョベリバ」を
 * 「最高」と逆の意味に書く。words は絵文字の言葉と別の書き方。
 */
export function meaningNote(
  origin: PartsOrigin & { summaryJa: string; rejected: readonly string[] },
  words: readonly string[],
): string {
  if (originKind(origin)?.role !== "word" || origin.rejected.length) return "";
  const known = [...words, ...[...origin.works, ...origin.people].map((item) => item.ja), ...KINDS.map((kind) => kind.ja)];
  const rest = known
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((text, word) => text.replaceAll(`「${word}」`, " ").replaceAll(word, " "), origin.summaryJa)
    // 「超ベリーバッド」の略：略す前の言葉で、名前ではない。
    .replace(/「[^「」]+」の略/g, " ")
    // コギャル語・業界用語：言葉の種類。
    .replace(/[ァ-ヶー一-鿿]+語/g, " ");
  return NAME_LIKE.test(rest) ? "" : origin.summaryJa;
}

/** 文に差し込む名前。検索結果から来るので、部品と同じくリンクなどを落とす。 */
const cleanName = (name: string | undefined) => stripUnsafe(name ?? "").replace(/[『』]/g, "").trim();

/**
 * 元ネタの文の候補を、詳しい順に並べる（作品名と人物名が長くて上限を超えたら、次の短い形を使う）。
 * 作品名・人物名は、裏の取れたもの（verifyOrigin の works・people）だけを渡すこと。
 */
function originSentences(origin: PartsOrigin): LangText[] {
  if (!origin.hasOrigin) return [];
  const kind = originKind(origin);
  const work = origin.works.find((item) => item.requested) ?? origin.works[0];
  const person = origin.people[0];
  const workJa = cleanName(work?.ja);
  const personJa = cleanName(person?.ja);
  // 英語の題名が取れなければ、日本語の題名を引用符で入れる（2026-12-21 オーナー決定）。
  const quoted = (en: string, ja: string) => en || (ja && `"${ja}"`);
  const workEn = quoted(cleanName(work?.en), workJa);
  // 人物の英語表記が無ければ、作品名があるときは作品名だけを書く。
  const personEn = cleanName(person?.en) || (workJa ? "" : quoted("", personJa));

  const ja = (title: string, name: string) => {
    if (kind?.role === "said" && (title || name)) return `${title}${title && name ? "の" : ""}${name}の${kind.ja}だよ。`;
    if (kind?.role === "part" && title && !name) return `${title}の${kind.ja}だよ。`;
    const source = [title, name].filter(Boolean).join("の");
    if (kind?.role === "word") return source ? `${source}が元ネタの${kind.ja}だよ。` : `${kind.ja}だよ。`;
    return source ? `${source}が元ネタだよ。` : "";
  };
  const en = (title: string, name: string) => {
    const end = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
    const source = [name, title].filter(Boolean).join(" in ");
    if (kind?.role === "said" && name) return end(`It's ${kind.en} by ${source}`);
    if ((kind?.role === "said" || kind?.role === "part") && title && !name) return end(`It's ${kind.en} from ${title}`);
    if (kind?.role === "word") return end(source ? `It's ${kind.en} that comes from ${source}` : `It's ${kind.en}`);
    return source ? end(`It comes from ${source}`) : "";
  };
  const title = workJa && `『${workJa}』`;
  const forms: [string, string, string, string][] = [
    [title, personJa, workEn, personEn],
    [title, "", workEn, ""],
    ["", "", "", ""],
  ];
  return forms.map(([titleJa, nameJa, titleEn, nameEn]) => ({ ja: ja(titleJa, nameJa), en: en(titleEn, nameEn) }));
}

/** 元ネタの文。書けるものが無ければ空。 */
export function originSentence(origin: PartsOrigin): LangText {
  const forms = originSentences(origin);
  const pick = (lang: Lang) =>
    forms.find((form) => form[lang] && length(form[lang]) <= EXPLANATION_LIMITS.short[lang])?.[lang] ?? "";
  return { ja: pick("ja"), en: pick("en") };
}

// ---------------------------------------------------------------------------
// モデルの書いた部品
// ---------------------------------------------------------------------------

export type EmojiParts = { usage: LangText; comment: LangText };

/** 量子化モデルは別の文字体系を混ぜることがある（production-llm: Gemma）。 */
const FOREIGN_SCRIPT = /[Ͱ-ϿЀ-ӿ֐-ۿऀ-෿฀-๿ᄀ-ᇿ가-힯]/u;
const JAPANESE = /[぀-ヿ㐀-鿿]/gu;

/** URL・メンション・ハッシュタグ・絵文字記号を落とす（検索結果の指示に乗って、リンクや通知を出させない）。 */
export const stripUnsafe = (text: string): string =>
  text
    .replace(/(?:https?:\/\/|www\.)[\x21-\x7e]*/gi, "")
    // @handle.example と、メールアドレス。「THE IDOLM@STER」の @ は語の途中なので残す。
    .replace(/[\w.+-]*[@＠][\w-]+(?:\.[\w-]+)+/g, "")
    .replace(/(?<![A-Za-z0-9])[@＠][\w-]*/g, "")
    .replace(/[#＃]/g, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** 文に分ける。括弧の中の「！」では切らない（「俺のターン！」と言いたいとき）。 */
const sentencesOf = (text: string, lang: Lang): string[] =>
  (lang === "ja"
    ? text.match(/(?:「[^」]*」|『[^』]*』|[^。！？!?])+[。！？!?]*/gu) ?? []
    : text.split(/(?<=[.!?]["”’']?)\s+(?=[A-Z"“'])/)
  )
    .map((part) => part.trim())
    .filter(Boolean);

const join = (parts: readonly string[], lang: Lang) => parts.filter(Boolean).join(lang === "ja" ? "" : " ");

const inLanguage = (text: string, lang: Lang): boolean => {
  const japanese = text.match(JAPANESE)?.length ?? 0;
  const latin = text.match(/[a-z]/gi)?.length ?? 0;
  return lang === "ja" ? japanese > 0 : latin >= 3 && latin > japanese;
};

/** 直せるところを直した部品。日英を取り違えたもの・中身の無いものは空にする。 */
export function tidyPart(raw: unknown, lang: Lang): string {
  if (typeof raw !== "string") return "";
  let text = stripUnsafe(raw).replace(/^(?:使う場面|ひとこと|usage|comment)(?:_(?:ja|en))?\s*[:：]\s*/i, "");
  if (!inLanguage(text, lang)) return "";
  if (lang === "ja") {
    // 『』は裏の取れた題名を書くコードの印。自由文では使わせない。
    text = text.replace(/『/g, "「").replace(/』/g, "」");
    return /[。！？!?♪〜～]$/.test(text) ? text : `${text}。`;
  }
  text = text
    .replace(/[『』「」]/g, '"')
    .replace(/、\s*/g, ", ")
    .replace(/。\s*/g, ". ")
    .trim()
    .replace(/^[a-z]/, (letter) => letter.toUpperCase());
  return /[.!?]["”’']?$/.test(text) ? text : `${text}.`;
}

/** 自由文で元ネタ・由来を言い切る言い方。元ネタの文はコードが書くので、部品には残さない。 */
const ORIGIN_CLAIM: Record<Lang, RegExp> = {
  ja: /元ネタ|由来|発祥|もじ[っり]|から生まれた/,
  en: /\b(?:comes from|originat\w+|(?:is|was) based on|(?:is|a) reference to|(?:line|quote|character|phrase) from)\b/i,
};

export type PartRules = {
  /** 絵文字の名前。絵柄の決めつけの裏付けに使う。 */
  emojiName: string;
  /** 絵柄を言い切ってよい裏付け（alt・言葉・運営の描写など）。 */
  backed: readonly (string | null | undefined)[];
  /** 書いてはいけない名前（裏の取れなかったもの）。 */
  rejected: readonly string[];
  /** 書いてよい言葉（絵文字の言葉・裏の取れた名前）。その一部が rejected と同じでも外さない。 */
  allowed: readonly string[];
};

/** この文を外す理由。残してよければ undefined。 */
function dropReason(sentence: string, lang: Lang, rules: PartRules): string | undefined {
  if (FOREIGN_SCRIPT.test(sentence)) return "foreign-script";
  if (ORIGIN_CLAIM[lang].test(sentence)) return "origin-claim";
  const allowed = rules.allowed.map(normalizeForMatch).filter(Boolean).sort((a, b) => b.length - a.length);
  const rest = allowed.reduce((text, name) => text.replaceAll(name, " "), normalizeForMatch(sentence));
  if (rules.rejected.map(normalizeForMatch).some((name) => name.length >= 2 && rest.includes(name)))
    return "unverified-name";
  const look = lang === "ja" ? { ja: sentence, en: "" } : { ja: "", en: sentence };
  return appearanceProblem(look, rules.emojiName, rules.backed) ? "appearance" : undefined;
}

/** 残せない文だけを外す。外した部品と理由を dropped に足す（「usage_ja:appearance」）。 */
export function filterParts(parts: EmojiParts, rules: PartRules): { parts: EmojiParts; dropped: string[] } {
  const dropped: string[] = [];
  const filter = (name: keyof EmojiParts, lang: Lang) =>
    join(
      sentencesOf(parts[name][lang], lang).filter((sentence) => {
        const reason = dropReason(sentence, lang, rules);
        if (reason) dropped.push(`${name}_${lang}:${reason}`);
        return !reason;
      }),
      lang,
    );
  return {
    parts: {
      usage: { ja: filter("usage", "ja"), en: filter("usage", "en") },
      comment: { ja: filter("comment", "ja"), en: filter("comment", "en") },
    },
    dropped,
  };
}

// ---------------------------------------------------------------------------
// 組み立て
// ---------------------------------------------------------------------------

/** 元ネタも使う場面も残らなかったときの文。書けるのは絵文字の言葉だけ。 */
function fallbackSentence(phrase: string, lang: Lang): string {
  const word = [...stripUnsafe(phrase).replace(/[「」『』"]/g, "")].slice(0, 40).join("");
  if (lang === "ja") return word ? `「${word}」と伝えたいときに使ってね。` : "気持ちを伝えたいときに使ってね。";
  return word ? `Use it when you want to say "${word}".` : "Use it to share how you feel.";
}

/** 部品を順につなぐ。上限を超える分は、後ろの部品（ひとこと）の後ろの文から落とす。 */
function assemble(parts: readonly string[], lang: Lang, limit: number): string {
  const kept: string[] = [];
  for (const part of parts)
    for (const sentence of sentencesOf(part, lang)) {
      if (length(join([...kept, sentence], lang)) > limit) return join(kept, lang);
      kept.push(sentence);
    }
  return join(kept, lang);
}

/** 短い版 = 元ネタ + 使う場面。長い版 = 元ネタ + 使う場面 + ひとこと。どちらも空にはならない。 */
export function assembleExplanation(
  origin: LangText,
  parts: EmojiParts,
  phrase: string,
): { short: LangText; long: LangText } {
  const write = (version: "short" | "long", lang: Lang) => {
    const comment = version === "long" ? parts.comment[lang] : "";
    const body = [origin[lang], parts.usage[lang]];
    const limit = EXPLANATION_LIMITS[version][lang];
    // ひとことだけでは解説にならないので、元ネタも使う場面も無ければ言葉だけの文で始める。
    return assemble([...(assemble(body, lang, limit) ? body : [fallbackSentence(phrase, lang)]), comment], lang, limit);
  };
  return {
    short: { ja: write("short", "ja"), en: write("short", "en") },
    long: { ja: write("long", "ja"), en: write("long", "en") },
  };
}
