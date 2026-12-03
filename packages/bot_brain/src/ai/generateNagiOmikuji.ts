import { Type } from "@google/genai";
import {
  SYSTEM_INSTRUCTION,
  TONE_RULES_JA,
  omikujiItemByKey,
} from "@bsky-affirmative-bot/shared-configs";
import {
  BILINGUAL_COMMENT_INSTRUCTION,
  normalizeBilingualComment,
  type BilingualComment,
} from "./bilingualComment.js";
import { assertSourcedUrls, createUrlAllowance } from "./urlGuard.js";
import { generateContentWithRetry } from "./util.js";

/**
 * 初凪のおみくじの解説（nagi_client openspec SEASON-10）。
 *
 * 元旦おみくじ（generateOmikuji）は名前・記念日・1年前の投稿を材料にしているが、
 * 初凪の紙は紐に結ばれて誰でも読めるので、**利用者の情報を一切渡さない。**
 * 入力はタイトルと3項目だけで、これが「個人情報が混ざる余地が無い」ことの担保になる。
 */
/** v2: 項目ごとの欄に書く一言3つと、締めの一言に分ける。 */
export const NAGI_OMIKUJI_PROMPT_VERSION = "nagi-omikuji-v2";

export interface NagiOmikujiInput {
  title: string;
  /** 項目のキー（OMIKUJI_ITEMS）。 */
  items: string[];
}

export function buildNagiOmikujiPrompt(input: NagiOmikujiInput): string {
  const items = input.items
    .map((key) => omikujiItemByKey(key))
    .filter((item) => item !== undefined)
    .map((item) => `* ${item.labelJa}（${item.meaning}）`)
    .join("\n");
  return `新年の「初凪」で引かれたおみくじに、botたんとして解説を書いてください。
このおみくじは紐に結ばれて、Nagi のみんなが読めます。

# 書くこと
* このおみくじを引いた人ひとりに語りかける形で書くこと（「みんな」に紹介する形にしない）。名前は使わない。
* items: 特によかった3項目それぞれの欄に書く一言。その項目が新しい1年でどう良いのかを、本物のおみくじの欄のように短く書く。
* commentJa / commentEn: 紙の最後に添える締めの一言。タイトルの意味にやさしく触れ（アニメや漫画の元ネタがありそうなら、それとなく）、新年を気持ちよく始められる言葉で締める。

# 書かないこと
* 読んでいる人の名前・過去・状況を想像して書かないこと（このおみくじは誰が読んでもよいもの）。
* 悪い運勢・注意・警告は書かない。すべて大吉です。
* URL・ハッシュタグ・メンションは書かない。
${TONE_RULES_JA}

# おみくじ
* タイトル: ${input.title}
* 特によかった3項目:
${items}`;
}

/** 欄の見出しと同じ「恋愛：」を一言の頭に付けてくることがあるので外す。 */
export function stripItemLabel(text: string, labels: string[]): string {
  const trimmed = text.trim();
  for (const label of labels) {
    const match = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[：:]\\s*`, "i").exec(trimmed);
    if (match) return trimmed.slice(match[0].length);
  }
  return trimmed;
}

/** 日本語の欄にキリル文字・ハングル・アラビア文字などが混ざったら作り直す（量子化モデルの取り違え）。 */
export const FOREIGN_SCRIPT_IN_JA = /[\u0400-\u04FF\u0590-\u06FF\u0E00-\u0E7F\uAC00-\uD7AF]/;

export interface NagiOmikujiResult extends BilingualComment {
  /** 項目ごとの一言。入力の items と同じ順・同じ数。 */
  items: Array<{ key: string; ja: string; en: string }>;
}

export async function generateNagiOmikuji(input: NagiOmikujiInput): Promise<NagiOmikujiResult> {
  const prompt = buildNagiOmikujiPrompt(input);
  const labels = input.items.map((key) => omikujiItemByKey(key)?.labelJa ?? key);
  const response = await generateContentWithRetry(
    {
      // 引いた本人が紙を開いて待っているので standard。1人1年1回なので総量はごくわずか。
      feature: "NAGI_OMIKUJI",
      contents: [BILINGUAL_COMMENT_INSTRUCTION + "\n" + prompt],
      maxTextLength: null,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            items: {
              type: Type.ARRAY,
              minItems: input.items.length,
              maxItems: input.items.length,
              description: `次の順に、各項目の欄に書く一言: ${labels.join("、")}`,
              items: {
                type: Type.OBJECT,
                properties: {
                  ja: {
                    type: Type.STRING,
                    description: "その項目の一言（日本語・1〜2文・最大60文字・改行なし）。**敬語は使わず、botたんの口調で。**",
                  },
                  en: { type: Type.STRING, description: "ja と同じ内容の自然な英語（最大120文字）。" },
                },
                required: ["ja", "en"],
                propertyOrdering: ["ja", "en"],
              },
            },
            commentJa: {
              type: Type.STRING,
              description: "締めの一言（日本語・2〜3文・最大120文字・改行なし）。**敬語は使わず、botたんの口調で。**",
            },
            commentEn: { type: Type.STRING, description: "commentJa と同じ内容の自然な英語（最大240文字）。" },
          },
          required: ["items", "commentJa", "commentEn"],
          propertyOrdering: ["items", "commentJa", "commentEn"],
        },
        maxOutputTokens: 1024,
        temperature: 0.8,
      },
    },
    3,
  );
  const parsed = JSON.parse(response.text || "{}") as { items?: Array<{ ja?: unknown; en?: unknown }> };
  const comment = normalizeBilingualComment(parsed as Partial<BilingualComment>);
  const items = input.items.map((key, i) => {
    const item = omikujiItemByKey(key);
    const ja = typeof parsed.items?.[i]?.ja === "string" ? (parsed.items[i].ja as string) : "";
    const en = typeof parsed.items?.[i]?.en === "string" ? (parsed.items[i].en as string) : "";
    return {
      key,
      ja: stripItemLabel(ja, item ? [item.labelJa] : []),
      en: stripItemLabel(en, item ? [item.labelEn, item.key] : []),
    };
  });
  if (!comment.commentJa || !comment.commentEn || items.some((item) => !item.ja || !item.en))
    throw new Error("Empty omikuji comment");
  if ([comment.commentJa, ...items.map((item) => item.ja)].some((text) => FOREIGN_SCRIPT_IN_JA.test(text)))
    throw new Error("Omikuji comment mixed another script into Japanese");
  // 紐に結ばれた紙は公開されるので、材料に無い URL を出さない（AGENTS.md「生成文の URL とリンク」）。
  assertSourcedUrls(
    [comment.commentJa, comment.commentEn, ...items.flatMap((item) => [item.ja, item.en])],
    createUrlAllowance({ materials: [prompt] }),
    "nagi-omikuji",
  );
  return { ...comment, items };
}
