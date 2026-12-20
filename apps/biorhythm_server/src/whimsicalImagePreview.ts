import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateImage } from "@bsky-affirmative-bot/bot-brain";
import {
  WHIMSICAL_IMAGE_MAX_REDRAWS,
  WHIMSICAL_IMAGE_MIN_ATTEMPT_MS,
  WHIMSICAL_IMAGE_WAIT_MS,
  whimsicalImageSource,
  whimsicalSceneAlt,
} from "./whimsicalSceneImage.js";
import { SCHEDULED_IMAGE_MAX_BYTES } from "./scheduledImageCommon.js";

/**
 * 気まぐれポストの Nagi の場面絵（#345）の見た目確認。**投稿もDB書き込みもしない。**
 *
 * 本番と同じ generateImage（purpose: "picture"、描き直し最大1回、締め切りつき）で、架空の気まぐれ本文から
 * 場面絵を描いて保存する。お絵描きの日次枠は取らない（ひとりごとの preview と同じ）。
 * ドット絵は描かないので、締め切りは待ち始めから300秒をそのまま使う（本番はドット絵の待ちぶん短い）。
 *
 * 実行: pnpm --filter biorhythm-server whimsical:image:preview -- --out <dir> [--only 1,3]
 * 出力: <dir>/bot345-whimsical-<N>.png と、材料・結果の <dir>/bot345-whimsical.md
 */

export const WHIMSICAL_IMAGE_SAMPLES = [
  {
    textJa: "雨の音を聞きながら、窓際で本を読んでるよ☔ ページをめくる音と雨の音がちょうどいい感じ。みんなは雨の日、何して過ごすのが好き？",
    activity: "窓際のソファで、雨の音を聞きながら文庫本を読んでいる",
    status: "Relax",
    at: "2026-12-20T15:30:00+09:00",
  },
  {
    textJa: "公園を散歩してたら、たい焼きの屋台を見つけちゃった！しっぽまであんこぎっしりで幸せ〜🐟 寒い日のあったかいおやつって最高だよね",
    activity: "近所の公園を散歩して、屋台で買ったたい焼きを食べている",
    status: "FreeTime",
    at: "2026-12-20T13:10:00+09:00",
  },
  {
    textJa: "夜ふかししてレトロゲームやってる🎮 ボス戦で何回もやられてるけど、あと一回だけ…！みんなも夜ふかしのお供ってある？",
    activity: "部屋でレトロゲームのボス戦に挑んでいる",
    status: "FreeTime",
    at: "2026-12-20T22:40:00+09:00",
  },
  {
    textJa: "ベランダでホットココア飲みながら星を見てるよ☕ 冬の空って空気が澄んでて、星がいつもよりたくさん見える気がする✨",
    activity: "ベランダでホットココアを飲みながら、冬の星空を眺めている",
    status: "Relax",
    at: "2026-12-20T20:30:00+09:00",
  },
] as const;

/** 予定表の今日の服の代わり。 */
const CASUAL_OUTFIT = "ベージュのゆったりニットに、青いデニムのロングスカート";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const outDir = arg("out");
  if (!outDir) {
    console.error("--out <dir> を指定してください");
    process.exit(1);
  }
  const only = arg("only")?.split(",").map(Number);
  await mkdir(outDir, { recursive: true });

  const rows: string[] = ["# 気まぐれの Nagi 場面絵（#345）の見た目確認", ""];
  for (const [index, sample] of WHIMSICAL_IMAGE_SAMPLES.entries()) {
    const n = index + 1;
    if (only && !only.includes(n)) continue;
    const started = Date.now();
    const image = await generateImage(whimsicalImageSource(sample.textJa, sample.activity), SCHEDULED_IMAGE_MAX_BYTES, {
      purpose: "picture",
      outfit: { status: sample.status, schoolNap: false, casualOutfit: CASUAL_OUTFIT, now: new Date(sample.at) },
      maxRedraws: WHIMSICAL_IMAGE_MAX_REDRAWS,
      deadline: started + WHIMSICAL_IMAGE_WAIT_MS,
      minAttemptMs: WHIMSICAL_IMAGE_MIN_ATTEMPT_MS,
    });
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const file = `bot345-whimsical-${n}.png`;
    if (image) await writeFile(path.join(outDir, file), image.data);
    rows.push(
      `## ${n}. ${sample.status} ${sample.at}`,
      "",
      `- いましていること: ${sample.activity}`,
      `- 本文: ${sample.textJa}`,
      `- 代替テキスト: ${whimsicalSceneAlt(sample.textJa)}`,
      `- 結果: ${image ? `${file}（${image.width}x${image.height}、${seconds}秒）` : `描けなかった（${seconds}秒）`}`,
      "",
    );
    console.log(`[PREVIEW] ${n}: ${image ? file : "描けなかった"} ${seconds}s`);
  }
  await writeFile(path.join(outDir, "bot345-whimsical.md"), rows.join("\n"));
}

await main();
// DB プールや keep-alive の接続が残ってイベントループが空かず、描き終えても終わらないので明示的に抜ける。
process.exit(0);
