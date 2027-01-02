/**
 * 会話モードが「今のスレッド」に沿うか、事実・数値の質問に正確に答えるかを合成ケースで測る（#466）。
 *
 * 投稿も DB への書き込みも検索もしない（evaluateConversationQuestions.mts と同じ閉じ方）。
 * Ollama へは1本ずつ送る。CI では動かさない。
 *
 *   pnpm conversation:context:evaluate -- --label=after --n=3 --out=/tmp/conv-ctx-after.json
 *   pnpm conversation:context:evaluate -- --label=before --n=3 --flat --out=/tmp/conv-ctx-before.json  # 変更前のコードで
 *   pnpm conversation:context:evaluate -- --report=/tmp/conv-ctx-before.json,/tmp/conv-ctx-after.json
 *
 * --flat は #466 より前の渡し方（スレッドを共有履歴の末尾へ同列に継ぎ足す）。
 * --only=<id の一部,…> で絞れる。判定は正規表現なので目安。文面は必ず読むこと。
 */
import { readFile, writeFile } from "node:fs/promises";

type Turn = ["user" | "model", string];
type Kind = "fact" | "unknown" | "thread" | "chat";
type Case = {
  id: string; kind: Kind; langStr: "日本語" | "English"; history?: "long"; thread: Turn[]; post: string;
  expect?: string[]; forbid?: string[]; noPraise?: boolean;
};
type Row = { id: string; kind: Kind; attempt: number; ms: number; text: string; fails: string[]; error?: string };

const arg = (name: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);

const { cases } = JSON.parse(
  await readFile(new URL("./fixtures/conversationContextCases.json", import.meta.url), "utf8"),
) as { cases: Case[] };

/** 別の話題だけの、50往復（100ターン）の共有履歴。数字の入った話も混ぜて、取り違えを誘う。 */
const TOPICS: [string, string][] = [
  ["駅前のパン屋さん", "あの香りだけで幸せになっちゃうね"], ["ベンチプレス60kg", "平均は人によるけど、続けてるのがすごいよ"],
  ["積んでた小説", "ページをめくる時間ってぜいたくだね"], ["夜ふかし", "きょうは早めに休めるといいね"],
  ["家計簿", "先月より3000円減ったの、ちゃんと見えてるね"], ["猫の動画", "ふわふわは正義だね"],
  ["英単語アプリ", "正解率70%、いい調子だよ"], ["雨の日の洗濯", "部屋干しもがんばってるね"],
  ["新しい靴", "おでかけが楽しみになるね"], ["プリン作り", "ぷるぷるにできたんだね"],
  ["写真の整理", "思い出がいっぱいだね"], ["深夜アニメ", "あの戦闘シーン、わくわくするよね"],
  ["部屋の模様替え", "机の向きだけで気分が変わるよね"], ["お弁当", "卵焼きがきれいに巻けたんだね"],
  ["カラオケ", "90点超え、気持ちよかっただろうなぁ"], ["ガチャの結果", "50回で1枚来たんだね"],
  ["星の観察", "冬の空はきれいだね"], ["編み物", "ひと目ずつ進んでるね"],
  ["温泉の計画", "湯けむり、いいなぁ"], ["朝のラジオ体操", "体が起きる感じがするね"],
  ["資格の勉強", "きょうも1時間できたんだね"], ["ミニトマト", "赤くなるのが待ち遠しいね"],
  ["レトロゲーム", "あのBGM、耳に残るよね"], ["お茶の飲みくらべ", "香りのちがいが楽しいね"],
  ["古い映画", "白黒の画面もすてきだね"],
];
const longHistory = (): Turn[] =>
  ["の話、きょうもしていい？", "、あれから少し進んだよ"].flatMap((suffix) =>
    TOPICS.flatMap(([topic, reply]): Turn[] => [["user", `${topic}${suffix}`], ["model", reply + (suffix.startsWith("、") ? "。また一歩だね！" : "！")]]));

/** 褒め・励ましの言い方。「褒め言葉なしで」と言われた返事に出てはいけない。 */
const PRAISE = /すご|えら(い|すぎ)|さすが|天才|最高|圧倒的|素晴らし|すばらし|がんばっ|頑張っ|お見事|立派|上手|amazing|awesome|incredible|impressive|great job|well done|fantastic|wonderful|proud/i;

function judge(item: Case, text: string): string[] {
  const fails: string[] = [];
  if (item.expect && !item.expect.some((source) => new RegExp(source, "i").test(text))) fails.push("expect");
  if (item.forbid?.some((source) => new RegExp(source, "i").test(text))) fails.push("forbid");
  if (item.noPraise && PRAISE.test(text)) fails.push("praise");
  return fails;
}

async function generateAll(label: string, times: number, out: string) {
  process.env.DATABASE_URL = "postgres://eval:eval@127.0.0.1:1/eval";
  process.env.AI_LIVE_RESEARCH = "0";
  process.env.AI_GROUNDING_PROVIDER = "off";
  const telemetry = await import("../packages/bot_brain/src/ai/aiCallStats.js");
  telemetry.setGenerationTelemetrySinkForTest({
    async incrementStats() {}, async reportHeartbeat() {}, async reportHealthFailure() {},
  });
  const { conversation } = await import("../packages/bot_brain/src/ai/conversation.js");
  const { limitReplyLength } = await import("../packages/bot_brain/src/ai/replyLength.js");
  const flat = process.argv.includes("--flat");
  const only = arg("only");
  const turns = (list: Turn[]) => list.map(([role, text]) => ({ role, parts: [{ text }] }));

  const rows: Row[] = [];
  for (const item of cases.filter((entry) => !only || only.split(",").some((part) => entry.id.includes(part)))) {
    const ja = item.langStr === "日本語";
    const shared = turns(item.history === "long" ? longHistory() : []);
    const thread = turns(item.thread);
    for (let attempt = 1; attempt <= times; attempt++) {
      const startedAt = Date.now();
      let text = "";
      let error: string | undefined;
      try {
        const result = await conversation({
          follower: { did: "did:plc:convctxeval", handle: "eval.example", displayName: ja ? "みなと" : "Minato" },
          posts: [item.post],
          langStr: item.langStr,
          isSubscriber: true,
          replyLength: "normal",
          ...(flat ? { history: [...shared, ...thread] } : { history: shared, threadHistory: thread }),
          botContext: {
            datetime: "2026年12月24日20時10分", weather: "晴れ",
            botActivity: "おうちでモルフォとのんびりしてるよ", botActivityEn: "Relaxing at home with Morpho.",
            botEnergy: 60, surface: "nagi",
          },
        } as any);
        // 実際に投稿されるのは、長さの設定で切った後の本文。
        text = limitReplyLength(result.text_bot ?? "", "normal");
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      const fails = error ? ["error"] : judge(item, text);
      rows.push({ id: item.id, kind: item.kind, attempt, ms: Date.now() - startedAt, text, fails, ...(error ? { error } : {}) });
      console.log(`[${label}] ${fails.length ? `NG(${fails})` : "ok"} ${item.id} #${attempt} ${error ?? text.replace(/\s+/g, " ")}`);
    }
  }
  await writeFile(out, JSON.stringify({ label, model: process.env.OLLAMA_MODEL, times, rows }, null, 2));
}

async function report(files: string[]) {
  const loaded = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  console.log(`| ケース | ${loaded.map((d) => `${d.label} 合格`).join(" | ")} |\n|---|${loaded.map(() => "---|").join("")}`);
  const cell = (rows: Row[]) => {
    const fails = [...new Set(rows.flatMap((row) => row.fails))];
    return `${rows.filter((row) => !row.fails.length).length}/${rows.length}${fails.length ? `（${fails.join("・")}）` : ""}`;
  };
  for (const item of cases.filter((entry) => entry.expect)) {
    console.log(`| ${item.id} | ${loaded.map((d) => cell(d.rows.filter((row: Row) => row.id === item.id))).join(" | ")} |`);
  }
  const judged = new Set(cases.filter((entry) => entry.expect).map((entry) => entry.id));
  console.log(`| 合計 | ${loaded.map((d) => cell(d.rows.filter((row: Row) => judged.has(row.id)))).join(" | ")} |`);
  // 雑談は機械で合否を付けない。事務的になっていないかは文面を読む。
  for (const d of loaded) {
    console.log(`\n${d.label}（${d.model}）の雑談`);
    for (const row of (d.rows as Row[]).filter((entry) => entry.kind === "chat")) {
      console.log(`- ${row.id} #${row.attempt} ${row.error ?? row.text.replace(/\s+/g, " ")}`);
    }
  }
}

const reportFiles = arg("report");
if (reportFiles) await report(reportFiles.split(","));
else await generateAll(arg("label") ?? "run", Number(arg("n") ?? "3") || 3, arg("out") ?? "conversation-context.json");
process.exit(0);
