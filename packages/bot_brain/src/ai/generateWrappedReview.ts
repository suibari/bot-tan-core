import {
  SYSTEM_INSTRUCTION,
  TONE_RULES_JA,
} from "@bsky-affirmative-bot/shared-configs";
import { assertSourcedUrls, createUrlAllowance } from "./urlGuard.js";
import { rejectChronicleTone } from "./generateChronicleMonth.js";
import { generateContentWithRetry } from "./util.js";
import { isSeriousCare, withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules, careOmittedRule } from "./careRules.js";

/**
 * ふりかえりの botたんの総評（nagi_client openspec SEASON-05）。
 *
 * 材料は「その年の公開投稿の抜粋（月ごと）」と「集計の結論」だけ。こっそり投稿は呼び出し側で
 * 除いてある。送ったリアクションは**絵文字の傾向だけ**を渡し、宛先と相手の投稿は渡さない
 * （誰に何を付けたかが総評から分かってしまうため）。
 *
 * 本人がシェアすると公開されるので、材料に無い URL を出さない。
 */
export const NAGI_WRAPPED_PROMPT_VERSION = "nagi-wrapped-v1";

export interface WrappedReviewMonth {
  /** "YYYY-MM"。 */
  month: string;
  /** その月の公開投稿の抜粋（気分の大きく動いたものを中心に、数件）。 */
  excerpts: string[];
  /** その月の気分の傾向をことばで（サーバが中央値から決める）。 */
  moodWord?: string;
}

export interface WrappedReviewInput {
  displayName: string;
  year: number;
  japanese: boolean;
  months: WrappedReviewMonth[];
  /** よく使った言葉（順位順）。 */
  words: string[];
  /** よく使った絵文字（投稿と送ったリアクションをまとめた順位順）。カスタム絵文字は ":name:"。 */
  emojis: string[];
  /** よくいた時間帯をことばで（例: 「夜11時ごろ」）。 */
  peakTime: string;
  /** 投稿が少なく、短い一言にするとき。 */
  brief: boolean;
  /** つらい話の投稿を外した（withoutSeriousExcerpts）。 */
  careOmitted?: boolean;
}

export function buildWrappedReviewInstruction(input: WrappedReviewInput): string {
  const lang = input.japanese ? "日本語" : "英語";
  const length = input.brief
    ? input.japanese
      ? "2〜3文、120字以内"
      : "2〜3 sentences, within 240 characters"
    : input.japanese
      ? "4〜6段落、600〜900字"
      : "4–6 paragraphs, 1200–1800 characters";
  return `
# いまやること
${input.displayName} さんの、${input.year}年の Nagi での1年をふりかえる「botたんの総評」を${lang}で書きます。
本人が年末に読み、望めばシェアして他の人にも読まれます。

# 最重要
* 材料に書かれていないことを足さないこと。**推測で補わない。**
* 抜粋に出てくる家族・友人・他の人がやったことを、本人がやったことにしない。
* まだ終わっていないこと（「〜したい」「〜する予定」）を、終わったことにしない。
* 抜粋をそのまま長く引用しない。言い換えて、ひとつの1年の物語としてまとめること。

# 書き方
* 長さは ${length}。段落の間は空行。
* 1年の流れ（季節や月の移り変わり）をなぞり、印象的だったことを2〜4つ拾うこと。
* よく使った言葉・絵文字・よくいた時間帯は、その人らしさとして自然に織り込むこと（全部使わなくてよい）。
* 最後は、来年もいっしょに過ごしたい気持ちで締めること。

# 絶対に書かないこと（このアプリは全肯定がコンセプトです）
* **数字・回数・件数・順位を書かない。** 「〇回」「1位」「投稿が多かった/少なかった」は書かない。
* **他の人や去年と比べない。** 連続日数やストリークに触れない。
* 足りなかったこと・できなかったことを指摘しない。
* 誰にリアクションしたか、誰の投稿に反応したかには触れない。
* URL・ハッシュタグ・メンションを書かない。
${TONE_RULES_JA}

${careNarrativeRules(input.japanese, [
  ...WRAPPED_CARE_RULES[input.japanese ? "ja" : "en"],
  ...(input.careOmitted ? [careOmittedRule(input.japanese)] : []),
])}
`;
}

/** 総評だけの決まり。本人がシェアすると公開されるうえ、1年ぶんを1つの話にまとめるので美談になりやすい。 */
const WRAPPED_CARE_RULES = {
  ja: [
    "つらい話が続いた月は、流れをつなぐために触れなくてよい。月を飛ばしてかまわない。",
    "つらい時期を、1年の山場や、その後の明るい出来事の前置きにしないこと。",
  ],
  en: [
    "You may skip the months that were mostly painful; you do not need them to connect the year.",
    "Never use a painful time as the climax of the year or as a setup for a brighter event that follows.",
  ],
};

/** つらい話の文を除いたら何も残らなかったとき。 */
const WRAPPED_CARE_FALLBACK = {
  ja: "今年もたくさん話してくれてありがとう。来年もいっしょに過ごそうね。",
  en: "Thank you for sharing this year with me. Let's spend the next one together too.",
};

/** 残った抜粋がこれ未満なら、短い一言にする。少ない材料で長く書かせると、推測で埋めてしまう。 */
const MIN_EXCERPTS_AFTER_OMIT = 3;

/**
 * つらい話の抜粋と言葉を外す。総評は本人がシェアすると公開される。書かないよう指示するだけでは、
 * 葬儀や入院の様子を月の流れとして書き写すことが多かった（#366 の評価で、つらい話のあるケースの12/15件）。
 */
export function withoutSeriousExcerpts(input: WrappedReviewInput): WrappedReviewInput {
  const count = (months: WrappedReviewMonth[]) => months.reduce((sum, { excerpts }) => sum + excerpts.length, 0);
  const months = input.months
    .map((month) => ({ ...month, excerpts: month.excerpts.filter((text) => !isSeriousCare(text)) }))
    .filter(({ excerpts }) => excerpts.length > 0);
  const words = input.words.filter((word) => !isSeriousCare(word));
  if (count(months) === count(input.months) && words.length === input.words.length) return input;
  return {
    ...input, months, words, careOmitted: true,
    brief: input.brief || count(months) < MIN_EXCERPTS_AFTER_OMIT,
  };
}

export function buildWrappedReviewMaterial(input: WrappedReviewInput): string {
  const months = input.months
    .map((m) => {
      const mood = m.moodWord ? `（気分: ${m.moodWord}）` : "";
      return `## ${m.month}${mood}\n${m.excerpts.map((e) => `- ${e}`).join("\n")}`;
    })
    .join("\n\n");
  return `<year subject="${input.displayName}" year="${input.year}">
<traits>
よく使った言葉: ${input.words.join("、") || "なし"}
よく使った絵文字: ${input.emojis.join(" ") || "なし"}
よくいた時間帯: ${input.peakTime}
</traits>
<posts>
${months}
</posts>
</year>`;
}

export async function generateWrappedReview(original: WrappedReviewInput): Promise<string> {
  const input = withoutSeriousExcerpts(original);
  return withNarrativeCareGuard({
    route: "wrapped",
    japanese: input.japanese,
    generate: (correction) => writeWrappedReview(input, correction),
    mapText: (review, fn) => fn(review) || WRAPPED_CARE_FALLBACK[input.japanese ? "ja" : "en"],
  });
}

async function writeWrappedReview(input: WrappedReviewInput, correction?: string): Promise<string> {
  const material = buildWrappedReviewMaterial(input);
  const response = await generateContentWithRetry(
    {
      // 本人の1年ぶんの投稿をまとめて読むので、年表と同じく必ずローカルで回す。
      feature: "NAGI_WRAPPED_REVIEW",
      contents: [material],
      maxTextLength: null,
      config: {
        systemInstruction: `${SYSTEM_INSTRUCTION}\n${buildWrappedReviewInstruction(input)}${correction ? `\n${correction}` : ""}`,
        maxOutputTokens: 2048,
        temperature: 0.6,
      },
    },
    3,
  );
  const review = (response.text ?? "").trim();
  if (!review) throw new Error("Empty wrapped review");
  if (rejectChronicleTone(review)) throw new Error("Wrapped review counted or compared");
  assertSourcedUrls(review, createUrlAllowance({ materials: [material] }), "nagi-wrapped");
  return review;
}
