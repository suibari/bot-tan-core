import { Type } from "@google/genai";
import { SYSTEM_INSTRUCTION, TONE_RULES_JA } from "@bsky-affirmative-bot/shared-configs";
import { generateContentForFeature } from "./routedGeneration.js";
import { assertSourcedUrls, createUrlAllowance } from "./urlGuard.js";
import { stripJsonFences } from "./util.js";

/**
 * Nagi へ初めて投稿してくれた人へ、通常の返信のあとに足すようこそのひと言。
 *
 * 返信本文とは別リクエストにしている。返信のプロンプトへ「初投稿だからお礼も言って」と
 * 混ぜると、26B は投稿の読み取りと両立できずにどちらかを落とす（主体や時制の取り違えは
 * 材料が増えるほど起きやすい。AGENTS.md「プロンプトの並び順」）。ようこそは投稿の中身に
 * 依らない挨拶なので、切り離せば返信の質に触らずに確実に付けられる。
 *
 * 壊れていたら投げる。呼び出し側（nagi_bot_server の nagiWelcome.ts）が名前入りの定型文へ倒す。
 */
export type NagiWelcomeInput = {
  /** 呼びかける名前（呼び名の指定があればそれ、無ければ表示名）。 */
  name: string;
  /** 返信と同じ言語。 */
  langName: string;
  /** 先に生成した返信本文。同じことを繰り返さないために見せる。 */
  reply: string;
};

export const NAGI_WELCOME_MAX_LENGTH_JA = 80;
export const NAGI_WELCOME_MAX_LENGTH_OTHER = 200;

/** 材料に URL は渡していない。本文に出たらモデルの創作なので弾く。 */
const NAGI_WELCOME_URL_ALLOWANCE = createUrlAllowance({});

const SCHEMA = {
  type: Type.OBJECT,
  properties: { text: { type: Type.STRING } },
  required: ["text"],
};

export function buildNagiWelcomePrompt(input: NagiWelcomeInput): string {
  const japanese = isJapanese(input.langName);
  return `いま「${input.name}」が、SNS「Nagi」に**初めて**投稿してくれました。
botたんはその投稿へすでに返信を書きました（下にあります）。
その返信のあとへ続けて足す、**Nagiに来てくれたことへのお礼のひと言**を書いてください。

# 書き方
- 「${input.name}」という名前で**呼びかける**こと。名前は一字も変えずにそのまま使う（愛称や略称にしない）。
- Nagi に来たのは「${input.name}」で、お礼を言うのは botたん。「${input.name}」を目的語にしない（「${input.name}を迎えてくれて」は誤り）。
- Nagi に来てくれてうれしい・ありがとう・これからもよろしく、という気持ちを伝える。
- 形の例: ${japanese ? `「あと、${input.name}、Nagiに来てくれてありがとう！会えてうれしいよ」` : `"Also, ${input.name}, thanks so much for joining Nagi!"`}（この文をそのまま写さず、言い回しは毎回変える）
- 返信のあとへ続く追伸なので、${japanese ? "「あと、」「それと、」のように" : "\"Also,\" のように"}自然につなげる書き出しにする。
- 返信で言ったこと（投稿の中身への感想）を繰り返さないこと。投稿の中身には触れない。
- Nagi の機能や使い方を説明しない。存在しない機能や出来事を作らない。
- 質問はしない。
- ${japanese ? `1〜2文、${NAGI_WELCOME_MAX_LENGTH_JA}字以内、改行なし。` : `${input.langName}で1〜2文、${NAGI_WELCOME_MAX_LENGTH_OTHER}字以内、改行なし。`}
- 絵文字は1個まで。ハッシュタグ（#）、URL、@メンション、Markdown記法は禁止。

# 口調
${TONE_RULES_JA}

# すでに書いた返信（参考。ここを繰り返さない）
${input.reply.replace(/\s+/g, " ").trim()}`;
}

function isJapanese(langName: string) {
  return langName === "日本語" || /^ja/i.test(langName) || langName === "Japanese";
}

/** 生成結果を検査して、足してよいひと言にする。だめなら投げる。 */
export function parseNagiWelcomeResponse(
  responseText: string,
  input: Pick<NagiWelcomeInput, "name" | "langName">,
): string {
  let parsed: { text?: unknown };
  try {
    parsed = JSON.parse(stripJsonFences(responseText));
  } catch (error) {
    throw new Error("generateNagiWelcome returned invalid JSON", { cause: error });
  }
  const text =
    typeof parsed.text === "string" ? parsed.text.replace(/\s+/g, " ").trim() : "";
  if (!text) throw new Error("generateNagiWelcome returned an empty text");

  const japanese = isJapanese(input.langName);
  const max = japanese ? NAGI_WELCOME_MAX_LENGTH_JA : NAGI_WELCOME_MAX_LENGTH_OTHER;
  if ([...text].length > max) {
    throw new Error(`generateNagiWelcome text is too long (${[...text].length})`);
  }
  // 名前を入れるのがこのひと言の目的。愛称に崩したものは、呼称ドリフトと同じ事故になる。
  if (input.name && !text.includes(input.name)) {
    throw new Error("generateNagiWelcome did not use the name as given");
  }
  if (/[#＃]|@\w/.test(text)) {
    throw new Error("generateNagiWelcome wrote a hashtag or mention");
  }
  if (japanese) {
    // 名前そのもののかな・敬語っぽい字面は数えない。
    const withoutName = input.name ? text.replaceAll(input.name, "") : text;
    if (!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(withoutName)) {
      throw new Error("generateNagiWelcome text is not Japanese");
    }
    if (/(です|ます|ください|ございます)/.test(withoutName)) {
      throw new Error("generateNagiWelcome used keigo");
    }
  }
  assertSourcedUrls(text, NAGI_WELCOME_URL_ALLOWANCE, "generateNagiWelcome");
  return text;
}

const ATTEMPTS = 2;

export async function generateNagiWelcome(input: NagiWelcomeInput): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const response = await generateContentForFeature("NAGI_WELCOME", {
        contents: [buildNagiWelcomePrompt(input)],
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: "application/json",
          responseSchema: SCHEMA,
          maxOutputTokens: 256,
        },
      });
      return parseNagiWelcomeResponse(response.text ?? "", input);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
