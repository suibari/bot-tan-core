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
export const NAGI_OMIKUJI_PROMPT_VERSION = "nagi-omikuji-v1";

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
* おみくじのタイトルの意味を、明るく解説すること。アニメや漫画の元ネタがありそうなら、それとなく触れてよい。
* 特によかった3項目それぞれが、新しい1年でどう良いのかを書くこと。
* 読んだ人が新年を気持ちよく始められる、あたたかい締めにすること。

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

export async function generateNagiOmikuji(input: NagiOmikujiInput): Promise<BilingualComment> {
  const prompt = buildNagiOmikujiPrompt(input);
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
            commentJa: {
              type: Type.STRING,
              description:
                "おみくじの解説（日本語・3〜5文・最大260文字・改行なし）。**敬語は使わず、botたんの口調（〜だよ/〜だね）で書くこと。**",
            },
            commentEn: {
              type: Type.STRING,
              description: "commentJa と同じ内容の自然な英語（最大520文字・改行なし）。",
            },
          },
          required: ["commentJa", "commentEn"],
          propertyOrdering: ["commentJa", "commentEn"],
        },
        maxOutputTokens: 1024,
        temperature: 0.8,
      },
    },
    3,
  );
  const comment = normalizeBilingualComment(JSON.parse(response.text || "{}"));
  if (!comment.commentJa || !comment.commentEn) throw new Error("Empty omikuji comment");
  // 紐に結ばれた紙は公開されるので、材料に無い URL を出さない（AGENTS.md「生成文の URL とリンク」）。
  assertSourcedUrls([comment.commentJa, comment.commentEn], createUrlAllowance({ materials: [prompt] }), "nagi-omikuji");
  return comment;
}
