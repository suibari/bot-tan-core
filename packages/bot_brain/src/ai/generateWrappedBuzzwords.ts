import { Type } from "@google/genai";
import {
  BUZZWORD_MAX_AWARDS,
  SYSTEM_INSTRUCTION,
  chunkBuzzwordPosts,
  collectBuzzwordCandidates,
  containsNegativeWord,
  SELF_NAMES,
  TONE_RULES_JA,
  verifiedBuzzwordFinds,
  type BuzzwordCandidate,
  type BuzzwordPost,
  type WrappedBuzzword,
  type WrappedBuzzwordInput,
} from "@bsky-affirmative-bot/shared-configs";
import { rejectChronicleTone } from "./generateChronicleMonth.js";
import { generateContentWithRetry } from "./util.js";

/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-25）。二段階方式。
 *
 * 1. 拾う：材料の投稿を月ごとの小さなまとまりで LLM に読ませ、その人らしい言い回し・口ぐせ・略し方・フレーズ・
 *    顔文字を拾わせる。投稿に書かれているとおりに出てくる言葉だけを残す。
 * 2. 選ぶ：拾った言葉に面白さの点数をつけさせて並べ、上位をもう一度比べて順を決めさせる（決選）。
 *    上から順に選評を書き、書けた3語を表彰する。
 *
 * **拾う・選ぶ・書くを別の呼び出しにしてある。** アドカレ（generateAdventPick）で、12B に選考と
 * 文面を1回でやらせると欄が崩れたため、同じ形にそろえた。
 */
/**
 * v8: 投稿から機械的に候補を作る方式（v1〜v7）をやめ、LLM が投稿を読んで言い回しを拾う二段階方式にした
 *     （2026-12-15、オーナー判定。機械的な候補リストでは「頑張るどん」のような言い回しが拾えなかった）。
 *     選考は面白さを強く優先し、1回きりの一言や作品のセリフの引用も選んでよいことにした。
 * v7〜v2 は機械的な候補リストの選び方の調整（汎用語・普通の言葉を外す、言い回しを優先する、作品名の枠など）。
 */
export const NAGI_WRAPPED_BUZZWORD_PROMPT_VERSION = "nagi-wrapped-buzzword-v8";

/**
 * 指示する長さ。Gemma は指示より2〜3割長く書き、検査の上限（日本語150文字・英語320文字。共有画像で切る長さ）を超えて
 * 落ちることが多かったため、指示は短めにし、検査の上限は共有画像に合わせて別に持つ（2026-12-15）。
 */
export const BUZZWORD_COMMENT_MAX_JA = 110;
const BUZZWORD_COMMENT_LIMIT_JA = 150;
const BUZZWORD_COMMENT_LIMIT_EN = 320;
export const BUZZWORD_COMMENT_MAX_EN = 200;
/** 選評が検査に通らなかったときに書き直させる回数。 */
const COMMENT_ATTEMPTS = 3;
/** 1つのまとまりから拾わせる上限。 */
const FINDS_PER_CHUNK = 8;
/** 一度に面白さをつけさせる言葉の数。多すぎると後ろのほうを評価しなくなる。 */
const RATE_BATCH = 40;
/** これ未満の面白さの言葉は表彰しない。 */
export const BUZZWORD_MIN_FUN = 3;
/**
 * 決選に回す数。面白さの点数は5に集まりやすく（オーナー本人の試しで77語中17語が5）、同じ点の中の順が
 * 決まらないため、上位だけをもう一度比べて選ばせる（2026-12-15）。
 */
const FINAL_SHORTLIST = 20;
/** 選評が書けなかった言葉の代わりに、次点まで順に試す上限。 */
const BUZZWORD_MAX_TRIES = BUZZWORD_MAX_AWARDS + 5;

const flat = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

const KINDS = ["口ぐせ・語尾", "言い回し・フレーズ", "略し方・造語", "あいさつ", "顔文字", "ハッシュタグ", "変な名前・呼び方"];

/** 拾う段階の指示。例の言葉は投稿に無いので、拾っても突き合わせで外れる。 */
export const buildBuzzwordExtractInstruction = (japanese: boolean): string =>
  `あなた（botたん）は、Nagi のふりかえりの「全肯定流行語大賞」の下調べをしています。
最後に、ある人の投稿（うれしい気持ちの投稿が中心）をいくつか渡します。読んで、**この人らしい、くすっとする言葉**を拾ってください。

# 拾うもの
* 面白い言い回し・その人が作ったフレーズ（「カセットフーフー」「国民総ドーパミンドバドバ時代」「カップ焼きそば現象」のような）。
* 口ぐせ・語尾（「〜どん」「〜ぞい」のような）、独特の略し方・造語（「おめあり」「いつメン」）、崩したあいさつ（「おはしゅけ」）、
  自分へのツッコミ（「ポンコツ」）、顔文字（「(^o^)」「=w=」）、その人が作ったハッシュタグ、それ自体が笑える変な名前（「チンアナゴハット」）、
  もの・作品の独自の呼び方、お気に入りのセリフ。
* 1回しか出てこなくても、面白ければ拾ってよい。上の例の言葉そのものは投稿に無いので拾わない。
${japanese ? "" : "* 英語の投稿なら、英語のまま拾う。スラング・独特の綴りや伸ばし方・造語・その人の決まり文句・顔文字など。\n"}
# 書き方
* **投稿に書かれているとおりの形**で抜き出す（文字を変えない・要約しない・つなぎ合わせない）。1〜15文字くらい。
* expression には拾った言葉そのものだけを書く。種類の名前や説明を書かない。

# 拾わないもの
* 辞書どおりの普通の言葉や、誰でも言う言い回し（「楽しい」「ありがとう」「好きすぎる」「ドはまり」「多々」「にぎやか」「草」「w」${japanese ? "" : "「so good」「awesome」"}）。
* 一般的な用語（「アプリ」「ゲーム」「AI」）。
* 人の名前・あだ名・アカウント名。Nagi・botたん（わたし）など、このサービスやわたし自身の名前を含む言葉。
* ネガティブな言葉。センシティブな言葉（性的な言葉、体や見た目についての言葉、病気、お金の具体的な話、個人が分かる情報）。数字だけのもの。URL。
* ふさわしいものが無ければ空でよい。最大${FINDS_PER_CHUNK}つ。`;

export const buildBuzzwordExtractMaterial = (chunk: { month: number; posts: BuzzwordPost[] }): string =>
  `# ${chunk.month}月の投稿（${chunk.posts.length}件）\n${chunk.posts.map((p, i) => `${i + 1}. ${p.text}`).join("\n")}`;

async function extractChunk(chunk: { month: number; posts: BuzzwordPost[] }, japanese: boolean) {
  // 投稿に無い言葉が半分を超えたら、読み違えとみなして1回だけ読み直させる。
  let kept: Array<{ expression: string; kind: string }> = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let items: unknown[] = [];
    try {
      const response = await generateContentWithRetry(
        {
          feature: "NAGI_WRAPPED_BUZZWORD",
          contents: [buildBuzzwordExtractInstruction(japanese), buildBuzzwordExtractMaterial(chunk)],
          maxTextLength: null,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                // 上限を付けないと、同じ言葉を出し続けて生成の上限まで止まらないことがあるため。
                expressions: {
                  type: Type.ARRAY,
                  maxItems: String(FINDS_PER_CHUNK),
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      expression: { type: Type.STRING, maxLength: "40", description: "投稿に書かれているとおりの言葉" },
                      kind: { type: Type.STRING, enum: KINDS },
                    },
                    required: ["expression", "kind"],
                    propertyOrdering: ["expression", "kind"],
                  },
                },
              },
              required: ["expressions"],
            },
          },
        },
        3,
      );
      const parsed = (JSON.parse(response.text || "{}") as { expressions?: unknown }).expressions;
      items = Array.isArray(parsed) ? parsed.slice(0, FINDS_PER_CHUNK) : [];
    } catch (e) {
      // 1つのまとまりが読めなくても、ほかの月から拾えれば欄は出せる。
      console.error("[ERROR] Failed to extract wrapped buzzwords:", e);
      continue;
    }
    kept = verifiedBuzzwordFinds(items, chunk.posts);
    if (kept.length * 2 >= items.length) break;
  }
  return kept;
}

/** 選考の指示。面白さを強く優先する（2026-12-15、オーナー判定）。 */
export const buildBuzzwordRateInstruction = (japanese: boolean): string =>
  `あなた（botたん）は、Nagi の「全肯定流行語大賞」の選考委員長です。
下調べで、ある人の1年の投稿から拾った言葉の候補に、**面白さ**の点数をつけてください。点数の高い順に大賞とノミネートになります。
流行語大賞は、本人が読んで「あったあった！」と笑えて、ほかの人が見ても「この人らしいな」と分かる言葉を表彰するものです。
**面白さをいちばん大事にする。** まじめさ・よく使ったかどうか・普通の言葉としての良さでは選ばない。

# 面白さ（fun: 1〜5）
* 5：声に出して笑える、その人ならではの言い回し・造語・言葉遊び・大げさなたとえ・変な名前。
  例：「カセットフーフー」「国民総ドーパミンドバドバ時代」「カップ焼きそば現象」「頑張るどん」「チンアナゴハット」。
* 4：その人らしい口ぐせ・語尾・独特の略し方・崩したあいさつ・自分へのツッコミ・顔文字・自作のハッシュタグ・お気に入りのセリフ。
  例：「おはしゅけ」「おめあり」「いつメン」「ポンコツ」「(^o^)」。
* 3：少しくすっとする、その人っぽい言い方。
* 2：作品・ゲーム・キャラ・商品の名前そのもの、趣味や仕事の用語。
* 1：辞書どおりの普通の言葉や、誰でも言う言い回し。例：「ドはまり」「まじで」「おはよー」「多々」「にぎやか」「好きすぎる」${japanese ? "" : "「so good」「hopefully」"}。
  人の名前・あだ名、Nagi・botたん（わたし）の名前を含む言葉、ネガティブ・センシティブな言葉（病気、お金の具体的な話、性的な話題、個人が分かる情報）も1。
* 例の言葉そのものは候補に無い。点数の目安にだけ使う。
* 1回しか出てこない言葉でも、面白ければ高い点をつける。

# ordinary
* その言葉が、辞書にそのまま載っている普通の${japanese ? "日本語" : "英語"}の単語・言い回しなら true（「多々」「にぎやか」「ドはまり」「あいにく」${japanese ? "" : "「similar」「hopefully」"}）。
* 造語・独特の略し方・崩した言い方・語尾・顔文字・固有名詞・普通の言葉を組み合わせたその人だけのフレーズなら false。

# 出力
* ratings に、**すべての候補について**1つずつ、番号・fun・ordinary を入れる。`;

export const buildBuzzwordRateMaterial = (candidates: BuzzwordCandidate[], offset = 0): string =>
  `# 候補（番号. 言葉（種類） ｜ 使われ方の例）
${candidates
  .map(
    (c, i) =>
      `${offset + i + 1}. ${c.term}${c.kinds.length ? `（${c.kinds.join("・")}）` : ""} ｜ ${c.excerpts
        .slice(0, 2)
        .map((e) => e.slice(0, 80))
        .join(" ／ ")}`,
  )
  .join("\n")}`;

/** 記号を含む言葉（顔文字・ハッシュタグ）は辞書の言葉になりえないので、ordinary の答えを見ない。 */
const surelyQuirky = (term: string) => term.startsWith("#") || /[^\p{L}\p{N}\s'’ー-]/u.test(term);

/**
 * 面白さの評価から、表彰する順に並べる（番号は1始まり）。選評が書けなかったときのため、次点まで返す。
 * 面白さの高い順、同じなら出てくる投稿の多い順。普通の言葉・面白さの足りない言葉は外す。
 * 片方がもう片方を含む言葉（「ぞい」と「がんばるぞい」）は、上に来たほうだけ残す。
 */
export function rankBuzzwordCandidates(candidates: BuzzwordCandidate[], ratings: unknown): BuzzwordCandidate[] {
  if (!Array.isArray(ratings)) return [];
  const funs = new Map<number, number>();
  for (const item of ratings as Array<{ number?: unknown; fun?: unknown; ordinary?: unknown }>) {
    const n = Number(item?.number);
    const fun = Number(item?.fun);
    if (!Number.isInteger(n) || n < 1 || n > candidates.length || funs.has(n) || !Number.isFinite(fun)) continue;
    if (fun < BUZZWORD_MIN_FUN) continue;
    if (item?.ordinary === true && !surelyQuirky(candidates[n - 1].term)) continue;
    funs.set(n, fun);
  }
  const ranked = [...funs]
    .sort((a, b) => b[1] - a[1] || candidates[b[0] - 1].posts - candidates[a[0] - 1].posts || a[0] - b[0])
    .map(([n]) => candidates[n - 1]);
  const kept: BuzzwordCandidate[] = [];
  for (const candidate of ranked) {
    const key = candidate.term.toLowerCase();
    if (kept.some((k) => k.term.toLowerCase().includes(key) || key.includes(k.term.toLowerCase()))) continue;
    kept.push(candidate);
  }
  return kept;
}

/** 決選の指示。点数の上位から、大賞とノミネートを順に選ばせる。 */
export const buildBuzzwordFinalInstruction = (japanese: boolean): string =>
  `あなた（botたん）は、Nagi の「全肯定流行語大賞」の選考委員長です。
ある人の1年の投稿から拾った言葉のうち、面白さの点数が高かった最終候補を渡します。この中から、大賞1つとノミネート2つを、よい順に選んでください。
* いちばん大事なのは**面白さ**。本人が読んで「あったあった！」と笑えて、ほかの人が見ても「この人らしいな」と分かる言葉を上にする。
* その人が自分で作った言い回し・造語・たとえ・略し方・語尾（「カセットフーフー」「国民総ドーパミンドバドバ時代」「カップ焼きそば現象」「頑張るどん」のような）を、
  作品のセリフをそのまま引用したものや、ただ叫んだだけの言葉より上にする。
* 言葉だけを見ても何の話か分からない、文の切れ端のような言葉は下にする。
* センシティブな言葉（性的な言葉、体や見た目についての言葉、病気、お金の具体的な話、個人が分かる情報）と人の名前は選ばない（order に入れない）。${japanese ? "" : "\n* 英語の言葉も同じ考え方で選ぶ。"}
* 例の言葉そのものは候補に無い。
* order に、よい順に候補の番号を最大5つ入れる（先頭が大賞）。`;

/**
 * 決選の答え（よい順の番号。1始まり）で並べ直す。決選に回したのに答えに無い言葉は、外したものとみなして捨てる
 * （センシティブな言葉を外させるため）。決選に回さなかった言葉は、次点として後ろに続ける。答えが壊れていれば並びのまま。
 */
export function orderByFinalPick(ranked: BuzzwordCandidate[], order: unknown): BuzzwordCandidate[] {
  const picked: BuzzwordCandidate[] = [];
  if (Array.isArray(order))
    for (const n of order.map(Number))
      if (Number.isInteger(n) && n >= 1 && n <= Math.min(ranked.length, FINAL_SHORTLIST) && !picked.includes(ranked[n - 1]))
        picked.push(ranked[n - 1]);
  if (!picked.length) return ranked;
  return [...picked, ...ranked.slice(FINAL_SHORTLIST)];
}

async function finalPick(ranked: BuzzwordCandidate[], japanese: boolean): Promise<BuzzwordCandidate[]> {
  if (ranked.length <= 1) return ranked;
  try {
    const response = await generateContentWithRetry(
      {
        feature: "NAGI_WRAPPED_BUZZWORD",
        contents: [buildBuzzwordFinalInstruction(japanese), buildBuzzwordRateMaterial(ranked.slice(0, FINAL_SHORTLIST))],
        maxTextLength: null,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: { order: { type: Type.ARRAY, maxItems: "5", items: { type: Type.INTEGER } } },
            required: ["order"],
          },
        },
      },
      3,
    );
    return orderByFinalPick(ranked, (JSON.parse(response.text || "{}") as { order?: unknown }).order);
  } catch (e) {
    // 決選ができなくても、点数の並びのまま進める。
    console.error("[ERROR] Failed to pick final wrapped buzzwords:", e);
    return ranked;
  }
}

async function rateCandidates(candidates: BuzzwordCandidate[], japanese: boolean): Promise<unknown[]> {
  const ratings: unknown[] = [];
  for (let offset = 0; offset < candidates.length; offset += RATE_BATCH) {
    try {
      const response = await generateContentWithRetry(
        {
          feature: "NAGI_WRAPPED_BUZZWORD",
          contents: [
            buildBuzzwordRateInstruction(japanese),
            buildBuzzwordRateMaterial(candidates.slice(offset, offset + RATE_BATCH), offset),
          ],
          maxTextLength: null,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                ratings: {
                  type: Type.ARRAY,
                  maxItems: String(RATE_BATCH),
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      number: { type: Type.INTEGER },
                      fun: { type: Type.INTEGER },
                      ordinary: { type: Type.BOOLEAN },
                    },
                    required: ["number", "fun", "ordinary"],
                    propertyOrdering: ["number", "fun", "ordinary"],
                  },
                },
              },
              required: ["ratings"],
            },
          },
        },
        3,
      );
      const parsed = (JSON.parse(response.text || "{}") as { ratings?: unknown }).ratings;
      if (Array.isArray(parsed)) ratings.push(...parsed);
    } catch (e) {
      console.error("[ERROR] Failed to rate wrapped buzzwords:", e);
    }
  }
  return ratings;
}

function describeCandidate(candidate: BuzzwordCandidate): string {
  const when = candidate.months.length ? `（出てきた月: ${candidate.months.map((m) => `${m}月`).join("・")}）\n` : "";
  return `${when}${candidate.excerpts.map((e) => `- ${e}`).join("\n")}`;
}

export const buildBuzzwordCommentInstruction = (input: { japanese: boolean; grand: boolean }): string => {
  const lang = input.japanese ? "日本語" : "英語";
  const length = input.japanese
    ? `2〜3文、${BUZZWORD_COMMENT_MAX_JA}文字以内`
    : `2–3 sentences, within ${BUZZWORD_COMMENT_MAX_EN} characters`;
  return `あなた（botたん）は、Nagi の「全肯定流行語大賞」の**選考委員長**です。
${input.grand ? "**大賞**" : "ノミネート"}に選んだ言葉に、委員長としての**選評**を${lang}で書きます。
選評は褒め言葉だけではなく、「その言葉が何を指すか」「この人がどんな場面で使っていたか」「なぜ選んだか（どこがよいか）」を、この順に書きます。
最後に渡す言葉と、本人がその言葉を使った投稿の抜粋だけを根拠にします。本人が読み、望めばシェアして他の人にも見られます。

# 選評の組み立て
1. **言葉の説明。** その言葉が何か（作品名・ゲーム・道具・食べ物・口ぐせ・語尾など）を、知らない人にも分かるように短く言う。
   口ぐせや言い回しなら、どんなニュアンスの言葉かを言う。顔文字なら、どんな表情・気持ちの顔文字かを言う。
   ハッシュタグなら、そのタグが何のためのタグか（どんな投稿に付けていたか）を言う。タグの中の言葉を別の言葉に置き換えない。
   略称なら、元の言葉が抜粋に書かれているときだけ、抜粋に書かれているとおりの形で元の言葉を言う（勝手に縮めたり言い換えたりしない）。
   抜粋から分からない意味は作らない。
2. **使われ方。** 抜粋から、その言葉が出てきた具体的な場面（何をしていたとき・何について・どんな言い方で）を1つか2つ挙げる。
3. **選んだ理由。** その言葉のどこがよいか、どこがこの人らしいかを、委員長として言い切る。
   「素敵」「情熱」「こだわり」「愛が詰まった」のような、どの言葉にも言える理由で済ませない。
   その言葉ならではの良さ（響きや言い方の面白さ、略し方のセンス、場面とのぴったり具合など）を具体的に言う。
   その言葉が Nagi でこの人だけの言葉なら、そのことを理由にしてよい。
   ${input.grand ? "大賞なので、最後に「大賞おめでとう」の気持ちを込めてよい。" : "ノミネートなので、さらっと明るく。"}

選評の例（口ぐせ「〜どん」の場合）：
「『〜どん』は、気合を入れたいときに付ける、トレードマークの語尾だよ。目標に向かってがんばるときや、自分を奮い立たせたいときにいつも添えられてたね。見てるだけで応援したくなる、あなたらしい語尾として選んだよ！」
（例の言葉や内容は使わない。組み立てだけをまねる）

# 書き方
* 長さは ${length}。改行しない。
* 「素敵だね」「かっこいいね」「最高だね」「〜が伝わってくるね」「クリエイティブ」だけで終わる、どの言葉にも言える褒め方にしない。
* **うれしい・楽しい場面だけを書く。** 抜粋につらいこと・疲れ・悩みが出てきても、選評では触れない。
* 抜粋の文章をそのまま長く写さない。抜粋に無いことを足さない。言葉の意味が抜粋から分からないときは、言い切らずに使われ方から説明する。
  行為の主体と時制を取り違えない。
* **数字・回数・順位を書かない。** 「〇回」「1位」「いちばん多かった」は書かない。人や去年と比べない。
* 相手は「あなた」と呼ぶ（「君」は使わない）。呼びかけを省いてもよい。
* ほかの人の名前、URL・メンションを書かない。ハッシュタグは、選んだ言葉そのものがハッシュタグのときだけ、その形で書いてよい。見出しや「選評：」などの作業メモを書かない。
* 委員長でも口調はいつもの botたん。敬語にしない。
${TONE_RULES_JA}`;
};

export const buildBuzzwordCommentMaterial = (candidate: BuzzwordCandidate, display = candidate.term): string =>
  `# 選ばれた言葉「${display}」と、その言葉を使った投稿の抜粋
-----
${describeCandidate(candidate)}
`;

const META_PATTERN = /一言|コメント|大賞[:：]|ノミネート[:：]|候補|番号|抜粋|comment|pick/i;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu;

/** 載せられない一言なら理由を返す。通れば undefined。 */
export function buzzwordCommentProblem(comment: string, japanese: boolean, term = ""): string | undefined {
  // 受賞した言葉そのもの（「#月曜日撲滅委員会」「名鉄100」）の記号や数字は、リンクや回数ではないので見逃す。
  const body = term ? comment.split(term).join("") : comment;
  // 英字と続けて書かれた数字（「MX4D」「4DX」のような名前の一部）は回数・順位ではないので見逃す。
  if (/[0-9０-９]/.test(body.replace(/[A-Za-z]+[0-9]+[A-Za-z0-9]*|[0-9]+[A-Za-z]+[A-Za-z0-9]*/g, ""))) return "number";
  if (/https?:|[#＃@]\S/.test(body)) return "link";
  if (/[`*_]/.test(body)) return "markdown";
  if (META_PATTERN.test(comment)) return "meta leaked";
  if (containsNegativeWord(comment) || /比べ|compared/i.test(comment)) return "negative";
  // 抜粋に botたんへの話しかけがあると、本人の言葉を「botたん自身が感じている」と取り違えることがあった（2026-12-15）。
  if (SELF_NAMES.test(body)) return "self";
  // 選評は「何が伝わるか」を説明する文なので「伝わる」自体は許し、決まり文句の言い回しだけ書き直させる。
  if (/伝わってく|クリエイティブ/.test(comment)) return "generic";
  // botたんは相手を「あなた」と呼ぶ（TONE_RULES_JA）。
  if (/君(は|の|が|も|に|を|らし|って)/.test(comment)) return "pronoun";
  if (rejectChronicleTone(comment) || /いちばん多|一番多|most often|the most/i.test(comment)) return "counted";
  if (japanese) {
    if (comment.length < 40 || comment.length > BUZZWORD_COMMENT_LIMIT_JA) return "length";
    if (!KANA.test(comment)) return "not japanese";
    if (/(です|ます|でした|ました|ください)[。！!]?$/.test(comment)) return "polite";
  } else {
    if (comment.length < 60 || comment.length > BUZZWORD_COMMENT_LIMIT_EN) return "length";
    if ((comment.match(JAPANESE) ?? []).length > 2) return "english has japanese";
  }
  return undefined;
}


async function writeBuzzwordComment(
  candidate: BuzzwordCandidate,
  display: string,
  japanese: boolean,
  grand: boolean,
): Promise<string | undefined> {
  const response = await generateContentWithRetry(
    {
      feature: "NAGI_WRAPPED_BUZZWORD",
      contents: [buildBuzzwordCommentInstruction({ japanese, grand }), buildBuzzwordCommentMaterial(candidate, display)],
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
                ? `委員長botたんの選評（日本語・2〜3文・${BUZZWORD_COMMENT_MAX_JA}文字以内）。`
                : `bot-tan's judging comment as committee chair, in English (2–3 sentences, within ${BUZZWORD_COMMENT_MAX_EN} characters).`,
            },
          },
          required: ["comment"],
        },
      },
    },
    3,
  );
  try {
    // 言葉をバッククォートや強調で囲む癖（「`=w=`」）は、書き直させずに記号だけ外す。
    return flat((JSON.parse(response.text || "{}") as { comment?: unknown }).comment).replace(/[`*]/g, "");
  } catch (e) {
    console.error("[ERROR] Failed to parse wrapped buzzword comment JSON:", e);
    return undefined;
  }
}

/**
 * 大賞を先頭にした流行語大賞を返す。材料が無い・ふさわしい言葉が無い・選評が書けなければ空配列（欄を出さない）。
 * 選評が書き直しても検査に通らない言葉は外し、次点を繰り上げる。
 */
export async function generateWrappedBuzzwords(input: WrappedBuzzwordInput): Promise<WrappedBuzzword[]> {
  if (!input.posts?.length) return [];
  const finds: Array<{ expression: string; kind: string }> = [];
  for (const chunk of chunkBuzzwordPosts(input.posts)) finds.push(...(await extractChunk(chunk, input.japanese)));
  const candidates = collectBuzzwordCandidates(finds, input.posts);
  if (!candidates.length) return [];
  const ranked = await finalPick(rankBuzzwordCandidates(candidates, await rateCandidates(candidates, input.japanese)), input.japanese);
  const awards: WrappedBuzzword[] = [];
  for (const candidate of ranked.slice(0, BUZZWORD_MAX_TRIES)) {
    if (awards.length >= BUZZWORD_MAX_AWARDS) break;
    // ハッシュタグは1つまで（SEASON-25）。
    if (candidate.term.startsWith("#") && awards.some((a) => a.term.startsWith("#"))) continue;
    for (let attempt = 0; attempt < COMMENT_ATTEMPTS; attempt += 1) {
      const comment = await writeBuzzwordComment(candidate, candidate.term, input.japanese, awards.length === 0);
      if (comment && !buzzwordCommentProblem(comment, input.japanese, candidate.term)) {
        awards.push({ term: candidate.term, comment, ...(candidate.postUri ? { postUri: candidate.postUri } : {}) });
        break;
      }
    }
  }
  return awards;
}
