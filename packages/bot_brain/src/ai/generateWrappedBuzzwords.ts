import { Type } from "@google/genai";
import {
  BUZZWORD_MAX_AWARDS,
  SYSTEM_INSTRUCTION,
  containsNegativeWord,
  TONE_RULES_JA,
  type BuzzwordCandidate,
  type BuzzwordTimeOfDay,
  type WrappedBuzzword,
  type WrappedBuzzwordInput,
} from "@bsky-affirmative-bot/shared-configs";
import { rejectChronicleTone } from "./generateChronicleMonth.js";
import { generateContentWithRetry } from "./util.js";

/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-18）。
 *
 * 候補はサーバが「ポジティブな投稿でよく使った言葉」から機械的に拾ってある（pickBuzzwordCandidates）。
 * ここでは LLM が抜粋の文脈を見て大賞とノミネートを選び、1語ずつ botたんの一言を書く。
 *
 * **選ぶのと書くのを別の呼び出しにしてある。** アドカレ（generateAdventPick）で、12B に選考と
 * 文面を1回でやらせると欄が崩れたため、同じ形にそろえた。
 */
export const NAGI_WRAPPED_BUZZWORD_PROMPT_VERSION = "nagi-wrapped-buzzword-v1";

export const BUZZWORD_COMMENT_MAX_JA = 70;
export const BUZZWORD_COMMENT_MAX_EN = 200;
/** 一言が検査に通らなかったときに書き直させる回数。 */
const COMMENT_ATTEMPTS = 3;

const flat = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

const TIME_LABEL_JA: Record<BuzzwordTimeOfDay, string> = {
  morning: "朝",
  daytime: "昼",
  evening: "夕方〜夜",
  night: "夜ふけ",
};

function describeCandidate(candidate: BuzzwordCandidate): string {
  const when = [
    candidate.months.length ? `よく使った月: ${candidate.months.map((m) => `${m}月`).join("・")}` : "",
    candidate.timeOfDay ? `よく使った時間帯: ${TIME_LABEL_JA[candidate.timeOfDay]}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
  return `${when ? `（${when}）\n` : ""}${candidate.excerpts.map((e) => `- ${e}`).join("\n")}`;
}

export const buildBuzzwordPickInstruction = (input: WrappedBuzzwordInput): string =>
  `あなた（botたん）は、Nagi のふりかえりで「全肯定流行語大賞」を選びます。
この人がこの1年、**うれしい・楽しい・好き・がんばった**場面でよく使っていた言葉の中から、
本人が「たしかにこの言葉、よく使ってた！」と納得してにっこりできるものを選んで表彰します。
本人が読み、望めばシェアして他の人にも見られます。ここでは**番号を選ぶだけ**です。一言はあとで別に書きます。

# 選び方
* 候補の言葉と、その言葉を使った投稿の抜粋を最後に渡します。候補は使った投稿が多い順に並んでいます。
* 抜粋を読み、その人らしさや1年の楽しい場面が伝わる言葉を優先する。好きなもの・趣味・口ぐせ・よろこびの言葉など。
* **大賞をいちばん先頭に**、ノミネートを続けて、合わせて最大${BUZZWORD_MAX_AWARDS}つの番号を picks に入れる。
  ふさわしい言葉が1つしかなければ1つだけでよい。1つも無ければ picks を空にする。

# 選ばないもの
* ネガティブな言葉、愚痴・不調・疲れ・落ち込みの場面で使われている言葉。抜粋の中で、つらい話の中に出てくるもの。
* センシティブな言葉（病気や体のこと、お金の具体的な話、性的な話題、住所・勤務先・本名など個人が分かる情報）。
* **人の名前・あだ名・アカウント名。** 家族や友だちを指す言葉。
* 意味の薄い言葉（「本当」「すごく」「今回」「みんな」など）、文の切れ端で言葉になっていないもの。
* 同じものを指す言葉や、ふだん続けて1つの言葉として使っているもの（「音楽」と「プレーヤー」、「絵かき」と「絵描き」など）は、
  どちらか1つだけを選ぶ。
* 皮肉や冗談としてしか使われていないもの。`;

export const buildBuzzwordPickCandidates = (input: WrappedBuzzwordInput): string => {
  const list = input.candidates
    .map((c, index) => `${index + 1}. 「${c.term}」\n${describeCandidate(c)}`)
    .join("\n-----\n");
  return `# 候補の言葉（番号と言葉、その言葉を使った投稿の抜粋）
-----
${list}
`;
};

export const buildBuzzwordCommentInstruction = (input: { japanese: boolean; grand: boolean }): string => {
  const lang = input.japanese ? "日本語" : "英語";
  const length = input.japanese ? `1〜2文、${BUZZWORD_COMMENT_MAX_JA}文字以内` : `1–2 sentences, within ${BUZZWORD_COMMENT_MAX_EN} characters`;
  return `あなた（botたん）は、Nagi のふりかえりの「全肯定流行語大賞」で、${input.grand ? "**大賞**" : "ノミネート"}に選ばれた言葉に一言を添えます。
最後に渡す言葉と、本人がその言葉を使った投稿の抜粋を読んで、
**この人がどんな場面でこの言葉をよく使っていたか**を、本人に語りかけるように${lang}で書きます。
本人が読み、望めばシェアして他の人にも見られます。

# 書き方
* 長さは ${length}。改行しない。
* 抜粋から読み取れる場面（何をしているとき・何が好きなとき・どんな気持ちのとき）を、言い換えてまとめる。
  ${input.grand ? "大賞なので、最後に「大賞おめでとう」の気持ちを込める。" : "ノミネートなので、さらっと明るく。"}
* **うれしい・楽しい場面だけを書く。** 抜粋につらいこと・疲れ・悩みが出てきても、一言では触れない。
* 抜粋の文章をそのまま長く写さない。抜粋に無いことを足さない。行為の主体と時制を取り違えない。
* **数字・回数・順位を書かない。** 「〇回」「1位」「いちばん多かった」は書かない。人や去年と比べない。
* ほかの人の名前、URL・ハッシュタグ・メンションを書かない。見出しや「一言：」などの作業メモを書かない。
${TONE_RULES_JA}`;
};

export const buildBuzzwordCommentMaterial = (candidate: BuzzwordCandidate): string =>
  `# 選ばれた言葉「${candidate.term}」と、その言葉を使った投稿の抜粋
-----
${describeCandidate(candidate)}
`;

const META_PATTERN = /一言|コメント|大賞[:：]|ノミネート[:：]|候補|番号|抜粋|comment|pick/i;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu;

/** 載せられない一言なら理由を返す。通れば undefined。 */
export function buzzwordCommentProblem(comment: string, japanese: boolean): string | undefined {
  if (/[0-9０-９]/.test(comment)) return "number";
  if (/https?:|[#＃@]\S/.test(comment)) return "link";
  if (META_PATTERN.test(comment)) return "meta leaked";
  if (containsNegativeWord(comment) || /比べ|compared/i.test(comment)) return "negative";
  if (rejectChronicleTone(comment) || /いちばん多|一番多|most often|the most/i.test(comment)) return "counted";
  if (japanese) {
    if (comment.length < 15 || comment.length > BUZZWORD_COMMENT_MAX_JA + 10) return "length";
    if (!KANA.test(comment)) return "not japanese";
    if (/(です|ます|でした|ました|ください)[。！!]?$/.test(comment)) return "polite";
  } else {
    if (comment.length < 20 || comment.length > BUZZWORD_COMMENT_MAX_EN + 20) return "length";
    if ((comment.match(JAPANESE) ?? []).length > 2) return "english has japanese";
  }
  return undefined;
}

/**
 * 選んだ番号から、先に選んだ言葉とふだん続けて書かれている言葉（「音楽」と「プレーヤー」など）を外す。
 * 12B は指示しても両方を選ぶことがあったため、抜粋の半分以上で隣り合っていれば同じ言葉とみなす。
 */
export function dropJoinedPicks(picks: number[], candidates: BuzzwordCandidate[]): number[] {
  const kept: number[] = [];
  for (const pick of picks) {
    const candidate = candidates[pick - 1];
    const joined = kept.some((k) => {
      const other = candidates[k - 1].term;
      const together = (excerpts: string[], a: string, b: string) =>
        excerpts.filter((e) => {
          const lower = e.toLowerCase();
          return lower.includes(a + b) || lower.includes(b + a);
        }).length * 2 >= excerpts.length;
      return (
        together(candidate.excerpts, candidate.term, other) || together(candidates[k - 1].excerpts, candidate.term, other)
      );
    });
    if (!joined) kept.push(pick);
  }
  return kept;
}

/** 候補から大賞を先頭に最大3つの番号（1始まり）を選ぶ。 */
async function pickBuzzwords(input: WrappedBuzzwordInput): Promise<number[]> {
  const response = await generateContentWithRetry(
    {
      feature: "NAGI_WRAPPED_BUZZWORD",
      // 指示が先、本人の投稿の抜粋は最後（AGENTS.md「プロンプトの並び順」）。
      contents: [buildBuzzwordPickInstruction(input), buildBuzzwordPickCandidates(input)],
      maxTextLength: null,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        temperature: 0.4,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            // 先に短く理由を書かせてから番号を出させる（いきなり番号だと読まずに上から選びやすい）。
            reason: { type: Type.STRING, description: "選んだ理由（日本語・60文字以内）。" },
            picks: {
              type: Type.ARRAY,
              items: { type: Type.INTEGER },
              description: `大賞を先頭に、選んだ言葉の番号（1〜${input.candidates.length}）を最大${BUZZWORD_MAX_AWARDS}つ。無ければ空。`,
            },
          },
          required: ["reason", "picks"],
          propertyOrdering: ["reason", "picks"],
        },
      },
    },
    3,
  );
  try {
    const picks = (JSON.parse(response.text || "{}") as { picks?: unknown }).picks;
    if (!Array.isArray(picks)) return [];
    const valid = picks
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= input.candidates.length);
    return dropJoinedPicks([...new Set(valid)], input.candidates).slice(0, BUZZWORD_MAX_AWARDS);
  } catch (e) {
    console.error("[ERROR] Failed to parse wrapped buzzword pick JSON:", e);
    return [];
  }
}

async function writeBuzzwordComment(
  candidate: BuzzwordCandidate,
  japanese: boolean,
  grand: boolean,
): Promise<string | undefined> {
  const response = await generateContentWithRetry(
    {
      feature: "NAGI_WRAPPED_BUZZWORD",
      contents: [buildBuzzwordCommentInstruction({ japanese, grand }), buildBuzzwordCommentMaterial(candidate)],
      maxTextLength: null,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        temperature: 0.7,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            comment: {
              type: Type.STRING,
              description: japanese
                ? `botたんの一言（日本語・1〜2文・${BUZZWORD_COMMENT_MAX_JA}文字以内）。`
                : `bot-tan's comment in English (1–2 sentences, within ${BUZZWORD_COMMENT_MAX_EN} characters).`,
            },
          },
          required: ["comment"],
        },
      },
    },
    3,
  );
  try {
    return flat((JSON.parse(response.text || "{}") as { comment?: unknown }).comment);
  } catch (e) {
    console.error("[ERROR] Failed to parse wrapped buzzword comment JSON:", e);
    return undefined;
  }
}

/**
 * 大賞を先頭にした流行語大賞を返す。候補が無い・選ばれない・一言が書けなければ空配列（欄を出さない）。
 * 一言が書き直しても検査に通らない言葉は外し、残りを繰り上げる。
 */
export async function generateWrappedBuzzwords(input: WrappedBuzzwordInput): Promise<WrappedBuzzword[]> {
  if (!input.candidates.length) return [];
  const picks = await pickBuzzwords(input);
  const awards: WrappedBuzzword[] = [];
  for (const pick of picks) {
    const candidate = input.candidates[pick - 1];
    for (let attempt = 0; attempt < COMMENT_ATTEMPTS; attempt += 1) {
      const comment = await writeBuzzwordComment(candidate, input.japanese, awards.length === 0);
      if (comment && !buzzwordCommentProblem(comment, input.japanese)) {
        awards.push({ term: candidate.term, comment });
        break;
      }
    }
  }
  return awards;
}
