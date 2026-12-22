import { appearanceProblem } from "./emojiAppearance.js";
import { normalizeForMatch, overlap } from "./emojiEvidence.js";

/**
 * 絵文字解説の部品と組み立て（nagi_client #480、部品方式）。
 *
 * 意味と使う場面が主で、元ネタは確信が取れたときだけの従（2026-12-22 オーナー決定）。
 * モデルに文全体を書かせて検証で落とすのをやめ、部品（意味・使う場面・ひとこと）だけを書かせて、コードが文を作る。
 *   - 運営が書いた言葉・描写・元ネタと、同定したキャラの名前は、必ず入れる。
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
  /** 検索結果のページが、この種類だと書いているとみなす語。無ければ pattern と同じ。 */
  attest?: RegExp;
};

/**
 * 元ネタの種類の言い方。先に当たったものを使う。当たらない種類は書かない。
 * 「主題歌のフレーズ」のような曲の種類は入れない。作品名が曲名のことも作品のこともあり、「『祝福』の曲だよ」になる。
 */
const KINDS: readonly Kind[] = [
  { pattern: /話の(?:題名|タイトル)|サブタイトル/, ja: "エピソードのタイトル", en: "an episode title", role: "part", attest: /話の(?:題名|タイトル)|サブタイトル|第\s*[0-9０-９一-十]+\s*話|最終[話回]/ },
  { pattern: /決め(?:台詞|ゼリフ|セリフ|ぜりふ)/, ja: "決めゼリフ", en: "a signature line", role: "said", attest: /決め(?:台詞|ゼリフ|セリフ|ぜりふ)/ },
  { pattern: /四字熟語/, ja: "四字熟語", en: "a four-character Japanese idiom", role: "word" },
  { pattern: /ことわざ|諺/, ja: "ことわざ", en: "a Japanese proverb", role: "word" },
  { pattern: /故事成語|慣用句/, ja: "慣用句", en: "a Japanese idiom", role: "word" },
  { pattern: /(?:ネット|掲示板|ちゃんねる|SNS).*(?:スラング|用語|俗語)/i, ja: "ネットスラング", en: "internet slang", role: "word", attest: /スラング|ネット用語|俗語|(?:2|5|２|５)ちゃんねる|(?:2|5)ch|掲示板/i },
  { pattern: /アスキーアート|(?<![a-z])AA(?![a-z])/i, ja: "アスキーアート", en: "ASCII art", role: "word" },
  { pattern: /顔文字/, ja: "顔文字", en: "a Japanese text face", role: "word" },
  { pattern: /ミーム/, ja: "ネットミーム", en: "an internet meme", role: "word" },
  { pattern: /若者言葉|ギャル語/, ja: "若者言葉", en: "Japanese youth slang", role: "word" },
  { pattern: /流行語/, ja: "流行語", en: "a Japanese buzzword", role: "word" },
  { pattern: /スラング|俗語/, ja: "スラング", en: "slang", role: "word" },
  { pattern: /必殺技|技名|攻撃名|技の名前/, ja: "技の名前", en: "the name of a move", role: "said", attest: /技|攻撃|スキル/ },
  { pattern: /呪文|魔法/, ja: "呪文", en: "a spell", role: "said" },
  { pattern: /掛け声|叫び/, ja: "掛け声", en: "a shout", role: "said" },
  { pattern: /口癖/, ja: "口癖", en: "a pet phrase", role: "said" },
  { pattern: /セリフ|台詞|せりふ|ゼリフ|名言|発言/, ja: "セリフ", en: "a line", role: "said", attest: /セリフ|台詞|せりふ|ゼリフ|名言|迷言|語録|発言|名場面|名シーン|と言(?:っ|い)|言い放/ },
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
  /** モデルの答えた種類を、検索結果のどのページも書いていない。文には使わない。 */
  kindUnverified?: true;
  /** 運営が書いた元ネタ。裏が取れなくても必ず文にする。名前を取り出せなければ、この文をそのまま使う。 */
  byOperator?: LangText;
};

export const kindOf = (text: string): Kind | undefined => KINDS.find((kind) => kind.pattern.test(text));

export const originKind = (origin: Pick<PartsOrigin, "hasOrigin" | "kindJa" | "kindUnverified">): Kind | undefined =>
  origin.hasOrigin && !origin.kindUnverified ? kindOf(origin.kindJa) : undefined;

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

/** 運営の書いた文の終わりを、botたんの口調に寄せる（「喜んでいる」→「喜んでいるよ。」「掲示板の言葉」→「掲示板の言葉だよ。」）。 */
export function softEnd(sentence: string): string {
  const text = sentence.trim().replace(/[。．.]+$/, "");
  if (!text || /[！？!?♪〜～]$/.test(text)) return text;
  if (/(?:よ|ね|です|ます|した|ください)$/.test(text)) return `${text}。`;
  return `${text}${/(?:[一-鿿ぁ-ん][るうくぐすむぶぬ]|た|だ|ない|たい|しい)$/.test(text) ? "よ" : "だよ"}。`;
}

/** 運営の書いた元ネタを、そのまま文にする。en は確かめた訳（無ければ日本語を引用符で入れる）。 */
export function statedOrigin(note: string, en: string): LangText {
  const text = stripUnsafe(note).replace(/^(?:元ネタ|由来)\s*(?:は|[:：])\s*、?/, "").replace(/[。．.\s]+$/, "");
  if (!text) return { ja: "", en: "" };
  const [first = "", ...rest] = sentencesOf(text, "ja");
  return {
    ja: `元ネタは、${softEnd(first)}${rest.map(softEnd).join("")}`,
    en: en || `It comes from "${text.replace(/^[「『]([^「」『』]+)[」』]$/, "$1").replace(/[「」『』]/g, "'")}".`,
  };
}

/** 文に差し込む名前。検索結果から来るので、部品と同じくリンクなどを落とす。 */
const cleanName = (name: string | undefined) => stripUnsafe(name ?? "").replace(/[『』]/g, "").trim();

/**
 * 元ネタの文の候補を、詳しい順に並べる（作品名と人物名が長くて上限を超えたら、次の短い形を使う）。
 * 作品名・人物名は、裏の取れたもの（verifyOrigin の works・people）だけを渡すこと。
 */
function originSentences(origin: PartsOrigin): LangText[] {
  if (!origin.hasOrigin) return [];
  if (origin.byOperator && !origin.works.length && !origin.people.length) return [origin.byOperator];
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
    if (kind?.role === "word" && source) return `${source}${kind.ja === "あいさつ" ? "の" : "が元ネタの"}${kind.ja}だよ。`;
    if (kind?.role === "word") return `${kind.ja}だよ。`;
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

/**
 * 元ネタの文が言うことを、ほかの文がもう言っているか（:trap_card: で「遊戯王の罠カードのアイコンだよ。」と
 * 「『遊戯王』が元ネタだよ。」が並んだ）。元ネタの文が足すのが名前だけのときに限る。種類（セリフ・キャラクターなど）を
 * 足す文は、名前が出ていても残す。名前は、日本語・英語のどちらの書き方で出ていてもよい（遊戯王 / Yu-Gi-Oh!）。
 * note は運営が書いた元ネタ欄。名前を取り出せず、その文をそのまま元ネタの文にするときに見る。
 */
export function originAlreadyTold(origin: PartsOrigin, text: string, note = ""): boolean {
  if (!origin.hasOrigin || originKind(origin)) return false;
  const told = normalizeForMatch(text);
  const mentioned = (name: string | undefined) => {
    const key = normalizeForMatch(cleanName(name).replace(/[《》]/g, ""));
    return [...key].length >= 2 && told.includes(key);
  };
  const work = origin.works.find((item) => item.requested) ?? origin.works[0];
  const named = [work, origin.people[0]].filter((item): item is PartsName => Boolean(item));
  if (named.length) return named.every((item) => mentioned(item.ja) || mentioned(item.en));
  return Boolean(origin.byOperator) && mentioned(note.replace(/^\s*(?:元ネタ|由来)\s*(?:は|[:：])\s*、?/, ""));
}

/** 元ネタの文だけを見るとき。書けるものが無ければ空。 */
export function originSentence(origin: PartsOrigin): LangText {
  const forms = originSentences(origin);
  const pick = (lang: Lang) =>
    forms.find((form) => form[lang] && length(form[lang]) <= EXPLANATION_LIMITS.short[lang])?.[lang] ?? "";
  return { ja: pick("ja"), en: pick("en") };
}

// ---------------------------------------------------------------------------
// モデルの書いた部品
// ---------------------------------------------------------------------------

export type EmojiParts = { meaning: LangText; usage: LangText; comment: LangText };
export const PART_NAMES = ["meaning", "usage", "comment"] as const satisfies readonly (keyof EmojiParts)[];
export const emptyParts = (): EmojiParts => ({
  meaning: { ja: "", en: "" },
  usage: { ja: "", en: "" },
  comment: { ja: "", en: "" },
});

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
  let text = stripUnsafe(raw).replace(/^(?:意味|使う場面|ひとこと|meaning|usage|comment)(?:_(?:ja|en))?\s*[:：]\s*/i, "");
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
  /** 書いてはいけない秘密の設定に触れているか（emojiCharacters.ts の mentionsSecret）。 */
  secret?: (sentence: string) => boolean;
};

/** この文を外す理由。残してよければ undefined。 */
function dropReason(sentence: string, lang: Lang, rules: PartRules): string | undefined {
  if (FOREIGN_SCRIPT.test(sentence)) return "foreign-script";
  // 日本語の文に、材料に無い英単語などが混ざる（「大きな ayuda をしてもらった」）。固有名詞は大文字で始まるので見ない。
  if (lang === "ja") {
    const known = [rules.emojiName, ...rules.allowed, ...rules.backed].join(" ").toLowerCase();
    if ((sentence.match(/(?<![A-Za-z])[a-z]{4,}/g) ?? []).some((word) => !known.includes(word))) return "foreign-word";
  }
  if (rules.secret?.(sentence)) return "secret";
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
  const kept = emptyParts();
  for (const name of PART_NAMES) kept[name] = { ja: filter(name, "ja"), en: filter(name, "en") };
  return { parts: kept, dropped };
}

// ---------------------------------------------------------------------------
// 組み立て
// ---------------------------------------------------------------------------

/** 意味も使う場面も残らなかったときの文。書けるのは絵文字の言葉だけ。 */
function fallbackSentence(words: string, lang: Lang): string {
  const word = [...words.replace(/[「」『』"]/g, "")].slice(0, 40).join("");
  if (lang === "ja") return word ? `「${word}」と伝えたいときに使ってね。` : "気持ちを伝えたいときに使ってね。";
  return word ? `Use it when you want to say "${word}".` : "Use it to share how you feel.";
}

/** 同定したキャラと、運営が書いた「書いてある文字」の文。どちらも無ければ空。 */
function headSentence(characters: readonly { ja: string; en: string; introEn: string }[], words: string, lang: Lang): string {
  if (lang === "ja") {
    const who = characters.map((character) => character.ja).join("と");
    if (!who && !words) return "";
    return `${[who, words && `「${words}」`].filter(Boolean).join("の")}の絵文字だよ。`;
  }
  const who =
    characters.length > 1
      ? `${characters.map((character) => character.en).join(" and ")} from Bot-tan's world`
      : (characters[0]?.introEn ?? "");
  if (who) return `It's an emoji of ${who}${words && `, with the words "${words}"`}.`;
  return words && `It says "${words}".`;
}

/** 上限に合わせて切る。読点があればそこまで。運営の書いた文にだけ使う（落とすより、短くても残す）。 */
function clip(text: string, max: number): string {
  if (length(text) <= max) return text;
  if (max < 8) return "";
  const cut = [...text].slice(0, max - 1).join("");
  const comma = cut.lastIndexOf("、");
  return `${comma >= max / 2 ? cut.slice(0, comma) : cut}…`;
}

/**
 * 解説の1区切り。forms は詳しい順の言い方で、入る最初の1つを使う。sentences は前から入るだけ使う。
 * first は最初の文を入れる順、rest は2文目以降を入れる順（小さいほど先）。must は、入らなければ切ってでも入れる。
 */
type Piece = { first: number; rest?: number; must?: boolean } & ({ forms: string[] } | { sentences: string[] });

/** 大事な順に入れ、書いてある順に並べる。上限を超える文は入れず、その区切りの続きも入れない。 */
function fit(pieces: readonly Piece[], lang: Lang, limit: number): string[] {
  const chosen: string[][] = pieces.map(() => []);
  const written = () => join(chosen.flat(), lang);
  const add = (index: number, text: string) => {
    if (!text) return false;
    chosen[index].push(text);
    if (length(written()) <= limit) return true;
    chosen[index].pop();
    return false;
  };
  const steps = pieces.flatMap((piece, index) => {
    const texts = "forms" in piece ? piece.forms : piece.sentences;
    const first = {
      order: piece.first,
      run: () => {
        const ok = ("forms" in piece ? texts : texts.slice(0, 1)).some((text) => add(index, text));
        const last = texts.filter(Boolean).at(-1);
        const room = limit - length(written()) - (lang === "en" ? 1 : 0);
        if (!ok && piece.must && last) add(index, clip("forms" in piece ? last : texts[0], room));
      },
    };
    if ("forms" in piece) return [first];
    const rest = {
      order: piece.rest ?? piece.first,
      run: () => {
        if (chosen[index][0] === texts[0]) texts.slice(1).every((text) => add(index, text));
      },
    };
    return [first, rest];
  });
  for (const step of steps.sort((a, b) => a.order - b.order)) step.run();
  return chosen.map((texts) => join(texts, lang));
}

export type Composition = {
  origin: PartsOrigin;
  parts: EmojiParts;
  /** 絵文字の言葉。キャラだけの絵文字のように、言葉が無ければ空。 */
  phrase: string;
  characters?: readonly { ja: string; en: string; introEn: string }[];
  /** 運営が書いた、書いてある文字と描写。信じて、必ず入れる。origin は元ネタ欄の原文で、重なりを見るためだけに使う。 */
  operator?: { words?: string; description?: string; origin?: string };
};

/** 描写の1文が、書けた解説に反映されているとみなす重なり（2文字組）。 */
const REFLECTED = 0.4;

/**
 * 長い版 = 意味 + 使う場面 + 元ネタ + ひとこと。短い版は、ひとことを除いたもの。どちらも空にはならない。
 * キャラの名前と運営の書いたものを先に確保し、残りに意味・使う場面・元ネタ・ひとことの順で入れる。
 */
export function assembleExplanation(input: Composition): { short: LangText; long: LangText } {
  const { origin, parts, characters = [] } = input;
  const phrase = stripUnsafe(input.phrase);
  const words = stripUnsafe(input.operator?.words ?? "");
  const description = stripUnsafe(input.operator?.description ?? "");
  const forms = originSentences(origin);
  const kind = originKind(origin);

  const write = (version: "short" | "long", lang: Lang): string => {
    // 言葉の種類だけの文は、意味に同じことが書いてあれば繰り返さない（「…という意味の若者言葉だよ。若者言葉だよ。」）。
    const said = (text: string) => kind?.role === "word" && text === `${kind.ja}だよ。` && parts.meaning.ja.includes(kind.ja);
    const originForms = forms.map((form) => form[lang]).filter((text) => !said(text));
    const fillWith = (head: string, usage: string, stated: string[], originTexts: string[]) =>
      fit(
        [
          { first: 0, must: true, forms: [head] },
          { first: 2, must: true, sentences: stated },
          { first: 3, rest: 6, sentences: sentencesOf(parts.meaning[lang], lang) },
          { first: 4, rest: 6, sentences: sentencesOf(usage, lang) },
          origin.byOperator
            ? { first: 1, must: true, forms: originTexts }
            : { first: 5, forms: originTexts },
          { first: 7, sentences: version === "long" ? sentencesOf(parts.comment[lang], lang) : [] },
        ],
        lang,
        EXPLANATION_LIMITS[version][lang],
      );
    // 運営の描写などで元ネタの名前をもう書いていれば、元ネタの文を重ねない。外すと文が入れ替わることがあるので、
    // 外した後も名前が残っているときだけ外す。
    const fill = (head: string, usage: string, stated: string[]) => {
      const told = (pieces: string[]) =>
        originAlreadyTold(origin, join(pieces.slice(0, 4), lang), input.operator?.origin ?? "");
      const pieces = fillWith(head, usage, stated, originForms);
      if (!pieces[4] || !told(pieces)) return pieces;
      const without = fillWith(head, usage, stated, []);
      return told(without) ? without : pieces;
    };
    // 描写は使う場面の部品に書かせる。書けた文に反映されていない文だけ、運営の文をそのまま入れる。
    const build = (head: string, usage: string) => {
      const told = lang === "ja" ? sentencesOf(description, "ja") : [];
      let missing: string[] = [];
      for (;;) {
        const pieces = fill(head, usage, missing.map(softEnd));
        // 足した文に押し出されて、反映していた部品のほうが落ちることがある。増えなくなるまで見直す。
        const written = join(pieces, lang);
        const next = told.filter((sentence) => missing.includes(sentence) || overlap(written, sentence) < REFLECTED);
        if (next.length === missing.length) return pieces;
        missing = next;
      }
    };
    const compose = (head: string): string => {
      const pieces = build(head, parts.usage[lang]);
      const [, stated, meaning, usage] = pieces;
      // ひとことや元ネタだけでは解説にならない。
      return join(stated || meaning || usage ? pieces : build(head, fallbackSentence(phrase, lang)), lang);
    };
    const who = headSentence(characters, "", lang);
    const plain = compose(who);
    // キャラの名前の一部（「全肯定botたん」の「全肯定」）は、言葉を書いたことにしない。
    return words && !plain.replace(who, "").includes(words) ? compose(headSentence(characters, words, lang)) : plain;
  };
  return {
    short: { ja: write("short", "ja"), en: write("short", "en") },
    long: { ja: write("long", "ja"), en: write("long", "en") },
  };
}
