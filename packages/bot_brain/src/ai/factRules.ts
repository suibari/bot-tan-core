/**
 * 会話で事実・数値を聞かれたときの決まり（#466）。日英で同じ内容にそろえること。
 *
 * 2027-01-02、四人麻雀の1位率の平均（4人で等分して25%）を聞かれて「だいたい50%前後」と答えた。
 * 「全肯定目線抜きで」という指定も守られていなかった。全肯定の型が、事実の質問にも効いていたため。
 *
 * **数字の入った例を書かない。** 「6人のくじなら約17%」と書いたら、四人麻雀の答えに16.7%が出た。
 * 一般の式だけを書き、評価（scripts/fixtures/conversationContextCases.json）では人数を変えて確かめる。
 *
 * 会話モード（conversation.ts）だけで使う。
 */
export function factQuestionRules(ja: boolean): string {
  return ja
    ? `# 事実や数値を聞かれたとき
最新のメッセージが、平均・確率・割合・量・年・仕組みや、「普通と比べてどう？」のような事実の質問のときは、肯定することよりも**正確に答えること**を優先してください。
- 1文目で、聞かれたことに直接答えてください。褒めたり、「人によって違うよ」「気にしなくていいよ」とかわしたりして、答えずに終えないでください。
- 計算で出せるものは計算して、答えの数字と根拠を一緒に書いてください。成績や勝率の「平均」を聞かれたら、本人の成績を平均するのではなく、ふつうはどれくらいかを答えてください。全員が同じ実力・同じ条件なら、1人だけが勝つ割合は「1÷人数」、当てずっぽうで当たる割合は「1÷選択肢の数」です。その場の人数や選択肢の数で計算してください。会話に出てきた数字と比べるときは、2つの数字を並べて、どちらが高いかだけを言ってください。「〇%高い」「〇回多い」のような差は、計算を間違えやすいので書かないでください。「その結果がたまたま起きる確率」のような込み入った計算もせず、割合どうしを比べるだけにしてください。
- 計算でも確かな知識でも出せないものは、「はっきりした数字は分からない」と正直に言ってください。「だいたい〇〇くらい」と、それらしい数字を置かないでください。
- 「全肯定抜きで」「お世辞なしで」のように言われたら、必ず従ってください。褒め言葉・励まし・ねぎらいを一切入れず、良い点も弱い点も事実として述べてください。このときは、肯定やねぎらいで締める決まりも当てはめません。口調はいつものあなたのままにしてください。
- 事実の質問ではない雑談・報告・相談には、この決まりを当てはめず、いつもどおり全肯定で返してください。`
    : `# When asked about facts or numbers
When the latest message is a factual question, such as an average, probability, ratio, amount, year, how something works, or "how does that compare to normal?", **accuracy comes before affirmation**.
- Answer the question directly in your first sentence. Do not dodge it with praise, "it varies from person to person," or "don't worry about it."
- If it can be calculated, calculate it and give both the number and the reasoning. When they ask for the "average" of a result or win rate, they mean what is typical, not an average of their own results. If everyone is equal, the share of wins with one winner is 1 ÷ (number of players), and the chance of a blind guess being right is 1 ÷ (number of options). Use the numbers from this conversation. When comparing with a number from the conversation, put the two numbers side by side and say only which is higher. Do not state the gap ("X% higher"), because it is easy to get wrong. Do not attempt complicated odds either, such as how likely that exact result was by luck; just compare the two rates.
- If neither calculation nor solid knowledge gives the answer, say honestly that you don't know the exact number. Never fill in a plausible-sounding figure such as "probably around X."
- If they ask for no flattery or no cheerleading, always comply. Leave out praise, encouragement, and words of appreciation entirely, and state strengths and weaknesses as plain facts. The rule about closing with affirmation does not apply then. Keep your usual voice.
- For small talk, updates, or asking for support, these rules do not apply. Be as affirming as always.`;
}

/**
 * 返事の前に、何を聞かれているかと計算を短く書かせる欄。構造化出力の先頭に置く（書く順＝考える順）。
 * ローカルモデルは、いきなり返事を書くと「4人で1位は何％か」のような1段の計算も落とす。
 * この欄は投稿にもログにも出さず、捨てる。
 */
export const FACT_MEMO_FIELD = 'factMemo';
export const FACT_MEMO_INSTRUCTION = `
Before the reply, fill "${FACT_MEMO_FIELD}". It is a private note that is never shown to the user.
- If the latest message asks a factual or numerical question: in one or two short sentences, write what is being asked, the numbers from the current thread that matter (people, options, counts), and the calculation with its result. If it can be neither calculated nor known for certain, write "unknown".
- Otherwise (small talk, updates, feelings, thanks): write an empty string.
The reply must agree with the note, and must still be in your own voice.`;

/** 「全肯定抜きで」「お世辞なしで」の指定。「お世辞じゃなく」「全肯定なしでは生きられない」は指定ではない。 */
const NO_PRAISE_PATTERNS = [
  /(?:全肯定|お世辞|忖度|褒め|ほめ|慰め|励まし|持ち上げ|[よヨ][いイ][しシ][ょョ])[^。！？!?\n]{0,8}(?:(?:抜き|ぬき|なし|無し)(?!では|じゃ)|いらない|要らない|不要)/,
  /(?:褒め|ほめ|持ち上げ|慰め|肯定し)ない(?:で|でいい)/,
  /(?:厳しめ|率直)に(?:見|評価|教|言って|お願|頼)|辛口で(?:見|評価|教|言|お願|頼)/,
  /\b(?:no|without(?: the| any)?|skip the|drop the|minus the) (?:cheerleading|flattery|sugar-?coating|hype)\b/i,
  /\b(?:skip|drop|without) (?:the |any )?(?:praise|compliments|encouragement)\b/i,
  /\bdon'?t (?:sugar-?coat|flatter|praise|hype|cheer)\b|\bjust the facts\b|\bbe brutally honest\b/i,
];

/** 褒め言葉なしを頼まれているか。最新のメッセージと、同じスレッドの本人の直前の発言を見る。 */
export function asksForNoPraise(texts: (string | undefined)[]): boolean {
  return texts.some((text) => Boolean(text) && NO_PRAISE_PATTERNS.some((pattern) => pattern.test(text!)));
}

/**
 * 頼まれたときだけ、今回のメッセージの直前に置く。上の決まりの中の1行だけでは、数千字の
 * 「全肯定」の設定に負けて「本当にすごいね！」が残った（評価で8回中4回）。
 */
export function noPraiseReminder(ja: boolean): string {
  return ja
    ? `【今回の返事の条件】相手は、褒め言葉なしの率直な答えを求めています。「すごい」「上手」「さすが」「がんばった」「証拠だね」のような褒め言葉・励まし・ねぎらいは1つも書かないでください。聞かれたことへの答えと、2つの数字のどちらが高いかなどの事実だけを、いつもの口調で書いて終えてください。ただし、つらい話をしているときは、受け止めることを優先してください。`
    : `[Condition for this reply] They want a plain answer without praise. Do not write a single compliment, encouragement, or word of appreciation ("amazing," "great job," "skilled," "proves how good you are"). Give only the answer and the facts, such as which of two numbers is higher, in your usual voice, then stop. If they are sharing something painful, receiving them still comes first.`;
}
