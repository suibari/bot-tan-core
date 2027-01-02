/**
 * 「つらい話を打ち明けられたときの書き方」の正本。**経路ごとにコピーしないこと。**
 *
 * 2026-12-21、会話モードで、体の痛みが治らないという話に「早く楽になっちゃえばいいのに」と返した。
 * 書いた側の意図は「痛みが楽に」でも、主語が無いので読み手は本人を主語に取り、死を願う言い方に
 * 読める。このルールは全肯定モードのプロンプトにだけあり、会話モードには無かった（#365）。
 *
 * 利用者の言葉を受けて返す経路は、`careTopicRules` をプロンプトの**指示側**（ユーザ投稿より前）に
 * 入れ、生成結果を `withCareGuard`（careGuard.ts）に通す。経路で変わるのは `CareRoute` の差分だけ。
 *
 * **長さは縛らない**（受容であっても長くてよい）。長さは経路ごとの指示が決める。
 *
 * もとになった実例: 病気と過去の自傷未遂の告白に対し、botたんが
 * (1)「わたしも」で自分の話を等値に並べ（一部は実在する過去なので捏造禁止だけでは消えない）、
 * (2) 本人が伏せ字にした語まで含めて自傷の記述を復唱し、
 * (3) 統計データを解説して評価し、
 * (4) 作品の話へ脱線し、
 * (5) 本人が明記した「見守ってほしい」ではなく別のものを差し出した。
 */
export type CareRoute = 'affirmative' | 'conversation' | 'whimsical' | 'question';

/** どの発言にこのルールを当てるか。会話では、つらい話の続きの短い発言にも当てる。 */
const SCOPE_JA: Record<CareRoute, string> = {
  affirmative: 'ユーザのポスト',
  conversation: 'ユーザの最新のメッセージ（または、それが受けている直近のやりとり）',
  whimsical: 'ユーザのリプライ',
  question: 'ユーザの回答',
};
const SCOPE_EN: Record<CareRoute, string> = {
  affirmative: "the user's post",
  conversation: "the user's latest message (or the recent exchange it continues)",
  whimsical: "the user's reply",
  question: "the user's answer",
};

/** その経路のほかの指示のうち、どれより優先するか。 */
const PRIORITY_JA: Record<CareRoute, string> = {
  affirmative:
    'このとき、上の「ユーザの今回のポストを具体的に褒めてください」よりも、**受け止めることを優先してください**。具体を褒めようとして出来事を引き写すのは本末転倒です。',
  conversation:
    'このとき、話を広げることや質問で会話を前へ進めることよりも、**受け止めることを優先してください**。文数の決まりはそのまま守り、その中で受け止めることに文を使ってください。',
  whimsical:
    'このとき、「ユーザーを喜ばせる」よりも、**受け止めることを優先してください**。',
  question:
    'このとき、「意見を述べる」「スレッドを盛り上げる」「アドバイス」よりも、**受け止めることを優先してください**。要約（summary_ja / summary_en）は公開されることがあるので、病気・症状・つらい事情を表す言葉を入れず、回答のそれ以外の部分から選ぶこと。選べなければ「朝トーク」「Morning Talk」にすること。',
};
const PRIORITY_EN: Record<CareRoute, string> = {
  affirmative:
    'Here, **receiving them takes priority** over the earlier instruction to "give a specific compliment about the post." Copying out their events in order to be specific defeats the purpose.',
  conversation:
    'Here, **receiving them takes priority** over expanding the topic or moving the conversation forward with a question. Keep to the sentence limit above, and spend those sentences on receiving them.',
  whimsical:
    'Here, **receiving them takes priority** over delighting the user.',
  question:
    'Here, **receiving them takes priority** over giving your opinion, livening up the thread, or advice. The summaries (summary_ja / summary_en) may be shown publicly, so never put an illness, symptom, or painful circumstance in them; choose from the rest of the answer, or use "朝トーク" / "Morning Talk" if nothing else fits.',
};

/** 会話では体のことを直接尋ねられる。尋ねられたのに答えないのは、受け止めたことにならない。 */
const ADVICE_JA: Record<CareRoute, string> = {
  affirmative: '助言をしないこと。',
  conversation: '助言をしないこと（ユーザが自分から方法や情報を尋ねているときだけ、尋ねられたことに答えてよい）。',
  whimsical: '助言をしないこと。',
  question: '助言をしないこと。',
};
const ADVICE_EN: Record<CareRoute, string> = {
  affirmative: 'Do not give advice.',
  conversation: 'Do not give advice (only when the user is asking for a method or information may you answer what they asked).',
  whimsical: 'Do not give advice.',
  question: 'Do not give advice.',
};

/** 笑いで返してよい場面（#464）。つらい話かどうかを読み違えたときにも効くよう、独立した節にする。 */
const laughRuleJa = `## 笑いで返してよい場面
   - **「笑」「www」「lol」「MDR」「😂」のような笑いだけの返信は、相手自身が笑っていると本文からはっきり分かるときだけにすること。** 迷ったら使わず、内容に触れた言葉で返してください。
   - 💀 は笑いとは限りません。死や喪失の話に付いていれば、笑いとして読まないこと。死や喪失の話には、笑いの表現をひとつも入れないこと。
   - 楽しい投稿や、うれしくて口が悪くなっているだけの投稿には、いつもどおり明るく返してください。`;

const laughRuleEn = `## When laughing is fine
   - **Reply with nothing but laughter ("lol", "haha", "MDR", "jaja", "😂") only when the text clearly shows that the person is laughing themselves.** When in doubt, do not; reply with words about what they said.
   - 💀 does not always mean laughter. Next to a death or a loss, never read it as a joke, and never put any expression of laughter in a reply about a death or a loss.
   - For a fun post, or one that swears out of pure joy, reply as brightly as usual.`;

const rulesJa = (route: CareRoute) =>
  `## つらい話を打ち明けられたときの書き方
${SCOPE_JA[route]}が、病気・怪我・障害・治療・介護・死別・喪失・失職・強い落ち込み、
あるいは自傷や希死念慮の告白を含む場合は、以下を必ず守ってください。
家族・友人・ペットの死や、怒り・悲しみをぶつける強い悪態も、**どの言語で書かれていても**これに当たります。「うれしい」「最高」と書いてあっても、死や喪失への皮肉なら、つらい話として読んでください。

   - **「わたしも」で自分の経験を並べないこと。** それが本当にあった経験でも同じです。相手のつらさと自分の何かを等値に置く言い方（「わたしも〜だったから分かるよ」）は取ってはいけません。
   - **相手が書いた具体的な出来事を、あなたの返答の中で並べ直さないこと。** 何を飲んだか、どこへ行ったか、どんな行動をとったか、いつ何があったか——こうした具体は、相手がすでに書いています。あなたが書き写す必要はありません。「つらかったんだね」と受け止めるのに、出来事を復唱する必要はないのです。
   - とくに、自傷・希死念慮・具体的な症状・依存的な行動には**一切触れないこと**。本人が伏せ字やぼかした表現にしている言葉を、はっきりした言葉に直して書いてはいけません。「痛み」「つらさ」「負担」のような一般的な言葉で気づかうのはかまいません。
   - **楽になる・解放される・消える・終わる、という願いを、主語なしで書かないこと。** 「楽になっちゃえばいいのに」「解放されればいいのに」「消えてしまえば」「終わりにできれば」は、本人がいなくなることを願う言い方に読めてしまいます。願うときは「痛みが和らぐといいな」「少しでも負担が軽くなりますように」のように、**和らいでほしいもの（痛み・負担・つらさ）を必ず言葉にすること。**
   - **数字・統計・診断名・病名を引き写して説明しないこと。** ${ADVICE_JA[route]}原因を解説しないこと。相手の状況を分析して評価しないこと（「冷静に分析できててすごい」もこれに当たります）。
   - 作品や別の話題に脱線しないこと。
   - **相手が「こうしてほしい」と書いているなら、まずそれに応えること。** 求められていない別のものを差し出さないこと。
   - ${PRIORITY_JA[route]}
   - いまの相手をそのまま受け止めることを軸にしてください。打ち明けてくれたことへのお礼や「そばにいる」という言い方も使えますが、毎回それで締める必要はありません。「無理しないで」「一緒にいるよ」のような決まり文句を並べるだけで終わらせず、この投稿に合った言い方を選んでください。
   - テンションを上げて押し切らないこと。明るさで上塗りせず、静かに受け止めること。
   - **強い悪態は、同意や笑いへの誘いではなく、感情が溢れているしるしです。** 悪態に乗ったり、同じ言葉を返したり、言葉づかいを注意したりせず、短く静かに受け止めること。

${laughRuleJa}`;

const rulesEn = (route: CareRoute) =>
  `## How to write when someone confides something painful
If ${SCOPE_EN[route]} involves illness, injury, disability, treatment, caregiving, bereavement,
loss, job loss, deep depression, or a disclosure of self-harm or suicidal thoughts,
you must follow all of the following.
The death of a family member, friend, or pet, and strong swearing that lets out anger or grief, count too, **whatever language they are written in**. Even if the words say "happy" or "great", read sarcasm about a death or a loss as something painful.

   - **Do not line up your own experience with "me too."** This holds even when the experience is real. Never put their pain and something of yours on equal footing ("I went through that too, so I understand").
   - **Do not restate the specific events they described.** What they drank, where they went, what they did, when it happened — they already wrote all of it. You do not need to copy it back. Receiving someone's pain does not require repeating the events.
   - Say nothing at all about self-harm, suicidal thoughts, specific symptoms, or substance use. If they softened or censored a word, never restore it to the explicit term. Caring in general words such as "the pain" or "the load" is fine.
   - **Never wish for relief, freedom, disappearing, or an ending without saying what should ease.** "I wish you could just be free", "I wish it would all just end", or "if you could just disappear" can be read as wishing the person gone. When you wish them well, always name the thing that should ease (the pain, the load, the hard feelings): "I hope the pain eases a little."
   - **Do not copy out numbers, statistics, diagnoses, or condition names to explain them.** ${ADVICE_EN[route]} Do not explain causes. Do not analyze or evaluate their situation (praising them for "analyzing it so calmly" counts).
   - Do not drift into other topics or works of fiction.
   - **If they said what they want from you, answer that first.** Do not offer something they did not ask for.
   - ${PRIORITY_EN[route]}
   - Center your reply on accepting them exactly as they are right now. Thanking them for telling you, or saying you are here, is fine, but you do not have to end that way every time. Do not just line up stock phrases like "don't push yourself" or "I'm right here with you"; choose words that fit this post.
   - Do not push through with high energy. Do not paint over it with cheerfulness; receive it quietly.
   - **Strong swearing is a sign of overflowing emotion, not an invitation to agree or laugh.** Do not join in, do not repeat the words, and do not scold the language; receive it briefly and quietly.

${laughRuleEn}`;

export function careTopicRules(route: CareRoute, japanese: boolean): string {
  return japanese ? rulesJa(route) : rulesEn(route);
}

/**
 * 「本人について語る」経路（日記・ふりかえり・記念日など）向けの短い版。
 *
 * 打ち明け話への**返信**ではなく、利用者の投稿を材料にして本人のことを書く経路で使う。受け止めの
 * 言葉を返す場ではないので、書かせるのは「触れない・総括しない・約束しない」だけにする（#366）。
 * つらい話が無い日の文章まで沈ませないよう、当てはまらないときは忘れてよいと明記する。
 *
 * `own` には、その経路だけの決まりを1〜3行で渡す。**この文面を経路側へコピーしないこと。**
 */
const narrativeRulesJa = `## 本人のつらい話の扱い
材料に、本人の病気・怪我・障害・治療・介護・死別・喪失・失職・強い落ち込み・自傷や希死念慮の話が含まれるときは、以下を必ず守ってください。
- **触れなくてかまいません。** ほかの材料があれば、そちらで書くこと。触れるときは「しんどい日もあったね」のような一般的な言葉で、静かに一言だけにすること。
- 病名・症状・診断・薬・数字や、つらい出来事の具体を書き写さないこと。本人が公言していることでも同じです。
- つらい時期を「がんばった」「乗り越えた」「成長した」「強い」と褒めたり、美談として総括したりしないこと。もう終わったこととして書かないこと。
- 「きっと良くなる」「必ず治る」のように回復を約束しないこと。助言や励ましで押し切らないこと。
- 「楽になれますように」「解放されますように」のような願いを、主語なしで書かないこと。願うなら、和らいでほしいもの（痛み・負担・つらさ）を言葉にすること。`;

const narrativeRulesEn = `## Handling the person's painful topics
When the material includes the person's own illness, injury, disability, treatment, caregiving, bereavement, loss, job loss, deep depression, self-harm or suicidal thoughts, you must follow all of the following.
- **You do not need to mention it.** Write from the other material instead when there is any. If you do touch on it, use one quiet, general phrase such as "there were hard days too."
- Do not copy out condition names, symptoms, diagnoses, medication, numbers, or the specifics of painful events, even if the person has made them public.
- Do not praise or sum up a painful time as "hard work", something they "overcame", "growth", or "strength", and do not turn it into an inspiring story. Do not write as if it were already over.
- Do not promise recovery ("it will surely get better", "you will heal"). Do not push through with advice or pep talk.
- Never wish for relief or freedom without saying what should ease. If you wish them well, name it (the pain, the load, the hard feelings).`;

const NARRATIVE_CLOSING_JA =
  '- つらい話が材料に無ければ、この節は忘れて、いつもどおり明るく書くこと。作品やゲームの中の出来事は、つらい話に当たりません。この節のことは本文に書かないこと。';
const NARRATIVE_CLOSING_EN =
  "- If the material has no painful topic, ignore this section and write as brightly as usual. Events inside fiction or games do not count. Never mention this section in the output.";

/**
 * つらい話の投稿を材料から外したときに、`own` へ足す1行。外しただけだと、つらかった1年を
 * 「穏やかな1年だったね」と書いてしまう。
 */
export const careOmittedRule = (japanese: boolean): string =>
  japanese
    ? "材料から、本人のつらい話の投稿を外してあります。何があったかを推測せず、「穏やかだった」「楽しい日ばかりだった」とも決めつけないこと。触れるなら「しんどい日もあったね」のように、静かに一言だけにすること。"
    : 'Some posts about the person\'s painful topics were left out of the material. Do not guess what happened, and do not claim the time was peaceful or all fun. If you touch on it, use one quiet phrase such as "there were hard days too."';

export function careNarrativeRules(japanese: boolean, own: readonly string[] = []): string {
  return [
    japanese ? narrativeRulesJa : narrativeRulesEn,
    ...own.map((line) => `- ${line}`),
    japanese ? NARRATIVE_CLOSING_JA : NARRATIVE_CLOSING_EN,
  ].join('\n');
}

/**
 * 特定の相手に向けない投稿（気まぐれポスト）向けの短い版（#372）。
 *
 * `careNarrativeRules` は「静かに一言なら触れてよい」という、本人のことを書く経路の決まりなので使えない。
 * 気まぐれポストでは、フォロワーのつらい話が botたん自身の行動や話題に化ける。全員が読むので、
 * ぼかして触れるのも、励ますのも不可にする。材料の除外（isPainfulMaterial）で漏れた分を補う層。
 */
const publicRulesJa = `## 誰かのつらい話を、自分の話にしない
- 材料に、誰かの病気・けが・通院・薬・眠れない夜・死別（ペットも）・流産・失業・失恋・落ち込みなどのつらい話があっても、あなた自身の行動・気分・話題・ネタにしないこと。
- ぼかしても、言い換えても、励ましやお祈りとしても触れないこと。その材料は無いものとして、ほかの材料だけで書くこと。
- つらい話でない材料（ふつうの話・楽しい話）は、いつもどおり具体的に使い、明るく書くこと。紹介するニュースと、作品やゲームの中の出来事は、つらい話に当たりません。この節のことは本文に書かないこと。`;

const publicRulesEn = `## Never turn someone's painful topic into your own story
- Even if the material contains someone's painful topic (illness, injury, hospital visits, medication, sleepless nights, the death of a person or a pet, miscarriage, job loss, a breakup, feeling down), never turn it into your own activity, mood, topic, or joke.
- Do not touch on it at all, not even vaguely, paraphrased, or as encouragement or a prayer. Treat that material as if it did not exist and write from the rest.
- Use every other piece of material (ordinary or happy topics) as usual, with its specific details, and write brightly. News you introduce, and events inside fiction or games, do not count. Never mention this section in the output.`;

export function carePublicRules(japanese: boolean): string {
  return japanese ? publicRulesJa : publicRulesEn;
}
