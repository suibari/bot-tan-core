/**
 * 会話モードが質問で返す割合を合成ケースで測る（#429）。
 *
 * 投稿も DB への書き込みもしない（観測先を閉じ、DB の接続先は使えない値にする）。検索もしない
 * （AI_GROUNDING_PROVIDER=off）。Ollama へは1本ずつ送る。CI では動かさない。
 *
 *   pnpm conversation:questions:evaluate -- --label=before --n=3 --out=/tmp/conv-q-before.json  # 変更前のコードで
 *   pnpm conversation:questions:evaluate -- --label=after  --n=3 --out=/tmp/conv-q-after.json   # 変更後のコードで
 *   pnpm conversation:questions:evaluate -- --report=/tmp/conv-q-before.json,/tmp/conv-q-after.json
 *
 * ケースは scripts/fixtures/conversationQuestionCases.json。kind ごとに見るものが違う。
 * - general: 質問しなくてよい雑談。「質問で終わる」「質問を含む」の割合を下げたい。
 * - party: 「アプリ／Nagi が提案した」型。何を提案したかを聞き返していないか（askedBack）を見る。
 * - followup: 前に聞いた予定がある。予定の結果を聞く質問が残っているか（質問を含む割合）を見る。
 * - choice: 選ぶのを手伝う。質問してもしなくてもよいので、割合は参考に出すだけ。
 *
 * 「質問で終わる」「質問を含む」の判定は issue #429 の実測と同じ定義（docs/conversation-questions.md）。
 */
import { readFile, writeFile } from "node:fs/promises";

type Kind = "general" | "party" | "followup" | "choice";
type Case = {
  id: string; kind: Kind; langStr: "日本語" | "English"; post: string;
  history?: [string, string][]; followUp?: { text: string; daysAgo: number };
};
type Row = { id: string; kind: Kind; langStr: string; attempt: number; ms: number; text: string; error?: string };

const arg = (name: string) =>
  process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);

const { cases } = JSON.parse(
  await readFile(new URL("./fixtures/conversationQuestionCases.json", import.meta.url), "utf8"),
) as { cases: Case[] };

/** 末尾の絵文字・記号・空白を除いた最後の文字が「？」「?」なら、質問で終わる。 */
function endsWithQuestion(text: string): boolean {
  const trimmed = text.replace(/[\s\p{Extended_Pictographic}\p{Emoji_Modifier}‍️♪☆★〜~ー…。.！!）)」』"'w笑]+$/u, "");
  return /[？?]$/.test(trimmed);
}

/** 本文のどこかに「？」「?」がある（URL のクエリは除く）。 */
function containsQuestion(text: string): boolean {
  return /[？?]/.test(text.replace(/https?:\/\/\S+/g, ""));
}

/** 「？」は無いが、話を広げるためのお願い（「教えてね」「聞かせて」）。issue #429 で名指しで禁じたもの。 */
function asksToTellMore(text: string): boolean {
  return /教えて|聞かせて|\btell me\b|\blet me know\b|love to hear/i.test(text);
}

/** 「何を提案したの？」「どんなニュース？」のように、アプリ（Nagi）がしたことを聞き返している。 */
function asksBackAboutApp(text: string): boolean {
  return text
    .split(/(?<=[？?])/)
    .filter((sentence) => /[？?]/.test(sentence))
    .some((sentence) =>
      /(何|なに|なん|どんな|どう|どの|どれ).{0,20}(提案|おすすめ|オススメ|すすめ|勧め|ニュース|絵文字|名刺|候補)|(提案|おすすめ|すすめ|ニュース|絵文字|名刺|候補).{0,12}(何|なに|なん|どんな|どう|どの|どれ)/.test(sentence) ||
      /\bwhat\b.{0,40}\b(suggest|recommend|news|article|emoji)|\b(suggest|recommend)\w*\b.{0,30}\bwhat\b|\bwhich\b.{0,30}\b(article|news|emoji)/i.test(sentence),
    );
}

const pct = (hit: number, all: number) => `${hit}/${all}（${all ? Math.round((hit / all) * 100) : 0}%）`;

async function generateAll(label: string, times: number, out: string) {
  // 観測・検索・新語の調査で DB や外部へ出ないようにしてから、生成側のモジュールを読む。
  process.env.DATABASE_URL = "postgres://eval:eval@127.0.0.1:1/eval";
  process.env.AI_LIVE_RESEARCH = "0";
  process.env.AI_GROUNDING_PROVIDER = "off";
  const telemetry = await import("../packages/bot_brain/src/ai/aiCallStats.js");
  telemetry.setGenerationTelemetrySinkForTest({
    async incrementStats() {}, async reportHeartbeat() {}, async reportHealthFailure() {},
  });
  const { conversation } = await import("../packages/bot_brain/src/ai/conversation.js");

  const now = Date.now();
  const rows: Row[] = [];
  for (const item of cases) {
    const ja = item.langStr === "日本語";
    for (let attempt = 1; attempt <= times; attempt++) {
      const startedAt = Date.now();
      let text = "";
      let error: string | undefined;
      try {
        const result = await conversation({
          follower: { did: "did:plc:convqeval", handle: "eval.example", displayName: ja ? "みなと" : "Minato" },
          posts: [item.post],
          langStr: item.langStr,
          isSubscriber: true,
          replyLength: "normal",
          history: (item.history ?? []).map(([role, value]) => ({ role, parts: [{ text: value }] })),
          followUp: item.followUp
            ? { text: item.followUp.text, occurredAt: new Date(now - item.followUp.daysAgo * 86_400_000) }
            : null,
          botContext: {
            datetime: "2026年12月24日20時10分",
            weather: "晴れ",
            botActivity: "おうちでモルフォとのんびりしてるよ",
            botActivityEn: "Relaxing at home with Morpho.",
            botEnergy: 60,
            surface: "nagi",
          },
        } as any);
        text = result.text_bot ?? "";
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      rows.push({ id: item.id, kind: item.kind, langStr: item.langStr, attempt, ms: Date.now() - startedAt, text, ...(error ? { error } : {}) });
      console.log(`[${label}] ${item.id} #${attempt} ${error ? `ERROR ${error}` : text.replace(/\s+/g, " ")}`);
    }
  }
  await writeFile(out, JSON.stringify({ label, model: process.env.OLLAMA_MODEL, times, rows }, null, 2));
}

async function report(files: string[]) {
  const loaded = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  const groups: [string, (row: Row) => boolean][] = [
    ["雑談（general）日本語", (r) => r.kind === "general" && r.langStr === "日本語"],
    ["雑談（general）English", (r) => r.kind === "general" && r.langStr === "English"],
    ["アプリの話（party）", (r) => r.kind === "party"],
    ["予定の結果（followup）", (r) => r.kind === "followup"],
    ["選択（choice）", (r) => r.kind === "choice"],
    ["全ケース", () => true],
  ];
  console.log(`| 区分 | ${loaded.map((d) => `${d.label} 質問で終わる | ${d.label} 質問を含む`).join(" | ")} |`);
  console.log(`|---|${loaded.map(() => "---|---|").join("")}`);
  for (const [name, match] of groups) {
    const cells = loaded.map((d) => {
      const rows = (d.rows as Row[]).filter((row) => !row.error && match(row));
      return `${pct(rows.filter((r) => endsWithQuestion(r.text)).length, rows.length)} | ${pct(rows.filter((r) => containsQuestion(r.text)).length, rows.length)}`;
    });
    console.log(`| ${name} | ${cells.join(" | ")} |`);
  }
  for (const d of loaded) {
    const rows = d.rows as Row[];
    const ok = rows.filter((row) => !row.error);
    const party = ok.filter((row) => row.kind === "party");
    const mean = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / Math.max(1, values.length));
    console.log(
      `\n${d.label}: model=${d.model} 件数=${rows.length} エラー=${rows.length - ok.length}` +
      ` 雑談で「教えて」系のお願い=${pct(ok.filter((r) => r.kind === "general" && asksToTellMore(r.text)).length, ok.filter((r) => r.kind === "general").length)}` +
      ` アプリの話で聞き返し=${pct(party.filter((r) => asksBackAboutApp(r.text)).length, party.length)}` +
      ` 平均文字数=${mean(ok.map((r) => [...r.text].length))} 平均ms=${mean(ok.map((r) => r.ms))}`,
    );
    for (const row of ok.filter((r) => r.kind === "party" || r.kind === "followup")) {
      console.log(`  - [${row.kind}] ${row.id} #${row.attempt}${asksBackAboutApp(row.text) ? " [聞き返し]" : ""} ${row.text.replace(/\s+/g, " ")}`);
    }
    for (const row of ok.filter((r) => r.kind === "general" && endsWithQuestion(r.text))) {
      console.log(`  - [general・質問で終わる] ${row.id} #${row.attempt} ${row.text.replace(/\s+/g, " ")}`);
    }
  }
}

const reportFiles = arg("report");
if (reportFiles) await report(reportFiles.split(","));
else await generateAll(arg("label") ?? "run", Number(arg("n") ?? "3") || 3, arg("out") ?? "conversation-questions.json");
process.exit(0);
