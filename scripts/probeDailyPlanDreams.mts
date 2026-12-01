/**
 * 日次予定表を本番と同じプロンプト・モデルで何回か作り、Sleep（夢）の予定だけを集計する。
 *
 * 「作品名に関係なく夢にロボットが出る」偏りの確認用。夢の手本を直したら、これを
 * 修正前と修正後で回して比べる。予定表の保存・使用済みの印・AI 呼び出しの計上はしない。
 *
 * 使い方:
 *   pnpm exec tsx --env-file=.env scripts/probeDailyPlanDreams.mts -- --works=works.json
 *   --works=<path>  話題作の一覧。本番の bot_state `seasonal_works_v1` の値をそのまま置ける
 *                   （{ works: [...] } でも配列でもよい）。lastUsedAt は外して渡す。
 *   --n=8           生成回数（既定 8）
 *   --out=<path>    夢の予定を JSON で保存する先（任意）
 *
 * 【前提】本番と同じく AI_TEXT_PROVIDER=ollama（未設定でも ollama）で、OLLAMA_BASE_URL の
 * Ollama が使えること。予定表は aiRoutes.ts 上 flash-standard だが、本番は Gemini を使わない。
 * Ollama はほかのアプリと共用なので、生成は1本ずつ順に回す（並列にするとタイムアウトする）。
 */
import { readFile, writeFile } from "node:fs/promises";

// dailyPlan.ts が読むのはビルド済みの bot-brain なので、計上の差し替えも同じ実体へ当てる。
import { setGenerationTelemetrySinkForTest } from "../apps/biorhythm_server/node_modules/@bsky-affirmative-bot/bot-brain/dist/ai/aiCallStats.js";
import {
  buildDailyPlanPrompt,
  dailyPlanEventSamples,
  generateDailyPlan,
  selectDailyCompanion,
  selectDailyOutingPlaces,
} from "../apps/biorhythm_server/src/dailyPlan.js";
import { buildSeasonalWorksSection, type SeasonalWork } from "../apps/biorhythm_server/src/seasonalWorks.js";

/** 夢の中身がロボットに寄ったかの目安。 */
const ROBOT_PATTERN = /ロボ|メカ|機体|操縦|パイロット|コックピット|ロボット/;

/**
 * 作品名を差し替えれば別の作品でも通じる、型どおりの夢（単調さの目安）。
 * 2026-11-30 に一度置いた完成文の手本（「世界に迷い込む夢」など）と、手本なしでも出がちな形。
 */
const TEMPLATE_PATTERN = /世界に迷い込む|世界に入り込む|一緒に過ごす夢|続きを遊び続ける|流れる舞台に立つ|事件を自分が追う|が動き出す夢|』の夢を見る|』の夢$/;

/** 作品名と前置きを外した夢の言い回し。複数回出たものを「使い回し」として数える。 */
function phrasing(text: string): string {
  return text
    .replace(/[『「][^』」]*[』」]/g, "◯")
    .replace(/^深い眠りの中で、/, "")
    .replace(/を見る$/, "");
}

function argValue(name: string): string | undefined {
  return process.argv
    .filter((arg) => arg.startsWith(`--${name}=`))
    .map((arg) => arg.slice(name.length + 3))
    .at(-1);
}

async function loadWorks(file: string): Promise<SeasonalWork[]> {
  let raw: unknown = JSON.parse(await readFile(file, "utf8"));
  if (typeof raw === "string") raw = JSON.parse(raw);
  const list = Array.isArray(raw) ? raw : (raw as { works?: unknown[] }).works ?? [];
  // 直近使用の回避リストが混ざると候補が実質減るので、偏りの比較では外す。
  return (list as SeasonalWork[]).map(({ kind, title }) => ({ kind, title }) as SeasonalWork);
}

async function main() {
  setGenerationTelemetrySinkForTest({
    async incrementStats() {},
    async reportHeartbeat() {},
    async reportHealthFailure() {},
  });

  const worksFile = argValue("works");
  if (!worksFile) throw new Error("--works=<path> を指定してください");
  const works = await loadWorks(worksFile);
  const count = Math.max(1, Number(argValue("n") ?? 8) || 8);
  const botDate = "2026-12-01"; // 平日
  // 本番（manager.ts）と同じ参考例。
  const eventSamples = dailyPlanEventSamples(false);

  console.log(`works: ${works.map((work) => work.title).join(" / ")}`);
  const runs: (string[] | undefined)[] = [];
  for (let index = 0; index < count; index++) {
    runs.push(await (async () => {
      const prompt = buildDailyPlanPrompt({
        botDate,
        isWeekend: false,
        companion: selectDailyCompanion(botDate),
        outingPlaces: selectDailyOutingPlaces(),
        whatDay: [],
        eventSamples,
        worksSection: buildSeasonalWorksSection(works),
      });
      try {
        const plan = await generateDailyPlan(prompt, botDate);
        return (plan?.events ?? [])
          .filter((event) => event.status === "Sleep")
          .map((event) => event.activity);
      } catch (error) {
        console.error(`[run ${index + 1}] failed:`, error);
        return undefined;
      }
    })());
    console.log(`[${index + 1}/${count}] done`);
  }

  const dreams = runs.flatMap((run) => run ?? []);
  const robot = dreams.filter((text) => ROBOT_PATTERN.test(text));
  const template = dreams.filter((text) => TEMPLATE_PATTERN.test(text));
  const phraseCounts = new Map<string, number>();
  for (const text of dreams) phraseCounts.set(phrasing(text), (phraseCounts.get(phrasing(text)) ?? 0) + 1);
  const reused = dreams.filter((text) => (phraseCounts.get(phrasing(text)) ?? 0) >= 2);
  // Sleep なのに夢になっていない予定（「寝る前に日記を書く」など）。
  const notDream = dreams.filter((text) => !text.includes("夢"));
  const percent = (part: number) => (dreams.length ? Math.round((part / dreams.length) * 100) : 0);
  runs.forEach((run, index) => {
    console.log(`\n--- run ${index + 1} ---`);
    for (const text of run ?? ["(失敗)"]) {
      const mark = !text.includes("夢") ? "💤" : ROBOT_PATTERN.test(text) ? "🤖" : TEMPLATE_PATTERN.test(text) ? "📋" : "  ";
      console.log(`${mark} ${text}`);
    }
  });
  console.log(
    `\n成功 ${runs.filter(Boolean).length}/${count} 回・夢 ${dreams.length} 件・` +
      `ロボット系 ${robot.length} 件（${percent(robot.length)}%）・` +
      `型どおり ${template.length} 件（${percent(template.length)}%）・` +
      `言い回しの使い回し ${reused.length} 件（${percent(reused.length)}%）・` +
      `夢になっていない ${notDream.length} 件（${percent(notDream.length)}%）`,
  );
  const top = [...phraseCounts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  for (const [phrase, n] of top) console.log(`  ${n}× ${phrase}`);

  const out = argValue("out");
  if (out) await writeFile(out, JSON.stringify({ works, runs }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());
