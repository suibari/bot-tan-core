/**
 * 絵の出口検査（inspectImage.ts）を、botたんが実際に投稿した絵へまとめて流す。
 *
 * 検査の設問を変えたら必ず流し直すこと。最初の設問は単体テストでは何も問題が無かったのに、
 * 本番の16枚では全部を不合格にした（クレヨン画風の手を毎回「溶けた手」と読んだ）。
 * 合否は目視と突き合わせる。`--save` で画像を out/ へ保存しておくと見比べやすい。
 *
 * 使い方:
 *   pnpm imagegen:inspect-probe                 # 直近16枚
 *   pnpm imagegen:inspect-probe -- --limit=40 --save
 *   pnpm imagegen:inspect-probe -- --cases=cases.json                 # 書かせた文字の検査（#327）
 *   pnpm imagegen:inspect-probe -- --cases=cases.json --check=stray   # 謎の文字の検査（#327）
 *
 * --cases の JSON は `[{ "file": "img/000.jpg", "words": "〜さんへ", "label": "ok" | "broken" }]`。
 * --check=stray では label を "clean"（謎の文字なし）/ "stray"（あり）にし、words は空でもよい。
 * file は JSON からの相対パス。label（目視の正解）があれば誤検出・見逃しを数える。
 * 投稿済みの絵には署名が入っている。本番は署名の前に検査するので、謎の文字を測るときは
 * 署名の範囲を塗ってから流すこと（署名を謎の文字と数えさせないため）。
 * 過去の投稿には書かせた言葉が残っていないので、言葉は本番ログの `[INFO][IMGGEN] ... prompt=` の
 * 引用符の中から拾う。利用者の名前が入るので、cases の JSON はリポジトリに置かないこと。
 *
 * 【前提】OLLAMA_BASE_URL / OLLAMA_MODEL が .env にあること。PDS は公開APIで読むので認証不要。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  inspectGeneratedImage,
  inspectImageText,
  inspectStrayText,
} from "../packages/bot_brain/src/ai/inspectImage.js";

function argValue(name: string): string | undefined {
  return process.argv
    .filter((arg) => arg.startsWith(`--${name}=`))
    .map((arg) => arg.slice(name.length + 3))
    .at(-1);
}

const BOT_DID = process.env.BSKY_DID ?? "did:plc:qcwhrvzx6wmi5hz775uyi6fh";
const COLLECTIONS = ["com.suibari.nagi.post", "app.bsky.feed.post"];
const limit = Number(argValue("limit") ?? 16);
const save = process.argv.includes("--save");
const outDir = path.resolve("out/image-inspection");

async function pdsEndpoint(did: string): Promise<string> {
  const doc = (await (await fetch(`https://plc.directory/${did}`)).json()) as any;
  return doc.service.find((s: any) => s.id === "#atproto_pds").serviceEndpoint;
}

type Target = { uri: string; cid: string; mimeType: string; createdAt: string };

async function recentImages(pds: string): Promise<Target[]> {
  const targets: Target[] = [];
  for (const collection of COLLECTIONS) {
    let cursor = "";
    for (let page = 0; page < 20; page++) {
      const url = `${pds}/xrpc/com.atproto.repo.listRecords?repo=${BOT_DID}&collection=${collection}&limit=100` +
        (cursor ? `&cursor=${cursor}` : "");
      const data = (await (await fetch(url)).json()) as any;
      for (const record of data.records ?? []) {
        const embed = record.value?.embed?.media ?? record.value?.embed;
        for (const image of embed?.images ?? []) {
          const cid = image?.image?.ref?.$link;
          if (cid) targets.push({ uri: record.uri, cid, mimeType: image.image.mimeType, createdAt: record.value.createdAt });
        }
      }
      cursor = data.cursor;
      if (!cursor || targets.length >= limit * 2) break;
    }
  }
  return targets.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

type TextCase = { file: string; words: string; label?: "ok" | "broken" | "clean" | "stray" };

/**
 * 書かせた文字（既定）か謎の文字（stray）の検査だけを流す。腕の検査は既存の経路で測ってあるので混ぜない。
 * 誤検出は正解が ok / clean の絵を落とした数、見逃しは broken / stray の絵を通した数。
 */
async function probeTextCases(casesPath: string, stray: boolean): Promise<void> {
  const cases = JSON.parse(await readFile(casesPath, "utf8")) as TextCase[];
  const base = path.dirname(path.resolve(casesPath));
  const tally = { pass: 0, fail: 0, falseReject: 0, miss: 0, errors: 0 };
  const times: number[] = [];
  for (const [index, item] of cases.entries()) {
    const data = await readFile(path.resolve(base, item.file));
    const started = Date.now();
    const image = { data, mimeType: "image/jpeg", width: 0, height: 0 };
    const result = stray ? await inspectStrayText(image, item.words || undefined) : await inspectImageText(image, item.words);
    const elapsed = Date.now() - started;
    times.push(elapsed);
    if (result.ok) tally.pass++;
    else tally.fail++;
    if (!result.ok && result.inspectionFailed) tally.errors++;
    if ((item.label === "ok" || item.label === "clean") && !result.ok) tally.falseReject++;
    if ((item.label === "broken" || item.label === "stray") && result.ok) tally.miss++;
    const detail = result.ok
      ? `PASS ${JSON.stringify(result.texts ?? [])}`
      : `FAIL ${result.reasons.join(" / ")}`;
    console.log(`${String(index).padStart(3, "0")}\t${item.label ?? "-"}\t${detail}\t${elapsed}ms\t${item.file}`);
  }
  times.sort((a, b) => a - b);
  const labeled = cases.filter((item) => item.label);
  console.log(`\n合格 ${tally.pass} / 不合格 ${tally.fail}（検査の失敗 ${tally.errors}）/ 全 ${cases.length}`);
  if (labeled.length) {
    const ok = labeled.filter((item) => item.label === "ok" || item.label === "clean").length;
    console.log(`誤検出（正しい絵を落とした）${tally.falseReject}/${ok}、見逃し（崩れた絵を通した）${tally.miss}/${labeled.length - ok}`);
  }
  const mean = times.reduce((sum, value) => sum + value, 0) / Math.max(times.length, 1);
  console.log(`時間: 平均 ${Math.round(mean)}ms、中央値 ${times[Math.floor(times.length / 2)] ?? 0}ms、最大 ${times.at(-1) ?? 0}ms`);
}

const casesPath = argValue("cases");
if (casesPath) {
  await probeTextCases(casesPath, argValue("check") === "stray");
  process.exit(0);
}

const pds = await pdsEndpoint(BOT_DID);
const targets = await recentImages(pds);
if (save) await mkdir(outDir, { recursive: true });

let failed = 0;
for (const [index, target] of targets.entries()) {
  const response = await fetch(`${pds}/xrpc/com.atproto.sync.getBlob?did=${BOT_DID}&cid=${target.cid}`);
  const data = Buffer.from(await response.arrayBuffer());
  const name = `${String(index).padStart(2, "0")}-${target.uri.split("/").at(-1)}.jpg`;
  if (save) await writeFile(path.join(outDir, name), data);
  const started = Date.now();
  const result = await inspectGeneratedImage({ data, mimeType: target.mimeType, width: 0, height: 0 });
  if (!result.ok) failed++;
  console.log(
    `${name}\t${result.ok ? "PASS" : `FAIL ${result.reasons.join(" / ")}`}\t${Date.now() - started}ms\t${target.uri}`,
  );
}
console.log(`\n${failed}/${targets.length} を不合格にした。`);
// bot-brain の観測処理が DB 接続を握ったままになるので明示的に抜ける。
process.exit(0);
