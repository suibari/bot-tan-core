import { Type } from "@google/genai";
import { generateContentWithRetry } from "./util.js";
import {
  SYSTEM_INSTRUCTION,
  TONE_RULES_JA,
} from "@bsky-affirmative-bot/shared-configs";
import {
  ADVENT_COMMENT_MAX,
  ADVENT_TITLE_MAX,
  adventCardTextProblem,
  type AdventCardText,
} from "./generateAdventPick.js";

/** プレゼントカードの材料にする、受け取る人の12月の公開投稿1件。 */
export interface AdventPresentPostView {
  /** "YYYY-MM-DD"（JST）。 */
  date: string;
  text: string;
}

export interface AdventPresentInput {
  displayName: string;
  posts: AdventPresentPostView[];
}

/**
 * v1: 公開投稿のある人だけ個別に書く（nagi_client SEASON-23）。
 */
export const NAGI_ADVENT_PRESENT_PROMPT_VERSION = "nagi-advent-present-v1";

/** 文面が検査に通らなかったときに書き直させる回数。 */
const TEXT_ATTEMPTS = 3;

const flat = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

/**
 * アドカレのプレゼントカードの見出しと一言を、受け取る人の公開投稿から書く。
 *
 * 書けなかったとき（モデルが「載せられる話題が無い」と返した・書き直しても検査に通らない）は
 * undefined。呼び出し側は定型文にする。通信などの例外はそのまま投げる（呼び出し側がやり直す）。
 */
export async function generateAdventPresent(
  input: AdventPresentInput,
): Promise<AdventCardText | undefined> {
  if (!input.posts.length) return undefined;
  for (let attempt = 0; attempt < TEXT_ATTEMPTS; attempt += 1) {
    const written = await writeAdventPresentText(input);
    if (written === "unsuitable") {
      console.log("[INFO][NAGI_ADVENT_PRESENT] unsuitable");
      return undefined;
    }
    const problem = written ? adventPresentTextProblem(written, input.displayName) : "parse";
    if (!problem) return written;
    // 文面は本人の投稿に由来するのでログに出さず、理由だけ残す。
    console.log(`[INFO][NAGI_ADVENT_PRESENT] rejected: ${problem}`);
  }
  return undefined;
}

async function writeAdventPresentText(
  input: AdventPresentInput,
): Promise<AdventCardText | "unsuitable" | undefined> {
  const response = await generateContentWithRetry(
    {
      feature: "NAGI_ADVENT_PRESENT",
      // 指示が先、ユーザーの投稿は最後（AGENTS.md「プロンプトの並び順」）。
      contents: [buildAdventPresentInstruction(), buildAdventPresentPosts(input)],
      maxTextLength: null,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            // 先に短く理由を書かせる（いきなり書くと投稿を読まずに一般論になりやすい）。
            reason: {
              type: Type.STRING,
              description: "どの投稿の何を見出しにするか、または載せられない理由（日本語・40文字以内）。",
            },
            suitable: {
              type: Type.BOOLEAN,
              description: "カードに載せられる嬉しい「モノ」か出来事が1つでもあれば true。",
            },
            titleJa: {
              type: Type.STRING,
              description: `見出し。投稿に出てくるうれしい「モノ」の名前（なければ出来事）の日本語の名詞句だけ（${ADVENT_TITLE_MAX}文字以内）。`,
            },
            commentJa: {
              type: Type.STRING,
              description: `botたんの一言（日本語・1〜2文・${ADVENT_COMMENT_MAX}文字以内）。`,
            },
            titleEn: { type: Type.STRING, description: "titleJa の英訳（名詞句）。" },
            commentEn: { type: Type.STRING, description: "commentJa の英訳。" },
          },
          required: ["reason", "suitable", "titleJa", "commentJa", "titleEn", "commentEn"],
          propertyOrdering: ["reason", "suitable", "titleJa", "commentJa", "titleEn", "commentEn"],
        },
      },
    },
    3,
  );
  try {
    const json = JSON.parse(response.text || "{}") as Record<string, unknown>;
    if (json.suitable === false) return "unsuitable";
    return {
      titleJa: flat(json.titleJa).replace(/^[「『"]|[」』"]$/g, ""),
      commentJa: flat(json.commentJa),
      titleEn: flat(json.titleEn).replace(/^["“]|["”]$/g, ""),
      commentEn: flat(json.commentEn),
    };
  } catch (e) {
    console.error("[ERROR] Failed to parse advent present JSON:", e);
    return undefined;
  }
}

/** 件数・回数を数える表現（「3回」「10件」「two posts」など）。 */
const COUNT_PATTERN =
  /[0-9０-９一二三四五六七八九十百]+\s*(?:回|件|個|本|つ|度|日間|ポスト|投稿)|\b\d+\s*(?:times|posts?)\b|(?:one|two|three|four|five|six|seven|eight|nine|ten|many|several)\s+(?:posts|times)\b/i;
/**
 * 材料にしていないもの・選ばれなかったことに触れる語。「カード」は投稿の話題（トレカなど）に
 * なりうるので、ここでは落とさずプロンプトで禁じるだけにする。
 */
const FORBIDDEN_PATTERN =
  /こっそり|リアクション|選ばれ|選ばな|選出|落選|reaction|not (?:picked|chosen|selected)/i;
const URL_PATTERN = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|jp|social|app|io)\b/i;

/**
 * プレゼントカードに載せられない文面なら理由を返す。通れば undefined。
 * 日ごとのカードの検査に加え、件数・材料にしていないもの・選ばれなかったこと・URL を落とす。
 */
export function adventPresentTextProblem(
  text: AdventCardText,
  displayName: string,
): string | undefined {
  const card = adventCardTextProblem(text, displayName);
  // 「推しのライブ当選、おめでとう！」のように見出しから書き出すのは、贈る相手への一言として
  // 自然なので許す（日ごとのカードはみんなへの紹介なので落としている）。同じ文の繰り返しは落とす。
  if (card && !(card === "comment repeats title" && text.commentJa !== text.titleJa)) return card;
  const all = `${text.titleJa} ${text.commentJa} ${text.titleEn} ${text.commentEn}`;
  if (COUNT_PATTERN.test(all)) return "count mentioned";
  if (FORBIDDEN_PATTERN.test(all)) return "forbidden topic";
  if (URL_PATTERN.test(all)) return "url";
  return undefined;
}

export const buildAdventPresentInstruction = (): string =>
  `あなた（botたん）は、12月25日に Nagi のみんなへクリスマスプレゼントのカードを1枚ずつ書いています。
これは、最後に渡す人の今年の12月の投稿をもとに、その人だけに書くカードです。
その人の投稿に出てくるうれしい「モノ」（なければ出来事）をひとつ選んで、
「あなたの12月の、これが素敵だったよ」と、botたんからのプレゼントとして贈ります。
カードはその人が開き、その人がシェアすればほかの人にも見えます。

# 選ぶもの
* 投稿に**具体的に**出てくる、うれしいモノ・好きなもの・楽しかったできごと・がんばったこと。
  （例: 焼けたメロンパン、届いた本、組み立てたプラモデル、合格した資格、行けたライブ）
* モノが出てくる投稿を優先する。無いときだけ出来事を選ぶ。

# 選ばないもの（これしか無ければ suitable を false にする）
* 「おはよう」「おやすみ」などの挨拶だけ、内容がほとんどないもの。
* 誰かの悪口・愚痴、つらさや不安が主なもの、皮肉や冗談の形の喜び。
* センシティブなもの（性的な話題、病気や障がい・体の不調、お金の具体額、家族や他人の私生活、
  住所・勤務先・本名など個人が分かる情報）、公開の場に出ると本人が困りそうなもの。
* まだ起きていない予定や願望だけのもの。
* botたん（あなた）へのお礼やあなたの話題が中心のもの。

# titleJa（見出し）
* 選んだモノの名前を見出しにする。買った・もらった・作った、という行為は付けず、モノそのものにする。
  （「MGSDデスティニーの購入」ではなく「MGSDデスティニー」。「メロンパンが焼けた」ではなく「焼きたてのメロンパン」）
* モノが無いときだけ、出来事を短い名詞句にする（例: 「推しのライブ当選」「資格試験の合格」）。
* 略語や記号だけの見出しにしない。投稿に出てくる言葉を組み合わせて、何のモノか分かる名詞句にする。
* 文にしない。人名・個人が分かる情報は入れない。**投稿にないことを足さない。**

# commentJa（botたんの一言）
* そのモノや出来事を一緒に喜ぶ短い1文と、「ありがとう、メリークリスマス！」のような短い結びの、合わせて1〜2文。
  **全体で${ADVENT_COMMENT_MAX}文字以内**に収める。名前を呼ぶときは「〇〇さん」。
* **投稿の数や回数、何日投稿したか、投稿をしたこと自体には触れない。** 数字を書かない。
* 「カード」「選ぶ」「選ばれる」には触れない（ほかの人と比べる言葉にしない）。
* 行為の主体と時制を取り違えない（家族がしたことを本人の手柄にしない、未完了を完了として祝わない）。
* 投稿に書かれていないこと（そのモノや作品が何なのかの説明・知識）を足さない。URLを書かない。
* 投稿の文章をそのまま長く写さない。見出しを繰り返さない。
${TONE_RULES_JA}

# titleEn / commentEn
* それぞれ titleJa / commentJa の自然な英訳。日本語を混ぜない。`;

export const buildAdventPresentPosts = (input: AdventPresentInput): string => {
  const list = input.posts.map((post) => `（${post.date}）\n${post.text}`).join("\n-----\n");
  return `# ${input.displayName.trim() || "この人"}さんの12月の投稿
-----
${list}
`;
};
