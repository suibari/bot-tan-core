import { Type } from "@google/genai";
import {
  BUZZWORD_MAX_AWARDS,
  mentionsSelf,
  SYSTEM_INSTRUCTION,
  containsNegativeWord,
  TONE_RULES_JA,
  type BuzzwordCandidate,
  type BuzzwordRarity,
  type BuzzwordTimeOfDay,
  type WrappedBuzzword,
  type WrappedBuzzwordInput,
} from "@bsky-affirmative-bot/shared-configs";
import { rejectChronicleTone } from "./generateChronicleMonth.js";
import { generateContentWithRetry } from "./util.js";

/**
 * ふりかえりの全肯定流行語大賞（nagi_client openspec SEASON-23）。
 *
 * 候補はサーバが「ポジティブな投稿でよく使った言葉」から機械的に拾ってある（pickBuzzwordCandidates）。
 * ここでは LLM が抜粋の文脈を見て大賞とノミネートを選び、1語ずつ botたんの一言を書く。
 *
 * **選ぶのと書くのを別の呼び出しにしてある。** アドカレ（generateAdventPick）で、12B に選考と
 * 文面を1回でやらせると欄が崩れたため、同じ形にそろえた。
 */
/**
 * v2: 「好き／つながり／肯定」のような汎用語ばかり選ばれ、オーナー判定で「面白くない」となった（2026-12-14）。
 *     候補に珍しさ（ほかの利用者が使っているか）と言い回しを加え、くすっとする・その人だけの言葉を狙わせる。
 *     言葉の切れ端（「うどん食」）は、抜粋に実際に出てくる自然な形（「カレーうどん」）で表示できるようにした。
 * v7: 独自のハッシュタグ・英語圏の顔文字を候補に加え、選んだ言葉が辞書どおりの普通の言葉かを別の呼び出しで確かめて
 *     外すようにした。英語のありふれた単語を汎用の例に加えた（2026-12-15、オーナー判定）。
 * v6: その人にとって大事な作品名をノミネートに1つだけ入れ、フレーズ（4語まで）も選べるようにした（2026-12-14、オーナー判定）。
 *     作品名は、ほかの言葉の一言がどれも書けなかったときだけ大賞にする。自分の名前を含む表示（「bot-tanドットコム」）の言葉は選ばない。
 *     「多々」「にぎやか」のような辞書どおりの普通の言葉が、珍しさだけで選ばれたため、汎用の例に加え、
 *     辞書どおりの言葉かを別に答えさせて後回しにした。botたんの名前のすぐあとに来る言葉（「お部屋」）は候補にしない。
 * v5: その人しか使っていない言葉を強く優先し、汎用的な言い回しは口ぐせらしくても選ばないようにした（2026-12-14、オーナー判定）。
 * v4: 選考を、大きな作品名より口ぐせ・略し方・変な固有名詞をあえて選ぶ方向に寄せた（2026-12-14、オーナー判定）。
 * v3: 一言を褒め言葉から、選考委員長botたんの選評（言葉の説明・使われ方・選んだ理由）に変えた（2026-12-14、オーナー指定）。
 */
export const NAGI_WRAPPED_BUZZWORD_PROMPT_VERSION = "nagi-wrapped-buzzword-v7";

/**
 * 指示する長さ。Gemma は指示より2〜3割長く書き、検査の上限（日本語150文字・英語320文字。共有画像で切る長さ）を超えて
 * 落ちることが多かったため、指示は短めにし、検査の上限は共有画像に合わせて別に持つ（2026-12-15）。
 */
export const BUZZWORD_COMMENT_MAX_JA = 110;
const BUZZWORD_COMMENT_LIMIT_JA = 150;
const BUZZWORD_COMMENT_LIMIT_EN = 320;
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

const RARITY_LABEL_JA: Record<BuzzwordRarity, string> = {
  only: "Nagi でこの人しか使っていない",
  rare: "Nagi でほかにはほとんど誰も使っていない",
  common: "ほかの人もよく使う",
};

function describeCandidate(candidate: BuzzwordCandidate): string {
  const when = [
    candidate.rarity ? `珍しさ: ${RARITY_LABEL_JA[candidate.rarity]}` : "",
    candidate.months.length ? `よく使った月: ${candidate.months.map((m) => `${m}月`).join("・")}` : "",
    candidate.timeOfDay ? `よく使った時間帯: ${TIME_LABEL_JA[candidate.timeOfDay]}` : "",
  ]
    .filter(Boolean)
    .join(" / ");
  return `${when ? `（${when}）\n` : ""}${candidate.excerpts.map((e) => `- ${e}`).join("\n")}`;
}

export const buildBuzzwordPickInstruction = (input: WrappedBuzzwordInput): string =>
  `あなた（botたん）は、Nagi のふりかえりの「全肯定流行語大賞」の選考委員長として、受賞する言葉を選びます。
この人がこの1年、楽しい場面でよく使っていた**この人ならではの言葉**を表彰します。
本人が読んで「あったあった！」とくすっと笑えて、ほかの人が見ても「この人らしいな」と分かるものが理想です。
本人が読み、望めばシェアして他の人にも見られます。ここでは**選ぶだけ**です。一言はあとで別に書きます。

# 選びたいもの（上ほど優先）
**あえて面白い言葉を選ぶ。** 流行語大賞なので、まじめに「よく話題にしたもの」を選ぶのではなく、
「その言い方するの、あなただけ！」とツッコミたくなる言葉を選ぶ。
* いちばん優先：**その人だけの言い回し・フレーズ・略し方・口ぐせ・語尾・造語・あいさつの崩し方・顔文字・独自のハッシュタグ。**
  単語でなくてもよい。その人が何度も書いている、その人らしいフレーズ（決まった言い方、くすっとする一言）も選ぶ。
  たとえば、気合の入った語尾（「〜どん」）、独特の略し方（「おめあり」）、仲間の呼び方（「いつメン」）、
  自分へのツッコミ（「ポンコツ」）、あいさつを崩したもの（「おはしゅけ」）のような種類の言葉。
  その人が自分で作って続けているハッシュタグ（「#月曜日撲滅委員会」のような。Nagi の部活のタグ「#Nagi〇〇部」も含む）や、
  顔文字（「(^o^)」「=w=」）も、その人らしさが出るので積極的に選ぶ。
  英語の投稿でも同じ。ネットスラング・独特の呼び方・伸ばした書き方・ゲームやMODの名前などを選び、
  「similar」「original」「hopefully」のような普通の英単語は「汎用」にする。
* 次に：**変な固有名詞・ニッチな名前。** その人の持ち物や自作のものの名前、マニアックなキャラや技の名前、
  それ自体がちょっと笑える名前（「チンアナゴハット」のような）。
* **「珍しさ」が「Nagi でこの人しか使っていない」言葉をいちばん強く優先する。** 次が「ほとんど誰も使っていない」言葉。
  面白さと納得感が両立するのは、その人しか使わない言葉だから。
* **作品・ゲーム・番組・キャラの正式な名前**（有名なアニメやカードゲームのタイトルそのものなど）は大賞にはしない。
  ただし、その人が楽しそうに何度も話題にしている大事な作品なら、ノミネートに1つだけ入る。kind を「有名」にし、
  fun にはその人にとっての大事さ（どれだけ楽しそうに、何度も話しているか）をつける。
  その作品の中のニッチな言葉や、その人独特の呼び方・略し方があれば、そちらは「口ぐせ」「ニッチ」として選ぶ。
* 「デッキ」「AI」「ゲーム」のような一般的な用語は「汎用」。「多々」「にぎやか」「思案中」「してやる」のような、
  辞書に載っている普通の言葉や言い回しも、Nagi でたまたまこの人しか使っていなくても「汎用」。珍しさより先に、
  その言葉自体がこの人らしいかで判断する。
* 上の例の言葉そのものは候補に無いので選べない。種類の参考にだけする。
* 作品の正式なタイトルは「有名」、その人独自の略し方や呼び方（タイトルを縮めたものなど）は「口ぐせ」にする。
* **汎用的な言い回しは、口ぐせらしく見えても「汎用」にする。** 「〜すぎる」「ほんと〜」「〜みたいな感じ」「〜かもだけど」「〜すぎて草」
  のように、誰でも言える言葉を組み合わせただけのものは、この人の書き方がたまたま珍しくても選ばない。
  口ぐせとして選ぶのは、その人が作った言葉・独特の略し方・その人だけの語尾など、ほかの人からは出てこない言葉だけ。

# 選ばないもの
* **誰でも使う汎用的な言葉。** 「好き」「ありがとう」「楽しい」「うれしい」「最高」「すごい」「かわいい」「つながり」
  「肯定」「みんな」「今日」「アイデア」「機能」「ユーザー」「投稿」「記事」「アプリ」のような、その人でなくても言いそうな言葉は、
  抜粋を読んでよほどその人ならではの使い方でない限り選ばない。迷ったら選ばない。
* ネガティブな言葉、愚痴・不調・疲れ・落ち込みの場面で使われている言葉。
* センシティブな言葉（病気や体のこと、お金の具体的な話、性的な話題、住所・勤務先・本名など個人が分かる情報）。
* **人の名前・あだ名・アカウント名。** 家族や友だちを指す言葉。本人や人の名前・あだ名が入ったハッシュタグも選ばない。
* **Nagi・botたん（わたし）など、このサービスやわたし自身の名前**と、それを含む言葉（「全肯定botたん」など）。
  ただし Nagi の部活のハッシュタグ（「#Nagiラーメン部」など）は、その人の活動なので選んでよい。
* 同じものを指す言葉は1つだけ選ぶ（「音楽」と「音楽プレーヤー」など）。皮肉や冗談としてしか使われていないもの。

# 表示する形（display）
* 候補の言葉が文の切れ端（例:「うどん食」「ガンダムを作」「かぐや」）なら、**抜粋に実際に書かれている**自然な言葉の形
  （例:「カレーうどん」「ガンダム」「かぐや姫」）を display に書く。抜粋に無い言葉を作らない。そのままでよければ候補の言葉をそのまま書く。

# 出力
* ratings に、**すべての候補について**1つずつ、番号・種類（kind）・面白さ（fun）・display・ordinary を入れる。
  * kind:
    「口ぐせ」= その人らしい言い回し・略し方・口ぐせ・語尾・造語・顔文字 /
    「ニッチ」= 変な固有名詞・ニッチな名前（持ち物や自作のものの名前、マニアックなキャラや技の名前など） /
    「有名」= 作品・番組・ゲーム・キャラの正式な名前（マイナーな作品でも）。fun はその人にとっての大事さ /
    「汎用」= 誰でも使う言葉・一般的な趣味や仕事の用語 /
    「除外」= 選ばないものに当てはまる言葉（ネガティブ・センシティブ・人の名前・切れ端で意味が通らないなど）。
  * fun: 1〜5。本人が読んで「あったあった！」とくすっとできて、その人らしさが出ているほど高い。汎用・除外は1。
    口ぐせ・言い回しは、ありふれた言い方でなければ遠慮せず4〜5をつける（流行語大賞の主役は言い回し）。
  * ordinary: その言葉（display の形）が、辞書に載っている普通の日本語・英語の単語や言い回しなら true
    （「多々」「にぎやか」「思案中」「あいにく」「ボク」「してやる」など）。作品名・固有名詞・造語・独特の略し方・
    崩したあいさつ・語尾・顔文字・普通の言葉を組み合わせたその人だけのフレーズなら false。
* 大賞は、口ぐせ・ニッチのうち fun がいちばん高いものになります。ふさわしい言葉が少なければ、fun を低くつけてよい。`;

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

/**
 * 表示する形。モデルの display が抜粋に実際に出てきて、候補の言葉と重なるときだけ使う
 * （抜粋に無い言葉を作らせないため）。そうでなければ候補の言葉のまま。
 */
function atWordBoundaries(text: string, part: string): boolean {
  const boundaries = new Set([0, text.length]);
  for (const segment of new Intl.Segmenter("ja", { granularity: "word" }).segment(text)) {
    boundaries.add(segment.index);
    boundaries.add(segment.index + segment.segment.length);
  }
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1))
    if (boundaries.has(at) && boundaries.has(at + part.length)) return true;
  return false;
}

/** 2文字以上の共通部分があるか（「カレーうどん」と「うどん食べた」）。 */
function sharesPart(a: string, b: string): boolean {
  const chars = [...a];
  for (let i = 0; i + 2 <= chars.length; i += 1) if (b.includes(chars.slice(i, i + 2).join(""))) return true;
  return false;
}

export function buzzwordDisplay(candidate: BuzzwordCandidate, display: unknown): string {
  const text = flat(display).replace(/^[「『"“]|[」』"”]$/g, "");
  const lower = text.toLowerCase();
  const length = [...text].length;
  if (length < 2 || length > 20 || mentionsSelf(text)) return asWritten(candidate, candidate.term);
  if (!sharesPart(lower, candidate.term)) return asWritten(candidate, candidate.term);
  // 候補の言葉を単語の途中で切った形（「みなさんよろしくお願い」→「…お願」）は使わない。抜粋の側は
  // 前後の文字で単語の切れ目が変わることがあるので、候補の言葉の中でも切れ目になっているかを見る。
  if (candidate.term.includes(lower) && !atWordBoundaries(candidate.term, lower)) return asWritten(candidate, candidate.term);
  // 抜粋の中で、単語の切れ目から切れ目までとして出てくること（「お願いします」の「お願」は不可）。
  const appears = candidate.excerpts.some((e) => atWordBoundaries(e.toLowerCase(), lower));
  if (!appears) return asWritten(candidate, candidate.term);
  return asWritten(candidate, text);
}

/** 大文字・小文字は抜粋に書かれている形にそろえる（候補の言葉は小文字にしてあるため。「mgsd」→「MGSD」）。 */
function asWritten(candidate: BuzzwordCandidate, text: string): string {
  const lower = text.toLowerCase();
  for (const excerpt of candidate.excerpts) {
    const at = excerpt.toLowerCase().indexOf(lower);
    if (at >= 0 && excerpt.length === excerpt.toLowerCase().length) return excerpt.slice(at, at + text.length);
  }
  return text;
}

type Pick = { pick: number; display: string; favorite?: true };

/** 一言が書けなかった言葉の代わりに、次点まで順に試す上限。 */
const BUZZWORD_MAX_TRIES = BUZZWORD_MAX_AWARDS + 5;
/**
 * 種類ごとの並びの加点。オーナー判定（2026-12-14）で、大きな作品名そのものより口ぐせ・略し方・変な固有名詞を
 * あえて選ぶ方針にしたため、口ぐせを最優先にする。有名な名前は別枠（FAVORITE_MIN_FUN）。
 */
const KIND_BONUS: Record<string, number> = { 口ぐせ: 2, ニッチ: 0 };
/**
 * 有名な名前（作品名など）は大賞にはせず、その人にとって大事なもの（面白さ4以上）を1つだけノミネートに入れる
 * （オーナー判定、2026-12-14。「遊戯王」が消えたのが惜しいとの指摘）。
 */
const FAVORITE_MIN_FUN = 4;
/** 珍しさの加点。その人しか使っていない言葉を強く優先する（オーナー判定、2026-12-14）。 */
const RARITY_BONUS: Record<string, number> = { only: 3, rare: 1, common: -3 };
/** これ未満の面白さの言葉は表彰しない。 */
const MIN_FUN = 3;

type Rating = { number?: unknown; kind?: unknown; fun?: unknown; display?: unknown; ordinary?: unknown };
/**
 * 辞書どおりの普通の言葉（「多々」「思案中」「あいにく」）の減点。種類の分類だけでは、Nagi でたまたまその人しか
 * 使っていない普通の言葉を口ぐせとして選んでしまうため、別の問いで答えさせて後回しにする（2026-12-14）。
 */
const ORDINARY_PENALTY = 3;

/**
 * 候補ごとの評価から、表彰する順に並べる（番号は1始まり）。一言が書けなかったときのため、次点まで返す。
 * 「いきなり3つ選ばせる」と上位の汎用語をそのまま選びやすかったため、全候補に種類と面白さをつけさせ、並べ替えはコードで行う。
 */
export function picksFromRatings(ratings: unknown, candidates: BuzzwordCandidate[]): Pick[] {
  if (!Array.isArray(ratings)) return [];
  const rated = new Map<number, { fun: number; display: string }>();
  let favorite: { n: number; fun: number; display: string } | undefined;
  for (const item of ratings as Rating[]) {
    const n = Number(item?.number);
    const fun = Number(item?.fun);
    if (!Number.isInteger(n) || n < 1 || n > candidates.length || rated.has(n)) continue;
    // 表示の形に自分の名前が入るなら、botたん自身の話の切れ端（「bot-tanドットコム」の「ドットコム」）。
    if (mentionsSelf(flat(item?.display))) continue;
    if (String(item?.kind) === "有名") {
      if (fun >= FAVORITE_MIN_FUN && (!favorite || fun > favorite.fun))
        favorite = { n, fun, display: buzzwordDisplay(candidates[n - 1], item?.display) };
      continue;
    }
    const bonus = KIND_BONUS[String(item?.kind)];
    if (bonus === undefined || !(fun >= MIN_FUN)) continue;
    const rarity = candidates[n - 1].rarity;
    rated.set(n, {
      fun: fun + bonus + (rarity ? RARITY_BONUS[rarity] : 0) - (item?.ordinary === true ? ORDINARY_PENALTY : 0),
      display: buzzwordDisplay(candidates[n - 1], item?.display),
    });
  }
  // 面白さが同じなら、候補の並び（その人らしさの順）が前のもの。
  const order = [...rated.keys()].sort((a, b) => rated.get(b)!.fun - rated.get(a)!.fun || a - b);
  // 片方がもう片方を含む言葉（「超かぐや姫」と「超かぐ」）は同じものなので1つにする。候補では短いほうを
  // 単独でも使っているときだけ両方残しているので、短いほう（その人の略し方）を、先に並んだほうの位置に置く。
  const merged: number[] = [];
  for (const pick of order) {
    const term = candidates[pick - 1].term;
    const at = merged.findIndex((m) => candidates[m - 1].term.includes(term) || term.includes(candidates[m - 1].term));
    if (at < 0) merged.push(pick);
    else if (term.length < candidates[merged[at] - 1].term.length) merged[at] = pick;
  }
  // 有名な名前は2番目のノミネート（3語目）の位置に入れる。ほかが1語なら2語目、ほかが無ければそれだけ。
  const favoriteTerm = favorite ? candidates[favorite.n - 1].term : "";
  if (favorite && !merged.some((m) => candidates[m - 1].term.includes(favoriteTerm) || favoriteTerm.includes(candidates[m - 1].term))) {
    rated.set(favorite.n, { fun: favorite.fun, display: favorite.display });
    merged.splice(Math.min(2, merged.length), 0, favorite.n);
  }
  const shown = new Set<string>();
  let hashtags = 0;
  return dropJoinedPicks(merged, candidates)
    .flatMap((pick) => {
      const display = rated.get(pick)!.display;
      // display をそろえた結果、同じ言葉になったものは1つにする。
      if (shown.has(display.toLowerCase())) return [];
      // ハッシュタグは続けて使う人が多く、並びの上位を占めやすいので、いちばん上の1つだけにする（2026-12-15）。
      if (display.startsWith("#") && (hashtags += 1) > 1) return [];
      shown.add(display.toLowerCase());
      return [{ pick, display, ...(pick === favorite?.n ? { favorite: true as const } : {}) }];
    })
    .slice(0, BUZZWORD_MAX_TRIES);
}

/** 候補を評価させ、大賞を先頭に最大3つを選ぶ。 */
async function pickBuzzwords(input: WrappedBuzzwordInput): Promise<Pick[]> {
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
            ratings: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  number: { type: Type.INTEGER, description: `候補の番号（1〜${input.candidates.length}）。` },
                  kind: { type: Type.STRING, enum: ["口ぐせ", "ニッチ", "有名", "汎用", "除外"] },
                  fun: { type: Type.INTEGER, description: "面白さ・その人らしさ（1〜5）。" },
                  display: { type: Type.STRING, description: "表示する言葉の形（抜粋に書かれている自然な形）。" },
                  ordinary: { type: Type.BOOLEAN, description: "辞書に載っている普通の言葉・言い回しなら true。" },
                },
                required: ["number", "kind", "fun", "display", "ordinary"],
                propertyOrdering: ["number", "kind", "fun", "display", "ordinary"],
              },
              description: "すべての候補の評価。",
            },
          },
          required: ["ratings"],
          propertyOrdering: ["ratings"],
        },
      },
    },
    3,
  );
  try {
    const ratings = (JSON.parse(response.text || "{}") as { ratings?: unknown }).ratings;
    return picksFromRatings(ratings, input.candidates);
  } catch (e) {
    console.error("[ERROR] Failed to parse wrapped buzzword pick JSON:", e);
    return [];
  }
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

/** 顔文字・ハッシュタグのように、記号を含む言葉は辞書の言葉になりえないので、普通の言葉かを確かめない。 */
const surelyQuirky = (display: string) => display.startsWith("#") || /[^\p{L}\p{N}\s'’ー-]/u.test(display);

/**
 * 選んだ言葉が、辞書どおりの普通の言葉かを確かめる問い。選考の評価の中で一緒に答えさせると
 * 「多々」「にぎやか」を普通の言葉と答えないことが多かったため、選んだ言葉だけで別に問う（2026-12-15、オーナー判定）。
 */
export const buildBuzzwordOrdinaryInstruction = (items: Array<{ display: string; excerpt?: string }>, japanese: boolean): string =>
  `次の言葉それぞれについて、${japanese ? "国語辞典" : "英語の辞書"}にそのまま載っている、誰でも使う普通の言葉・言い回しかを判定してください。
* 普通の言葉（ordinary: true）：辞書どおりの単語や、普通の単語を文法どおりにつないだだけの言い回し。
  例：「多々」「にぎやか」「思案中」「あいにく」「ボク」「similar」「hopefully」「the original」。
* その人ならではの言葉（ordinary: false）：作品・ゲーム・キャラ・商品などの固有名詞、略語や独自の略し方、造語、
  崩した言い方・あいさつ、変わった語尾、長く伸ばした言葉、ネットスラング、その人が作ったフレーズ。
  例：「頑張るどん」「いつメン」「おめあり」「ポンコツ」「おはしゅけ」「チンアナゴハット」「超かぐ」「ローカルLLM」「oomfie」。
* 迷ったら、その言葉だけを見知らぬ人に見せて「ふつうの言葉だね」と言われるなら true。
* 普通の単語でできていても、使われ方からゲーム・作品・ソフトなどの名前だと分かるもの（「Clear Sky」「nix」）は false。
  使われ方の例を添えるので、それで判断する。

${items.map((item, i) => `${i + 1}. ${item.display}${item.excerpt ? `（使われ方：${item.excerpt}）` : ""}`).join("\n")}`;

/** 普通の言葉と判定された言葉を外す。作品名（favorite）と顔文字・ハッシュタグは外さない。 */
export function dropOrdinaryPicks(picks: Pick[], verdicts: unknown): Pick[] {
  const ordinary = new Set<number>();
  if (Array.isArray(verdicts))
    for (const v of verdicts as Array<{ number?: unknown; ordinary?: unknown }>)
      if (v?.ordinary === true && Number.isInteger(Number(v.number))) ordinary.add(Number(v.number));
  return picks.filter((p, i) => p.favorite || surelyQuirky(p.display) || !ordinary.has(i + 1));
}

async function screenOrdinaryPicks(picks: Pick[], input: WrappedBuzzwordInput): Promise<Pick[]> {
  const japanese = input.japanese;
  if (!picks.length) return picks;
  try {
    const response = await generateContentWithRetry(
      {
        feature: "NAGI_WRAPPED_BUZZWORD",
        contents: [
          buildBuzzwordOrdinaryInstruction(
            picks.map((p) => ({ display: p.display, excerpt: input.candidates[p.pick - 1]?.excerpts[0]?.slice(0, 80) })),
            japanese,
          ),
        ],
        maxTextLength: null,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdicts: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    number: { type: Type.INTEGER },
                    ordinary: { type: Type.BOOLEAN },
                  },
                  required: ["number", "ordinary"],
                  propertyOrdering: ["number", "ordinary"],
                },
              },
            },
            required: ["verdicts"],
          },
        },
      },
      3,
    );
    return dropOrdinaryPicks(picks, (JSON.parse(response.text || "{}") as { verdicts?: unknown }).verdicts);
  } catch (e) {
    // 確かめられなければ、選考の評価だけで進める（欄を出さないより、後回しの並びのまま出すほうがよい）。
    console.error("[ERROR] Failed to screen ordinary buzzwords:", e);
    return picks;
  }
}

/**
 * 大賞を先頭にした流行語大賞を返す。候補が無い・選ばれない・一言が書けなければ空配列（欄を出さない）。
 * 一言が書き直しても検査に通らない言葉は外し、残りを繰り上げる。
 */
export async function generateWrappedBuzzwords(input: WrappedBuzzwordInput): Promise<WrappedBuzzword[]> {
  if (!input.candidates.length) return [];
  const picks = await screenOrdinaryPicks(await pickBuzzwords(input), input);
  const awards: WrappedBuzzword[] = [];
  const write = async ({ pick, display }: Pick) => {
    if (awards.length >= BUZZWORD_MAX_AWARDS) return;
    if (awards.some((a) => a.term.includes(display) || display.includes(a.term))) return;
    const candidate = input.candidates[pick - 1];
    for (let attempt = 0; attempt < COMMENT_ATTEMPTS; attempt += 1) {
      const comment = await writeBuzzwordComment(candidate, display, input.japanese, awards.length === 0);
      if (comment && !buzzwordCommentProblem(comment, input.japanese, display)) {
        awards.push({ term: display, comment });
        return;
      }
    }
  };
  // 有名な作品名は大賞にしない。前の言葉の一言が書けず先頭に来そうなら、大賞が決まった直後に回す。
  let deferred: Pick | undefined;
  for (const pick of picks) {
    if (pick.favorite && awards.length === 0) {
      deferred = pick;
      continue;
    }
    await write(pick);
    if (deferred && awards.length > 0) {
      await write(deferred);
      deferred = undefined;
    }
  }
  // ほかの言葉がどれも書けなかったときだけ、作品名を大賞にする。
  if (deferred) await write(deferred);
  return awards;
}
