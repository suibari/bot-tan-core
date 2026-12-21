import { Type } from "@google/genai";
import { generateContentWithRetry } from "./util.js";
import { assertTitleIsSafe } from "./validateTitle.js";
import { DiaryValidationError, excerptDiagnostics } from "./diaryValidation.js";
import { saveDiaryDiagnosticSample } from "./diaryDiagnosticSamples.js";
import { CHAOS_DIRECTIVES, chaosSeedHash } from "./chaosDirectives.js";
import { careNarrativeCorrection, isCareContext } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";
import {
  UserInfoGemini,
  SYSTEM_INSTRUCTION,
  TONE_RULES_JA,
  NAME_RULES_JA,
  NAME_RULES_EN,
  addressName,
  safeFetch,
  resolveAiRoute,
  OLLAMA_DEFAULT_OUTPUT_TOKENS,
  type AiRouteDetails,
  type UserDiaryMediaReference,
} from "@bsky-affirmative-bot/shared-configs";
import type { GeminiUsage } from "./util.js";

export interface DiaryResult {
  diary: string;
  title_ja: string;
  title_en: string;
}

export interface DiaryDraft extends DiaryResult {
  usedContextId: string;
  /** 本文に実在する、予定調和を壊した箇所の逐語抜粋。保存用の日記結果には含めない。つらい日は空。 */
  chaosExcerpt: string;
}

export type UserDiaryContextKind = "bot_activity" | "observance" | "news";

export type UserDiaryContextCandidate = {
  id: string;
  kind: UserDiaryContextKind;
  textJa: string;
  textEn: string;
};

export type UserDiaryDayContext = {
  date: string;
  preferredKind: UserDiaryContextKind;
  candidates: UserDiaryContextCandidate[];
};

export function formatUserDiaryDayContext(context: UserDiaryDayContext | undefined, japanese: boolean): string {
  if (!context) return "";
  const section = (kind: UserDiaryContextKind, tag: string) => {
    const lines = context.candidates
      .filter((candidate) => candidate.kind === kind)
      .map((candidate) => `[${candidate.id}] ${japanese ? candidate.textJa : candidate.textEn}`);
    return `<${tag}>\n${lines.join("\n") || (japanese ? "候補なし" : "No candidates")}\n</${tag}>`;
  };
  return `
<diary_context date="${context.date}" preferred_kind="${context.preferredKind}">
${section("bot_activity", "bot_memories")}
${section("observance", "observances")}
${section("news", "news")}
</diary_context>`;
}

export type UserDiaryResponseFormat = "excerpt" | "paragraphFlags";

/** 実データで比較したOllamaだけ新形式へ。Geminiは従来形式を維持する。 */
export function resolveUserDiaryResponseFormat(format?: UserDiaryResponseFormat): UserDiaryResponseFormat {
  return format ?? (resolveAiRoute("COMMON_USER_DIARY").provider === "ollama" ? "paragraphFlags" : "excerpt");
}

export type GenerateUserDiaryOptions = {
  dayContext?: UserDiaryDayContext;
  mediaReference?: UserDiaryMediaReference;
  aiRoute?: AiRouteDetails;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  responseFormat?: UserDiaryResponseFormat;
  /** つらい日か（diaryCareBasis）。省略すると投稿文だけで決める。 */
  careDay?: boolean;
  /** 直前の下書きがガードに当たったときの書き直し。 */
  careCorrection?: boolean;
  onResponseText?: (text: string) => void;
  onUsage?: (usage: GeminiUsage) => void;
  onRequest?: () => void;
  diagnosticContext?: { runId: string; attempt: number; surface: string };
};

/** 日記だけの決まり。称号は公開ラベルになるので、つらい話から作らせない。 */
const DIARY_CARE_RULES = {
  ja: [
    "日記は本人があとで読み返すものなので、つらい話の具体は書かず、その日のほかの出来事を書くこと。ほかに材料が無ければ、短く静かな日記でよい。",
    "称号をつらい話から作らないこと。",
  ],
  en: [
    "The person will reread this diary later, so leave out the specifics of the painful topic and write about the rest of the day. If there is nothing else, a short, quiet diary is fine.",
    "Never base the title on the painful topic.",
  ],
};

/** 気分の採点がこれ以下の投稿がある日は、言葉で拾えなくてもつらい日とみなす。 */
export const DIARY_CARE_VALENCE = -3;

/**
 * つらい日か。**モデルに申告させない。** 投稿文の語と、Nagi の気分の採点（NagiPostMoodWorker）だけで決める。
 * つらい日は演出札（カオス要素）を外し、その検証もしない。プロンプトだけ緩めると検証で落ちて日記が欠ける。
 */
export function diaryCareBasis(
  posts: readonly string[] | undefined,
  lowestValence?: number | null,
): "post" | "mood" | null {
  if (isCareContext(posts ?? [])) return "post";
  return typeof lowestValence === "number" && lowestValence <= DIARY_CARE_VALENCE ? "mood" : null;
}

const isCareDiaryDay = (userinfo: UserInfoGemini, options: GenerateUserDiaryOptions): boolean =>
  options.careDay ?? diaryCareBasis(userinfo.posts) !== null;

function selectDiaryChaosDirective(
  userinfo: UserInfoGemini,
  options: GenerateUserDiaryOptions,
  japanese: boolean,
): string {
  const seed = `${userinfo.follower.did}:${options.dayContext?.date ?? "undated"}`;
  const directive = CHAOS_DIRECTIVES[chaosSeedHash(seed) % CHAOS_DIRECTIVES.length];
  return `<chaos_directive id="${directive.id}" usage="required">\n${japanese ? directive.ja : directive.en}\n</chaos_directive>`;
}

export function buildUserDiaryPrompt(userinfo: UserInfoGemini, options: GenerateUserDiaryOptions = {}): string {
  const japanese = userinfo.langStr === "日本語";
  const structured = options.responseFormat === "paragraphFlags";
  const careDay = isCareDiaryDay(userinfo, options);
  const excerptOutputJa = structured ? `- paragraphs は段落オブジェクトの配列です。各要素の text に段落本文を一度だけ書き、その段落に演出札によるカオス表現を実際に入れた場合だけ containsChaos を true にしてください。それ以外は false です。最低1段落は true が必要で、その段落は12文字以上にしてください。印は日記本文に表示しません。` : `- chaosExcerpt には、そのカオス要素が最もはっきり表れている連続した12文字以上の箇所を、diaryから一字も変えずに抜き出してください。きれいな作品比喩や単なる大げさな称賛しか抜き出せない場合は、diaryのカオスが不足しています。chaosExcerpt自体は日記へ表示されません。`;
  const excerptOutputEn = structured ? `- Return paragraphs as an array of objects. Write each paragraph once in text, then set containsChaos to true only if that same paragraph actually performs the required disruption; otherwise set it to false. At least one paragraph must be marked true and contain at least 12 characters. The marks are not displayed in the diary.` : `- In chaosExcerpt, copy without any change a contiguous passage of at least 12 characters from diary where that disruption is most conspicuous. If the only passage available is a tidy media comparison or merely exaggerated praise, the diary does not contain enough chaos yet. chaosExcerpt itself is not displayed in the diary.`;
  const paragraphOutputJa = structured ? `- 本文は4段落を基本とし、最低2段落を paragraphs 配列の別々の要素へ入れてください。空行は表示時に付けるため段落を複製しないでください。` : `- 本文は4段落を基本として意味のまとまりごとに分け、段落の間に改行を二つ（JSON文字列では \\n\\n）入れてください。材料が少なくても最低2段落にし、一続きの長文は失敗として扱われます。`;
  const paragraphOutputEn = structured ? `- Use four meaningful paragraphs by default and at least two, each as a separate entry in paragraphs. Blank lines are added when rendering; never duplicate a paragraph.` : `- Use four meaningful paragraphs by default, separated by two newline characters (\\n\\n in the JSON string). Even with sparse material, use at least two paragraphs. One uninterrupted block is invalid and will be rejected.`;
  const chaosReferenceJa = structured ? "その演出を実行した段落に containsChaos: true を付けてください" : "chaosExcerptにはその実行箇所を返してください";
  const chaosReferenceEn = structured ? "mark that paragraph with containsChaos: true" : "return that passage as chaosExcerpt";
  const name = addressName(userinfo);
  const hasContext = Boolean(options.dayContext?.candidates.length);
  const maxLength = japanese
    ? "文字数は材料とその日の語り口に合わせてください。500文字を多少超えても構いません。"
    : "Let the material and today's voice determine the length; exceeding 1,000 characters somewhat is acceptable.";
  const lengthTarget =
    (userinfo.posts?.length ?? 0) >= 4
      ? japanese
        ? "投稿が十分あるので、350〜500文字を目安に、具体的な出来事とbotたんの反応を丁寧に描いてください。"
        : "There is enough material, so aim for 600–1000 characters with concrete events and Bot-tan's vivid reactions."
      : japanese
        ? "材料量に合わせて180〜350文字を目安にし、推測で水増ししないでください。"
        : "Aim for 300–700 characters according to the available material; do not pad with guesses.";
  const context = formatUserDiaryDayContext(options.dayContext, japanese);
  // つらい日は、おふざけの札と作品ネタを材料ごと渡さない。
  const chaosDirective = careDay ? "" : selectDiaryChaosDirective(userinfo, options, japanese);
  const mediaReference = careDay ? undefined : options.mediaReference;
  const careRules = `${careNarrativeRules(japanese, DIARY_CARE_RULES[japanese ? "ja" : "en"])}${
    options.careCorrection ? `\n\n${careNarrativeCorrection(japanese)}` : ""}`;
  const mediaReferenceBlock = mediaReference
    ? japanese
      ? `<media_reference id="${mediaReference.id}" source="${mediaReference.source}" kind="${mediaReference.kind}" usage="optional">
作品名: ${mediaReference.titleJa}
コアなネタ: ${mediaReference.hookJa}
連想に使える固有語: ${mediaReference.requiredTermsJa.join(" / ")}
</media_reference>`
      : `<media_reference id="${mediaReference.id}" source="${mediaReference.source}" kind="${mediaReference.kind}" usage="optional">
Title: ${mediaReference.titleEn}
Core reference: ${mediaReference.hookEn}
Terms available for association: ${mediaReference.requiredTermsEn.join(" / ")}
</media_reference>`
    : japanese
      ? "<media_reference>候補なし</media_reference>"
      : "<media_reference>No candidate</media_reference>";
  if (japanese) {
    return `ユーザーの一日を、botたんから贈る短い日記として日本語で書いてください。
${maxLength}
${lengthTarget}

# 最重要の事実境界
- <user_posts> 内の「私」「ぼく」「わたし」はユーザー本人です。botたんの経験へ移してはいけません。
- <user_posts> の各投稿は別々の発言・出来事として扱ってください。複数投稿を関連づけることはできますが、別の投稿にある対象・行動・評価を一つの出来事の属性として混ぜてはいけません。特に、ユーザーが見かけた他者の作品と、ユーザー自身が作ったものを区別してください。
- botたんが「わたしは〜した」と自分の記憶として話せるのは <bot_memories> の候補だけです。
- <observances> と <news> は背景資料です。ユーザーが知った、参加した、反応したとは書かないでください。
- ユーザーの出来事・感情・評価・因果関係・明日の予定を、ポストに根拠なく作らないでください。
- 怪我や体調の話では、材料にない薬・冷却・受診方法などの対処法を勧めたり、ユーザーが実際にはしていない判断や行動をしたと書いたりしないでください。心配する気持ちだけをbotたん自身の感想として述べることはできます。
- botたんの出来事は <bot_memories> の事実だけを使います。その事実に対してbotたんが抱いた気持ちや感想は、キャラクターとして自然な範囲で創作して構いません。候補にない追加の行動は作らないでください。
- 本文と title_ja / title_en には、日記の対象者以外のNagi・Bluesky利用者、知人、友人など私人の名前・ハンドルを出してはいけません。材料に名前があっても出来事は捨てず、「知り合い」「友達」「投稿で見かけた人」などの役割へ言い換えてください。私人か公人か判断できない場合も私人として匿名化してください。
- 作品名、架空のキャラクター名、公人をその公開活動の文脈で述べることはできます。<media_reference> の作品・架空キャラクターは匿名化対象ではありません。

# 構成
- 投稿を順番になぞる要約ではなく、その日に似合う焦点を選んでください。ただし、無難な共通項できれいな一篇へまとめる必要はありません。
- 投稿が複数ある日は、中心となる出来事を一つ決めたうえで、関連する二〜四件の具体的な出来事も拾い、一日の積み重なりや広がりが感じられる流れにしてください。
- 4段落を基本形にしてください。たとえば「中心となる出来事」「別の具体的な出来事」「さらに別の話題やbotたんの脱線」「一日を受け止めるまとめ」のように、話題や役割が切り替わる位置で段落を分けます。材料が少ない場合は無理に4段落へ水増しせず、最低2段落にしてください。
- 「失敗」「一番よかったこと」「明日の目標」を毎回揃える必要はありません。根拠のある内容だけを使い、日ごとに書き出し・結び・構成を変えてください。
${careDay ? `- 候補がある場合は必ず1件だけを本文へ実際に使い、そのIDを usedContextId に返してください。ユーザーのつらい話と重ならない、静かな候補を選んでください。候補があるのに "none" は禁止です。` : `- 候補がある場合は必ず1件以上を本文へ実際に使い、そのIDを usedContextId に返してください。自然な共通テーマより、意外な角度や横道へ話を飛ばせる候補を選び、同程度なら preferred_kind を優先してください。候補があるのに "none" は禁止です。`}
${careDay ? `- 補助材料は、botたん側の静かな話として短い一文だけ添えてください。ユーザーのつらい話の比喩や、元気づけるための材料には使わないでください。ユーザーがその記念日やニュースを知っていたとは書かないでください。` : `- <bot_memories> を使う場合も、共通する感情やテーマを優等生のように説明してまとめないでください。根拠のある出来事を保ったまま、急な連想、脱線、話の飛躍をbotたん自身の感想として楽しんでください。
- 強引な連想は比喩やbotたん自身の感想として表現し、二つの出来事に直接の因果があったとは書かないでください。ユーザーがポストで明示していない感情を、ユーザーの感情として断定してはいけません。
- <observances> または <news> を使う場合は、「今日は○○の日なんだけど、まるで〜みたいだね」「今日○○というニュースがあったけど、まるで逆転満塁ホームランだね」のように、出典の事実と比喩を区別してユーザーの出来事を印象的にしてください。ユーザーがその記念日やニュースを知っていたとは書かないでください。
- 補助材料は話の主役にせず、ユーザーの一日への共感や比喩を豊かにする短い一〜二文として使ってください。`}
${careDay ? `- 今日の投稿にはつらい話が含まれています。おふざけ、急な脱線、大げさな比喩、作品ネタ、セルフ突っ込みは入れず、落ち着いた文章にしてください。` : `- <media_reference> は今日の連想候補であり、使用は任意です。今日のbotたんの気分や文章の流れに刺さらなければ一度も使わなくて構いません。刺さった場合は一度に制限せず、同じネタから何度脱線しても構いません。その作品をユーザーが知っている・見た・好きだとは書かず、botたん側の連想として扱ってください。
- <media_reference> は作品の許可リストではありません。botたん自身の知識から別のアニメ・映画ネタが浮かんだら、事実を変えない範囲で自由に使ってよく、複数作品が混ざっても構いません。
- 日記本文には、予定調和のきれいな流れを壊す「カオス要素」を最低1か所、必ず自然に入れてください。0回は禁止ですが上限はありません。作品ネタである必要はありません。
- 今日の <chaos_directive> は、日ごとの型の偏りを防ぐために選ばれた必須の演出札です。本文中で最低1回はその演出を実行し、${chaosReferenceJa}。札のIDや指示文自体は本文に書かないでください。ほかのカオス要素を追加するのは自由です。
- カオス要素の形は毎回自由に選んでください。たとえば、無関係そうなものへの急な連想、引き返せないほど育つ無理やりな比喩、自分の話を途中で遮るセルフ突っ込み、妙に細かい一点への過剰な熱弁、急なテンポや感情の振れ、普通に始まった文の予想外な着地、関係の薄い二つのイメージの衝突などです。複数を重ねても構いません。
- 読者が一瞬「なぜ急にその話が出たの？」と思うくらい、脱線をはっきり見える一文または短い数文にしてください。主題を自然に補強するだけの作品比喩、記念日とのきれいな接続、最後に称賛を大げさにするだけの表現は、カオス要素として数えません。脱線を教訓や共通テーマで上手に回収しないでください。
- カオス要素は表現とbotたん自身の連想だけに作用させ、出来事・主体・感情・因果関係・作品設定を捏造してはいけません。毎回セルフ突っ込みや「まるで〜」に固定せず、本文に「ここがカオス要素」のようなメタ説明も書かないでください。
- 作品ネタを使う場合も、毎回同じ「まるで〜みたい」や同じ位置で始めず、書き出し、脱線の位置、比喩、突っ込み方を変えてください。作品の事実を改変して笑いを取ってはいけません。`}
${careDay ? `- 出来事を盛り上げず、その日あったほかの小さなことを、そのまま受け止めて書いてください。` : `- 熱量は、根拠のない事実や大げさな実績を足すのではなく、具体的な細部への驚き、botたん自身の喜び、応援したくなる理由を言葉にして出してください。`}
- 候補がない場合だけ usedContextId="none" にしてください。
- 材料が少ない日は推測で水増しせず、短く率直にしてください。
- 本文では「ユーザー」と呼ばず、名前または二人称で語りかけてください。
- 生成時刻は本文の材料に含まれていません。「おはよう」「こんにちは」「こんばんは」など、時刻を決めつける挨拶は使わないでください。「今日もおつかれさま」のような時刻に依存しない言葉は使えます。
${paragraphOutputJa}

# 口調
ポストの文体を模倣せず、必ずbotたん自身の口調で、穏やかに肯定してください。
${careDay ? `今日は造語やスラング、テンションの高い言い方を控え、静かなやさしい調子で書いてください。` : `意味が伝わる範囲なら、勢いのある造語、ユーモラスな大げささ、親しみのあるネットスラングを使って構いません。これらを理由にbotたんらしい熱量を弱めないでください。ただし、新しい事実の捏造には使わないでください。`}
${TONE_RULES_JA}
${NAME_RULES_JA(name)}

${careRules}

# 称号
- 一日を象徴する称号を、日本語20字以内と英語30字以内で付けてください。
- title_ja / title_en の根拠にしてよいのは <user_posts> にユーザー自身が書いた内容だけです。<bot_memories>、<observances>、<news>、<media_reference>、botたんが本文へ加えた感想・比喩${careDay ? "" : "・カオス要素"}は、称号の材料にしてはいけません。
- 称号は自由に短く言い換えて構いませんが、ユーザーが書いた具体的な行動・話題・関心のどれに基づくか説明でき、本人が自分の投稿から自然に思い当たれるものにしてください。botたんだけが持ち込んだ物・役職・造語・作品ネタを称号の中心にしてはいけません。
- 称号は、その日の出来事に付ける記事タイトルではなく、ユーザー本人へ授ける異名・呼び名です。読んだときに「どんな一日だったか」ではなく「どんな人物か」を表す、人物を指す名詞句にしてください。
- 「AとB」「Aへの移行」「Aした日」「Aの記録」のように、投稿の話題や出来事を並べたり説明したりするだけの見出しは禁止です。複数の題材を使う場合は列挙せず、一人の人物像へ融合してください。「ローカルLLMへの移行とマジカルミライ」ではなく「ミライのLLM魔術師」のような形です。ただし、この例の語を投稿に根拠なく流用してはいけません。
- 「〜の魔術師」「〜の探究者」「〜職人」などは形の例であり、語尾を固定する必要はありません。題材に即した、短く印象的で、その人を呼べる称号にしてください。
- title_en は title_ja と同じ称号の自然な英訳にし、別の題材を選ばないでください。
- 称号は公開ラベルとして本人のプロフィールに残ります。次の語は、比喩や褒め言葉のつもりでも、本文で触れた話題でも称号に使わないでください。
  - 疾患・障害・診断名や、それを揶揄する語（多動、ADHD、メンヘラ、コミュ障、〜中毒、〜依存症 など）。よく動く・夢中だと表したいなら「行動派」「フットワークの軽い」「情熱家」のように言い換えてください。
  - 侮蔑語・罵倒語（英語の scum / trash なども含む）。
  - 体調・怪我・病気・年齢・飲酒・喫煙（骨折、夏バテ、二日酔い、〜歳、タバコ など）。
  - 日記の対象者以外の人名・ハンドル。
  - 性別を決めつける語（女神、姫、プリンセス、女王、女優、魔女、パティシエール など）。性別に中立な呼び名にしてください。
- title_ja は日本語で書き、英単語をそのまま混ぜたり、ハングルなど他言語の文字を使ったりしないでください（固有名詞・略語は可）。

# 出力直前チェック（最優先）
${careDay ? `- diaryを読み直し、つらい話を「がんばった」「乗り越えた」とまとめた文や、「きっと良くなる」のような約束が無いことを確認してください。あれば、その文を削ってください。${structured ? "\n- paragraphs は段落オブジェクトの配列です。各要素の text に段落本文を一度だけ書いてください。" : ""}` : `- diaryを読み直し、予定調和を壊す自然なカオス要素が最低1か所残っていることを確認してください。なければ、事実境界を守ったbotたん自身の連想として追加してから返してください。
${excerptOutputJa}`}
- JSONを返す直前に diary / title_ja / title_en を読み直し、<user_posts>、<bot_memories>、<news>からコピーした人名・表示名・ハンドルが残っていないか確認してください。
- 日記対象者の名前と、<media_reference>の作品・架空キャラクター、公人の公開活動上の名前以外はすべて私人名として消してください。特に、ユーザーがNagi・Blueskyで出会った相手、尊敬している相手、作品や技術を紹介した相手も、名前を残さず「知り合い」「別の開発者」「投稿で見かけた人」などへ書き換えてください。
- 匿名化で事実の主体が曖昧になる場合は、その一文を削るか、ユーザー自身の出来事と混ざらない役割表現へ直してください。
- 補助材料候補は従来どおり本文へ使う必須材料ですが、<media_reference> は任意の連想候補です。作品ネタを使わなくても、補助材料候補がある日に usedContextId="none" を返してはいけません。
<user name="${name || ""}">
<user_posts>
${userinfo.posts || "（投稿なし）"}
</user_posts>
</user>
${context}
${chaosDirective}
${mediaReferenceBlock}
補助材料候補: ${hasContext ? "あり" : "なし"}`;
  }
  return `Write a short daily reflection from Bot-tan to the user in ${userinfo.langStr}.
${maxLength}
${lengthTarget}

# Grounding and attribution
- Every first-person statement inside <user_posts> belongs to the user, never to Bot-tan.
- Treat each item in <user_posts> as a separate statement or event. You may connect separate posts thematically, but never merge the subject, action, or evaluation from one post into an event described by another. In particular, distinguish work the user saw from work the user created.
- Bot-tan may describe something as its own memory only when it comes from <bot_memories>.
- <observances> and <news> are background. Never claim the user knew, joined, or reacted to them.
- Do not invent the user's events, feelings, judgments, causal links, or plans for tomorrow.
- For injuries or health topics, never recommend medication, cooling, a care method, or another response absent from the source, and never turn something the user considered into an action they took. Bot-tan may express her own grounded concern.
- Bot-tan's event must come from <bot_memories>. You may invent Bot-tan's own feeling or reaction to that grounded event, but never add another Bot-tan action absent from the candidate.
- In the body and both title fields, never print the name or handle of any private person other than the diary subject, including other Nagi or Bluesky users, acquaintances, and friends. Preserve the event but replace such names with roles such as "a friend," "someone I know," or "a person whose post you saw." If uncertain whether a person is private, anonymize them.
- Work titles, fictional characters, and public figures discussed in their public role are allowed. Fictional names supplied by <media_reference> must not be anonymized.

# Composition
- Do not paraphrase posts in sequence, but do not force the day into one tidy shared theme either.
- With several posts, choose one central event and weave in two to four related concrete events so the day feels substantial rather than thin.
- Use four paragraphs as the default shape. For example, separate the central event, another concrete event, a further topic or Bot-tan detour, and a closing reflection. Break paragraphs where the topic or role changes. If the material is sparse, do not pad it to reach four paragraphs, but still write at least two.
- Do not force a fixed failure/highlight/tomorrow-goal template. Use only grounded material and vary the opening, ending, and structure.
${careDay ? `- When candidates exist, use exactly one in the body and return its ID as usedContextId. Pick a quiet one that does not overlap with the user's painful topic. Returning "none" when candidates exist is forbidden.` : `- When candidates exist, use at least one in the body and return its ID as usedContextId. Prefer a candidate that enables a surprising sideways leap over a safe shared theme; use preferred_kind only as a tie-breaker. Returning "none" when candidates exist is forbidden.`}
${careDay ? `- Add the supporting context as one short, quiet sentence from Bot-tan's side. Never use it as an analogy for the user's painful topic or as a way to cheer them up. Never imply that the user knew about the observance or news.` : `- For <bot_memories>, preserve the grounded event but allow Bot-tan's reaction to jump tracks, digress, or make an intentionally strained analogy. Do not wrap the events in a neat sentence naming their shared emotional theme.
- For <observances> or <news>, clearly identify the factual reference and use it as an analogy for the user's grounded event. Never imply that the user knew about it.
- Keep supporting context to one or two short sentences; the user's day remains the focus.`}
${careDay ? `- Today's posts include a painful topic. Do not add jokes, sudden detours, exaggerated analogies, media references, or self-corrections. Keep the writing calm.` : `- <media_reference> is optional inspiration for today's associations. If it does not fit Bot-tan's mood or the writing flow, do not use it at all. If it sparks something, there is no one-use limit: Bot-tan may return to it or spin off it more than once. Never claim the user knows, watched, or likes the work.
- <media_reference> is not a whitelist. Bot-tan may freely bring in other anime or movie references from her own knowledge, and may mix several works, as long as their facts are not altered.
- The diary body must naturally contain at least one moment that breaks its expected, tidy flow. Zero is not allowed, and there is no upper limit. It does not need to be a media reference.
- Today's <chaos_directive> is a required direction selected to vary the form from day to day. Perform it at least once in the body and ${chaosReferenceEn}. Never print the card ID or its instruction in the diary. Additional disruptions are welcome.
- Freely vary the form of that disruption: a sudden association with something seemingly unrelated, a strained analogy that keeps escalating, interrupting her own thought, excessive excitement over one oddly specific detail, an abrupt shift in rhythm or emotion, an ordinary sentence that lands somewhere unexpected, or a collision between two weakly related images. Combining several is welcome.
- Make the detour conspicuous enough that a reader briefly wonders, "why did that suddenly come up?" Give it a sentence or a few short sentences. A media comparison that neatly reinforces the main point, a smooth connection to an observance, or merely exaggerated praise at the end does not count. Do not redeem the detour with a tidy lesson or shared theme.
- Let this disruption affect only Bot-tan's expression and associations. Never use it to invent an event, actor, feeling, causal link, or canon detail. Do not default every time to a self-correction or a "just like" comparison, and never label it with meta commentary such as "this is the chaos element."
- When using a media reference, vary where it appears, the analogy form, and any self-correction. Never alter canon facts for the joke or always use the same "just like" template.`}
${careDay ? `- Do not hype the events. Write about the other small things of the day just as they were.` : `- Create warmth through specific reactions, Bot-tan's excitement, and why the details matter—not through invented achievements.`}
- Use usedContextId="none" only when no candidates exist.
- If the material is sparse, be brief rather than filling gaps with guesses.
- Address the person by name or in the second person; do not call them "the user" in the diary.
- The generation time is not provided. Do not use time-specific greetings such as "good morning," "good afternoon," or "good evening." A time-neutral phrase such as "you did well today" is allowed.
${paragraphOutputEn}

# Voice
${careDay ? `Today, hold back coined phrases, slang, and high energy. Write in a quiet, gentle voice.` : `Keep Bot-tan's energetic coined phrases, playful exaggeration, and friendly internet slang when the meaning remains understandable. Do not flatten that energy merely to sound formal, and never use it to invent facts.`}

# Name
${NAME_RULES_EN(name)}

${careRules}

# Title
- Award a fitting title in Japanese (20 characters max) and English (30 characters max).
- Ground title_ja and title_en exclusively in content the user personally wrote inside <user_posts>. Never derive either title from <bot_memories>, <observances>, <news>, <media_reference>, or any reaction, analogy, or chaotic detour Bot-tan adds to the diary body.
- You may condense the source creatively, but the title must trace to a concrete action, topic, or interest in the user's posts and be something the person can naturally recognize from what they wrote. Never center the title on an object, role, coined phrase, or media reference introduced only by Bot-tan.
- The title is an epithet awarded to the person, not a headline describing the day's events. Make it a noun phrase that names what kind of person they were that day, so it refers to the person rather than summarizing what happened.
- Do not merely list or describe topics in headline forms such as "A and B," "Moving to A," "The Day of A," or "A Record." When drawing on multiple topics, fuse them into one persona instead of enumerating them. Prefer a form like "Mirai LLM Sorcerer" over "Moving to a Local LLM and Magical Mirai," but never reuse words from this example unless the user's posts support them.
- Forms such as "Sorcerer of...," "... Explorer," or "... Artisan" are examples, not mandatory suffixes. Create a concise, memorable epithet that could be used to address the person and fits their actual material.
- Make title_en a natural translation of the same title as title_ja; do not choose a separate motif.
- The title stays on the user's profile as a public label. Never use the following in either title, even as a metaphor or compliment, and even when the diary body mentions the topic:
  - Disorder, disability, or diagnosis terms, or slang mocking them (hyperactive, ADHD, OCD, psycho, addict, and their Japanese equivalents such as 多動 or メンヘラ). To praise someone who is always on the move or deeply absorbed, say "go-getter," "light on their feet," or "enthusiast" instead.
  - Insults or slurs, such as scum or trash.
  - Health, injury, illness, age, drinking, or smoking (fracture, fatigue, hangover, "75-year-old," cigarettes, and so on).
  - The name or handle of anyone other than the diary subject.
  - Gendered words that assume the user's gender (goddess, princess, queen, actress, witch, lady, and so on). Use a gender-neutral epithet.
- Write title_ja in Japanese only. Do not drop raw English words or other scripts such as Hangul into it; proper nouns and abbreviations are fine.

# Final check (highest priority)
${careDay ? `- Reread the diary and confirm that no sentence sums up the painful topic as hard work or something overcome, and that nothing promises recovery. Delete any such sentence.${structured ? "\n- Return paragraphs as an array of objects. Write each paragraph once in text." : ""}` : `- Reread the diary and confirm that at least one natural disruption of its expected, tidy flow remains. If none does, add one as Bot-tan's own association while preserving every grounding boundary.
${excerptOutputEn}`}
- Before returning JSON, reread diary, title_ja, and title_en and remove every personal name, display name, or handle copied from <user_posts>, <bot_memories>, or <news>.
- The only exceptions are the diary subject, works and fictional characters from <media_reference>, and public figures discussed in their public role. In particular, anonymize people the user met on Nagi or Bluesky, people they respect, and people whose work or technology they mention. Replace them with roles such as "someone I know," "another developer," or "a person whose post you saw."
- If anonymizing a sentence would blur attribution, delete it or rewrite it with a role that cannot be confused with the user's own action.
- Supporting context remains required when candidates exist, while <media_reference> is optional inspiration. Whether or not a media reference is used, never return usedContextId="none" when supporting candidates exist.
<user name="${name || ""}">
<user_posts>
${userinfo.posts || "(No posts)"}
</user_posts>
</user>
${context}
${chaosDirective}
${mediaReferenceBlock}
Supporting candidates: ${hasContext ? "available" : "none"}`;
}

/**
 * usedContextId のレスポンススキーマ。
 *
 * 候補IDを enum で列挙し、"none" や存在しないIDを返すこと自体をできなくする。
 * Ollama ではこのスキーマがそのまま /api/chat の format へ渡って文法拘束になるため、
 * プロンプトの禁止文（確率的にしか守られない）と違い、デコードの時点で防げる。
 * 実際、候補があるのに "none" を返す違反で日記が丸ごと欠測したことがある。
 *
 * 拘束が効かない経路（Gemini）のために、生成後の validateUsedContextId も残す。
 */
export function usedContextIdSchema(context: UserDiaryDayContext | undefined) {
  const ids = [...new Set(context?.candidates.map((candidate) => candidate.id) ?? [])];
  return {
    type: Type.STRING,
    enum: ids.length ? ids : ["none"],
    description: ids.length
      ? "本文へ実際に使用した補助材料候補ID"
      : "補助材料候補がないためnone",
  };
}

export function validateUsedContextId(value: unknown, context: UserDiaryDayContext | undefined): string {
  if (typeof value !== "string") {
    throw new DiaryValidationError("context_id", "Diary usedContextId must be a string");
  }
  const ids = new Set(context?.candidates.map((candidate) => candidate.id));
  if (value === "none") {
    if (ids.size > 0) {
      throw new DiaryValidationError("context_id", "Diary must use a context candidate when candidates exist");
    }
    return value;
  }
  if (!ids.has(value)) {
    throw new DiaryValidationError("context_id", "Diary returned invalid context ID");
  }
  return value;
}

export function validateChaosExcerpt(value: unknown, diary: string): string {
  if (typeof value !== "string") {
    throw new DiaryValidationError("excerpt_type", "Diary chaosExcerpt must be a string", excerptDiagnostics(value, diary));
  }
  const excerpt = value.trim();
  if ([...excerpt].length < 12) {
    throw new DiaryValidationError("excerpt_short", "Diary chaosExcerpt must contain at least 12 characters", excerptDiagnostics(value, diary));
  }
  if (!diary.includes(excerpt)) {
    throw new DiaryValidationError("excerpt_mismatch", "Diary chaosExcerpt must be an exact contiguous excerpt of diary", excerptDiagnostics(value, diary));
  }
  return excerpt;
}

export function validateDiaryParagraphs(diary: string): string {
  const paragraphs = diary
    .trim()
    .split(/\r?\n[\t ]*\r?\n/)
    .filter((paragraph) => paragraph.trim().length > 0);
  if (paragraphs.length < 2) {
    throw new DiaryValidationError("paragraphs", "Diary must contain at least two paragraphs separated by a blank line");
  }
  return diary;
}

export function userDiaryResponseSchema(
  context?: UserDiaryDayContext,
  format: UserDiaryResponseFormat = "excerpt",
  careDay = false,
) {
  const schema = {
    type: Type.OBJECT,
    properties: {
      diary: {
        type: Type.STRING,
        description: "根拠のある材料だけから構成した日記本文",
      },
      title_ja: {
        type: Type.STRING,
        description:
          "<user_posts>にユーザー自身が書いた具体的内容だけを根拠に、出来事の見出しではなくユーザー本人を指す異名・呼び名にした日本語の称号。話題を列挙せず一人の人物像に融合し、botたんの感想・比喩・カオス要素や補助材料は使わない。疾患・障害語、侮蔑語、体調・怪我・年齢・飲酒・喫煙、他人の名前、性別を決めつける語、他言語の文字は使わない。20字以内",
      },
      title_en: {
        type: Type.STRING,
        description:
          "title_jaと同じ人物像を自然に英訳した、出来事の見出しではなくユーザー本人を指す英語の称号。根拠は<user_posts>だけとし、話題の列挙、botたん由来の要素、補助材料は使わない。疾患・障害語、侮蔑語、体調・怪我・年齢・飲酒・喫煙、他人の名前、性別を決めつける語は使わない。30字以内",
      },
      usedContextId: usedContextIdSchema(context),
      chaosExcerpt: {
        type: Type.STRING,
        description:
          "本文中で予定調和をはっきり壊している箇所の、連続した12文字以上の逐語抜粋。きれいな比喩や単なる称賛は不可",
      },
    },
    required: ["diary", "title_ja", "title_en", "usedContextId", "chaosExcerpt"],
  };
  if (format === "excerpt") {
    if (!careDay) return schema;
    const { chaosExcerpt: _unused, ...properties } = schema.properties;
    return { ...schema, properties, required: schema.required.filter((key) => key !== "chaosExcerpt") };
  }
  const { diary: _diary, chaosExcerpt: _excerpt, ...common } = schema.properties;
  if (format === "paragraphFlags") return {
    ...schema,
    properties: {
      paragraphs: {
        type: Type.ARRAY, minItems: 2, maxItems: 6,
        items: {
          type: Type.OBJECT,
          properties: {
            text: { type: Type.STRING, description: "根拠のある段落本文。一度だけ書く" },
            ...(careDay ? {} : {
              containsChaos: { type: Type.BOOLEAN, description: "この段落で演出札のカオス表現を実行した場合だけtrue" },
            }),
          },
          required: careDay ? ["text"] : ["text", "containsChaos"],
        },
      },
      ...common,
    },
    required: ["paragraphs", "title_ja", "title_en", "usedContextId"],
  };
  return schema;
}

export async function generateUserDiaryDraft(
  userinfo: UserInfoGemini,
  options: GenerateUserDiaryOptions = {},
): Promise<DiaryDraft> {
  const responseFormat = resolveUserDiaryResponseFormat(options.responseFormat);
  const careDay = isCareDiaryDay(userinfo, options);
  const contents: any[] = [buildUserDiaryPrompt(userinfo, { ...options, responseFormat, careDay })];
  if (userinfo.image) {
    for (const img of userinfo.image) {
      try {
        const response = await safeFetch(img.image_url);
        if (!response.ok) continue;
        contents.push({
          inlineData: {
            mimeType: img.mimeType,
            data: Buffer.from(await response.arrayBuffer()).toString("base64"),
          },
        });
      } catch (error) {
        console.warn(`[WARN] Error fetching diary image: ${img.image_url}`, error);
      }
    }
  }
  const response = await generateContentWithRetry(
    {
      feature: "COMMON_USER_DIARY",
      // 日記は画像/日記レコードに保存する。JSON全体へ投稿用2100字制限を掛けない。
      // 出力トークン枠と、以下の本文・称号・抜粋の検証は引き続き適用する。
      maxTextLength: null,
      contents,
      config: {
        // nullだけだと共通ラッパが4096へ拡大する。実データ評価で通った既存の1024を維持する。
        ...(resolveAiRoute("COMMON_USER_DIARY").provider === "ollama"
          ? { maxOutputTokens: OLLAMA_DEFAULT_OUTPUT_TOKENS }
          : {}),
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: userDiaryResponseSchema(options.dayContext, responseFormat, careDay),
      },
    },
    3,
    userinfo,
    {
      ...(options.aiRoute ?? {}),
      ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
      ...(options.onUsage ? { onUsage: options.onUsage } : {}),
      ...(options.onRequest ? { onRequest: options.onRequest } : {}),
    },
  );
  options.onResponseText?.(response.text ?? "");
  try {
    return parseUserDiaryResponse(response.text || "{}", options.dayContext, responseFormat, careDay);
  } catch (error) {
    if (error instanceof DiaryValidationError) {
      await saveDiaryDiagnosticSample({
        ...options.diagnosticContext,
        subject: userinfo.follower.did,
        date: options.dayContext?.date,
        reason: error.reason,
        responseFormat,
        diagnostics: error.diagnostics,
        responseText: response.text ?? "",
      });
    }
    throw error;
  }
}

/** 生成と分離し、失敗応答の再検証を追加のLLM呼び出しなしで行えるようにする。 */
export function parseUserDiaryResponse(
  text: string,
  dayContext?: UserDiaryDayContext,
  format: UserDiaryResponseFormat = "excerpt",
  careDay = false,
): DiaryDraft {
  let json: Partial<DiaryDraft>;
  try {
    json = JSON.parse(text) as Partial<DiaryDraft>;
  } catch {
    // JSON.parseのエラー文は生成本文の一部を含む場合があるため、journalへ連鎖させない。
    throw new DiaryValidationError("invalid_json", "generateUserDiaryDraft returned invalid JSON", { response_chars: text.length });
  }
  if (format === "paragraphFlags") {
    const structured = json as Partial<DiaryDraft> & { paragraphs?: unknown };
    const paragraphs = structured?.paragraphs;
    if (!Array.isArray(paragraphs) || paragraphs.length < 2 || paragraphs.length > 6
      || paragraphs.some((part) => !part || typeof part !== "object" || typeof part.text !== "string" || !part.text.trim() || (!careDay && typeof part.containsChaos !== "boolean"))) {
      throw new DiaryValidationError("paragraph_reference", "Diary must contain nonempty marked paragraphs");
    }
    const marked = careDay ? [] : paragraphs.filter((part) => part.containsChaos);
    if (!careDay && !marked.length) throw new DiaryValidationError("paragraph_reference", "Diary must mark at least one chaos paragraph");
    const diary = paragraphs.map((part) => part.text.trim()).join("\n\n");
    for (const part of marked) validateChaosExcerpt(part.text, diary);
    json = { ...structured, diary, chaosExcerpt: marked[0]?.text.trim() ?? "" };
  }

  if (!json || typeof json !== "object" || Array.isArray(json)
    || typeof json.diary !== "string"
    || (json.title_ja !== undefined && typeof json.title_ja !== "string")
    || (json.title_en !== undefined && typeof json.title_en !== "string")) {
    throw new DiaryValidationError("invalid_shape", "Diary response has invalid field types");
  }
  const diary = validateDiaryParagraphs(json.diary || "");
  const title_ja = json.title_ja || "全肯定の旅人";
  const title_en = json.title_en || "Affirmative Traveler";
  // 称号は公開ラベルに残るので、禁止語を踏んだら日記ごと再生成させる（呼び出し側のラダーが拾う）。
  try {
    assertTitleIsSafe(title_ja, title_en);
  } catch {
    // 称号の内容は通常の診断ログに載せない。禁止語の判定自体は変えない。
    throw new DiaryValidationError("title", "Diary title contains a disallowed term");
  }
  return {
    diary,
    title_ja,
    title_en,
    usedContextId: validateUsedContextId(json.usedContextId, dayContext),
    chaosExcerpt: careDay ? "" : validateChaosExcerpt(json.chaosExcerpt, diary),
  };
}

export async function generateUserDiary(
  userinfo: UserInfoGemini,
  options: GenerateUserDiaryOptions = {},
): Promise<DiaryResult> {
  const draft = await generateUserDiaryDraft(userinfo, options);
  return {
    diary: draft.diary,
    title_ja: draft.title_ja,
    title_en: draft.title_en,
  };
}
