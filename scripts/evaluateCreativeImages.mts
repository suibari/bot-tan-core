/**
 * 画像付き投稿が創作物かどうかの見分け方の評価（#423 の追加評価）。実装ではなく評価。
 *
 * 段階は extract → label → run → report の順にしか進めない（state.json で強制）。
 * 判定の規則（scripts/creativeImages/core.mts）は**ラベルの前に固定**し、ラベル時のハッシュと run 時のハッシュが
 * 違えば run を拒否する。ラベルを見てから規則の語を足すと、精度が見かけだけ上がるため。
 *
 *   # 1. 本番 DB から、閲覧者本人とそのホームの人の画像付き投稿を読み取り専用で書き出し、blob を公開 getBlob で取る
 *   HOME_DIGEST_DATABASE_URL=... HOME_DIGEST_ALLOWED_VIEWERS=did:plc:... NAGI_BOT_DID=... \
 *     pnpm creative-images:evaluate -- extract --viewer=did:plc:...
 *   # 2. ラベル用の一覧（縮小画像を並べたシートと本文の一覧）を作り、ラベルを JSON で渡す
 *   pnpm creative-images:evaluate -- sheets
 *   pnpm creative-images:evaluate -- label --from-file=labels.input.json --source=claude
 *   # 3. 判定を回す（R1/R2/R3 は即時、V/M は Ollama へ1本ずつ）
 *   pnpm creative-images:evaluate -- run [--methods=V,M] [--resume]
 *   # 4. 集計。summary.json は集計値だけ。report.md は本人確認用（外へ出さない）
 *   pnpm creative-images:evaluate -- report
 *   # 5. ホーム要約の評価（方式 G/H）へ判定結果を渡す
 *   pnpm creative-images:evaluate -- export --digest-dir=... --method=M
 *
 * 書き出し先は `--dir`（既定 ~/.local/share/bot-tan-eval/creative-images-423）。リポジトリの中は拒否する。
 * 画像をモデルへ送るときは prepareModelImages を通す（AGENTS.md「画像の実効解像度」）。シートを作るときも
 * decodeImageSafely を通す（壊れた入力で loadImage が固まる・落ちるため）。
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CREATIVE_CATEGORIES,
  MULTI_SCHEMA,
  VISION_SCHEMA,
  altText,
  assertCreativeStage,
  buildVisionRequestBody,
  confusion,
  inspectExif,
  multimodalPrompt,
  parseCategory,
  phoneAspect,
  r1,
  r2,
  r3,
  visionPrompt,
  type BlobMeta,
  type Category,
  type CreativeLabel,
  type CreativeLabelFile,
  type CreativeStage,
  type ImagePost,
} from "./creativeImages/core.mts";
import { imagePostsQuery, pausesTableQuery, setPausesTable, viewerQueries, type Query } from "./homeDigest/extract.mts";
import { assertNoDateParams, assertOutsideRepo } from "./evaluateHomeDigest.mts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE_FILE = path.join(REPO_ROOT, "scripts/creativeImages/core.mts");
const argv = process.argv.slice(2);
const command = argv.find((item) => !item.startsWith("--"));
const option = (name: string) => argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = (name: string) => argv.includes(`--${name}`);

export const DEFAULT_CREATIVE_DIR = path.join(os.homedir(), ".local/share/bot-tan-eval/creative-images-423");
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

type State = { stage: CreativeStage; dataSha: string; labelsSha?: string; rulesSha?: string; history: { stage: CreativeStage; at: string }[] };
type Data = { version: 1; viewerDid: string; extractedAt: string; posts: ImagePost[] };
type ModelResult = { category?: Category; ownCreativeWork?: boolean; ms: number; promptTokens: number; error?: string };
type Runs = { model: string; V: Record<string, ModelResult>; M: Record<string, ModelResult> };

async function writePrivate(file: string, content: string | Buffer) {
  const temp = `${file}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}
const readJson = async <T,>(file: string): Promise<T> => JSON.parse(await readFile(file, "utf8")) as T;
const loadState = async (dir: string) => (existsSync(path.join(dir, "state.json")) ? readJson<State>(path.join(dir, "state.json")) : undefined);
const saveState = (dir: string, state: State) => writePrivate(path.join(dir, "state.json"), JSON.stringify(state, null, 2));
async function verified<T>(dir: string, name: string, expected: string | undefined): Promise<T> {
  const text = await readFile(path.join(dir, `${name}.json`), "utf8");
  if (!expected || sha(text) !== expected) throw new Error(`${name}.json が記録と一致しません。`);
  return JSON.parse(text) as T;
}
const advance = (state: State, stage: CreativeStage): State => ({ ...state, stage, history: [...state.history, { stage, at: new Date().toISOString() }] });

// ---------------------------------------------------------------------------
// extract
// ---------------------------------------------------------------------------

async function extract(dir: string) {
  const viewerDid = option("viewer");
  const url = process.env.HOME_DIGEST_DATABASE_URL;
  const botDid = process.env.NAGI_BOT_DID;
  if (!viewerDid || !url || !botDid) throw new Error("--viewer と HOME_DIGEST_DATABASE_URL、NAGI_BOT_DID が要ります。");
  const allowed = (process.env.HOME_DIGEST_ALLOWED_VIEWERS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!allowed.includes(viewerDid)) throw new Error("この閲覧者は HOME_DIGEST_ALLOWED_VIEWERS にありません。");
  const state = await loadState(dir);
  if (state && !flag("force")) throw new Error(`すでに ${state.stage} まで進んでいます。やり直すなら --force。`);

  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { max: 1, connection: { default_transaction_read_only: "on", application_name: "creative-images-eval-423" } as any });
  let rows: { post: ImagePost; pdsUrl: string }[];
  try {
    rows = await sql.begin("read only", async (tx) => {
      const run = async (query: Query) => {
        assertNoDateParams(query);
        return (await tx.unsafe(query.text, query.params as any[])) as any[];
      };
      if ((await tx.unsafe("show transaction_read_only"))[0]?.transaction_read_only !== "on") throw new Error("読み取り専用になっていません。");
      setPausesTable(Boolean((await run(pausesTableQuery))[0]?.exists));
      const [viewerQ, membersQ, mutesQ] = viewerQueries(viewerDid);
      if (!(await run(viewerQ))[0]?.registered) throw new Error("閲覧者が Nagi に登録されていません。");
      const members = (await run(membersQ)).map((row) => row.did as string).filter((did) => did !== viewerDid && did !== botDid);
      const mutes = await run(mutesQ);
      const of = (type: string) => mutes.filter((row) => row.subject_type === type).map((row) => row.subject as string);
      const found = await run(imagePostsQuery({ viewerDid, botDid, members, mutedActors: of("actor"), mutedTags: of("tag"), hiddenPosts: of("post") }));
      return found.map((row, index) => ({
        pdsUrl: row.pds_url as string,
        post: {
          id: index + 1,
          uri: row.uri,
          did: row.did,
          own: row.did === viewerDid,
          text: row.text ?? "",
          tags: row.tags ?? [],
          createdAt: new Date(row.record_created_at).toISOString(),
          replyToOther: Boolean(row.reply_parent_uri) && !String(row.reply_parent_uri).startsWith(`at://${row.did}/`),
          images: (row.embed_images as any[])
            .map((image) => ({
              cid: image?.image?.ref?.$link ?? image?.image?.cid ?? "",
              mime: image?.image?.mimeType ?? "",
              alt: typeof image?.alt === "string" ? image.alt : "",
              width: image?.aspectRatio?.width,
              height: image?.aspectRatio?.height,
              size: image?.image?.size,
            }))
            .filter((image) => image.cid),
        },
      }));
    });
  } finally {
    await sql.end({ timeout: 5 });
  }

  await mkdir(path.join(dir, "blobs"), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const metas: Record<string, BlobMeta> = existsSync(path.join(dir, "blobs.json")) ? await readJson(path.join(dir, "blobs.json")) : {};
  const jobs = rows.flatMap(({ post, pdsUrl }) => post.images.map((image) => ({ did: post.did, pdsUrl, cid: image.cid })));
  let fetched = 0;
  // PDS へは3本までの並列で、公開の getBlob だけを叩く。
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const file = path.join(dir, "blobs", job.cid);
        if (metas[job.cid]?.ok && existsSync(file)) continue;
        try {
          const response = await fetch(
            `${job.pdsUrl.replace(/\/+$/, "")}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(job.did)}&cid=${encodeURIComponent(job.cid)}`,
            { signal: AbortSignal.timeout(30_000) },
          );
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const buffer = Buffer.from(await response.arrayBuffer());
          await writePrivate(file, buffer);
          metas[job.cid] = { cid: job.cid, ok: true, bytes: buffer.length, ...inspectExif(buffer) };
          fetched++;
        } catch (error) {
          metas[job.cid] = { cid: job.cid, ok: false, error: (error as Error).message };
        }
      }
    }),
  );
  await writePrivate(path.join(dir, "blobs.json"), JSON.stringify(metas));
  const data: Data = { version: 1, viewerDid, extractedAt: new Date().toISOString(), posts: rows.map((row) => row.post) };
  const text = JSON.stringify(data);
  await writePrivate(path.join(dir, "data.json"), text);
  await saveState(dir, { stage: "extracted", dataSha: sha(text), history: [{ stage: "extracted", at: new Date().toISOString() }] });
  const failed = Object.values(metas).filter((meta) => !meta.ok).length;
  console.log(`[extract] posts=${data.posts.length} own=${data.posts.filter((post) => post.own).length} images=${jobs.length} fetched=${fetched} failed=${failed} → ${dir}`);
}

// ---------------------------------------------------------------------------
// sheets（ラベル付け用。縮小画像を番号つきで並べる。判定の結果は載せない）
// ---------------------------------------------------------------------------

async function sheets(dir: string) {
  const state = await loadState(dir);
  assertCreativeStage(state?.stage, "label");
  const data = await verified<Data>(dir, "data", state!.dataSha);
  const { decodeImageSafely } = await import("../packages/bot_brain/src/ai/imagePreprocess.ts");
  // canvas は bot_brain の依存。シートは人が見るためのもので、モデルへは送らない。
  const { createRequire } = await import("node:module");
  const { createCanvas } = createRequire(path.join(REPO_ROOT, "packages/bot_brain/package.json"))("@napi-rs/canvas");
  const cell = Number(option("cell") ?? 200);
  const cols = 4;
  const rows = 5;
  const out = path.join(dir, "sheets");
  await mkdir(out, { recursive: true, mode: 0o700 });
  const lines: string[] = [];
  for (let start = 0; start < data.posts.length; start += cols * rows) {
    const page = data.posts.slice(start, start + cols * rows);
    const canvas = createCanvas(cols * cell, rows * cell);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (const [index, post] of page.entries()) {
      const x = (index % cols) * cell;
      const y = Math.floor(index / cols) * cell;
      const image = post.images[0];
      try {
        const source = await decodeImageSafely(await readFile(path.join(dir, "blobs", image.cid)));
        const scale = Math.min((cell - 4) / source.width, (cell - 4) / source.height);
        const w = source.width * scale;
        const h = source.height * scale;
        context.drawImage(source, x + (cell - w) / 2, y + (cell - h) / 2, w, h);
      } catch {
        context.fillStyle = "#ccc";
        context.fillRect(x + 2, y + 2, cell - 4, cell - 4);
      }
      context.fillStyle = "#000";
      context.fillRect(x, y, 44, 22);
      context.fillStyle = "#ff0";
      context.font = "bold 16px sans-serif";
      context.fillText(String(post.id), x + 3, y + 17);
      const alt = altText(post);
      lines.push(
        `${post.id}\t${post.own ? "本人" : "ホーム"}\t${post.images.length}枚\t${post.text.replace(/\s+/g, " ").slice(0, 120)}` +
          `${post.tags.length ? ` ${post.tags.map((tag) => `#${tag}`).join(" ")}` : ""}\talt:${alt.replace(/\s+/g, " ").slice(0, 80)}`,
      );
    }
    await writePrivate(path.join(out, `sheet-${String(start / (cols * rows) + 1).padStart(2, "0")}.jpg`), canvas.toBuffer("image/jpeg", 80));
  }
  await writePrivate(path.join(out, "index.tsv"), lines.join("\n"));
  console.log(`[sheets] ${Math.ceil(data.posts.length / (cols * rows))} 枚 → ${out}`);
}

// ---------------------------------------------------------------------------
// label
// ---------------------------------------------------------------------------

async function label(dir: string) {
  const state = await loadState(dir);
  assertCreativeStage(state?.stage, "label");
  const data = await verified<Data>(dir, "data", state!.dataSha);
  const from = option("from-file");
  const source = option("source");
  if (!from || (source !== "claude" && source !== "owner")) throw new Error("--from-file=... と --source=claude|owner が要ります。");
  const input = await readJson<Record<string, string>>(path.resolve(from));
  const labels: Record<string, CreativeLabel> = {};
  for (const post of data.posts) {
    const value = input[String(post.id)];
    if (value !== "creative" && value !== "daily" && value !== "unsure") throw new Error(`id ${post.id} のラベルがありません（creative|daily|unsure）。`);
    labels[String(post.id)] = value;
  }
  const file: CreativeLabelFile = { source, createdAt: new Date().toISOString(), rulesSha: sha(await readFile(CORE_FILE)), labels };
  const text = JSON.stringify(file, null, 1);
  await writePrivate(path.join(dir, "labels.json"), text);
  await saveState(dir, { ...advance(state!, "labeled"), labelsSha: sha(text), rulesSha: file.rulesSha });
  const counts = Object.values(labels).reduce<Record<string, number>>((acc, value) => ({ ...acc, [value]: (acc[value] ?? 0) + 1 }), {});
  console.log(`[label] ${JSON.stringify(counts)} source=${source}`);
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

function ollama() {
  const base = (process.env.OLLAMA_BASE_URL ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");
  const model = process.env.CREATIVE_IMAGES_MODEL ?? process.env.OLLAMA_MODEL;
  if (!base || !model) throw new Error("OLLAMA_BASE_URL と OLLAMA_MODEL が要ります。");
  return {
    model,
    async chat(messages: Parameters<typeof buildVisionRequestBody>[1], schema: object) {
      const started = performance.now();
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildVisionRequestBody(model, messages, schema)),
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
      const body = (await response.json()) as any;
      return { content: body?.message?.content ?? "", ms: performance.now() - started, promptTokens: body?.prompt_eval_count ?? 0 };
    },
  };
}

async function run(dir: string) {
  const state = await loadState(dir);
  assertCreativeStage(state?.stage, "run");
  const data = await verified<Data>(dir, "data", state!.dataSha);
  await verified(dir, "labels", state!.labelsSha);
  if (sha(await readFile(CORE_FILE)) !== state!.rulesSha)
    throw new Error("判定の規則（creativeImages/core.mts）がラベルの後に変わっています。規則はラベルの前に固定すること。");
  const methods = (option("methods") ?? "V,M").split(",").filter((item) => item === "V" || item === "M") as ("V" | "M")[];
  const { prepareModelImages } = await import("../packages/bot_brain/src/ai/imagePreprocess.ts");
  // 種類の判定に細部は要らないので、タイルは切らない（全体像だけを送る）。
  process.env.AI_IMAGE_TILES = "0";
  const client = ollama();
  const runsFile = path.join(dir, "runs.json");
  const runs: Runs = flag("resume") && existsSync(runsFile) ? await readJson<Runs>(runsFile) : { model: client.model, V: {}, M: {} };
  const limit = Number(option("limit") ?? Infinity);
  let done = 0;
  for (const post of data.posts) {
    if (done >= limit) break;
    const id = String(post.id);
    const pending = methods.filter((method) => !runs[method][id]);
    if (!pending.length) continue;
    const images: string[] = [];
    for (const image of post.images.slice(0, 2)) {
      try {
        const buffer = await readFile(path.join(dir, "blobs", image.cid));
        const prepared = await prepareModelImages(buffer, image.mime, { strict: true });
        images.push(prepared.find((item) => item.kind === "whole")!.data);
      } catch {
        // 開けない画像は送らない（原本をそのまま送らない）。
      }
    }
    for (const method of pending) {
      if (!images.length) {
        runs[method][id] = { ms: 0, promptTokens: 0, error: "no-image" };
        continue;
      }
      try {
        const messages =
          method === "V"
            ? [{ role: "user" as const, content: visionPrompt(), images: images.slice(0, 1) }]
            : (() => {
                const prompt = multimodalPrompt(post);
                return [
                  { role: "system" as const, content: prompt.instruction },
                  { role: "user" as const, content: prompt.post, images },
                ];
              })();
        const result = await client.chat(messages, method === "V" ? VISION_SCHEMA : MULTI_SCHEMA);
        const parsed = parseCategory(result.content);
        runs[method][id] = { ...parsed, ms: Math.round(result.ms), promptTokens: result.promptTokens, ...(parsed ? {} : { error: "parse" }) };
      } catch (error) {
        runs[method][id] = { ms: 0, promptTokens: 0, error: (error as Error).message.slice(0, 80) };
      }
    }
    done++;
    if (done % 20 === 0) {
      await writePrivate(runsFile, JSON.stringify(runs));
      console.log(`[run] ${done} 件`);
    }
  }
  await writePrivate(runsFile, JSON.stringify(runs));
  const complete = data.posts.every((post) => methods.every((method) => runs[method][String(post.id)]));
  if (complete && state!.stage === "labeled") await saveState(dir, advance(state!, "ran"));
  console.log(`[run] ${complete ? "完了" : "途中（--resume で続き）"}`);
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

export type Predictions = Record<string, Record<string, boolean>>;

export function predictions(posts: ImagePost[], blobs: Map<string, BlobMeta>, runs: Runs): Predictions {
  const result: Predictions = { R1: {}, R2: {}, "R1∪R2": {}, R3: {}, V: {}, M: {}, "M∪R1": {}, "V∧(R1∪R2)": {} };
  for (const post of posts) {
    const id = String(post.id);
    const a = r1(post).creative;
    const b = r2(post).creative;
    const v = runs.V[id]?.category ? CREATIVE_CATEGORIES.includes(runs.V[id].category!) : undefined;
    const m = runs.M[id]?.category ? runs.M[id].ownCreativeWork === true : undefined;
    result.R1[id] = a;
    result.R2[id] = b;
    result["R1∪R2"][id] = a || b;
    result.R3[id] = r3(post, blobs).creative;
    if (v !== undefined) {
      result.V[id] = v;
      result["V∧(R1∪R2)"][id] = v && (a || b);
    }
    if (m !== undefined) {
      result.M[id] = m;
      result["M∪R1"][id] = m || a;
    }
  }
  return result;
}

async function report(dir: string) {
  const state = await loadState(dir);
  assertCreativeStage(state?.stage, "report");
  const data = await verified<Data>(dir, "data", state!.dataSha);
  const labelFile = await verified<CreativeLabelFile>(dir, "labels", state!.labelsSha);
  const runs = await readJson<Runs>(path.join(dir, "runs.json"));
  const blobs = new Map(Object.entries(await readJson<Record<string, BlobMeta>>(path.join(dir, "blobs.json"))));
  const preds = predictions(data.posts, blobs, runs);
  const labels = labelFile.labels;
  const subsets: Record<string, (post: ImagePost) => boolean> = { all: () => true, home: (post) => !post.own, own: (post) => post.own };
  const methods: Record<string, Record<string, ReturnType<typeof confusion>>> = {};
  for (const [name, predicted] of Object.entries(preds)) {
    methods[name] = {};
    for (const [subset, test] of Object.entries(subsets)) {
      const ids = new Set(data.posts.filter(test).map((post) => String(post.id)));
      methods[name][subset] = confusion(
        Object.fromEntries(Object.entries(labels).filter(([id]) => ids.has(id))),
        Object.fromEntries(Object.entries(predicted).filter(([id]) => ids.has(id))),
      );
    }
  }
  const count = (test: (post: ImagePost) => boolean) =>
    data.posts.filter(test).reduce<Record<string, number>>((acc, post) => ({ ...acc, [labels[String(post.id)]]: (acc[labels[String(post.id)]] ?? 0) + 1 }), {});
  const firstMeta = (post: ImagePost) => blobs.get(post.images[0]?.cid ?? "");
  const firstMime = (post: ImagePost) => firstMeta(post)?.sniffed ?? post.images[0]?.mime ?? "?";
  const byFeature: Record<string, Record<string, Record<string, number>>> = { mime: {}, altPresent: {}, exifCamera: {}, phoneAspect: {} };
  for (const post of data.posts) {
    const label = labels[String(post.id)];
    const add = (feature: string, value: string) => {
      byFeature[feature][value] ??= {};
      byFeature[feature][value][label] = (byFeature[feature][value][label] ?? 0) + 1;
    };
    add("mime", firstMime(post));
    add("altPresent", altText(post) ? "yes" : "no");
    add("exifCamera", firstMeta(post)?.camera ? "yes" : firstMeta(post)?.exif ? "exif-no-camera" : "no");
    add("phoneAspect", post.images[0] && phoneAspect(post.images[0]) ? "yes" : "no");
  }
  const categoryByLabel: Record<string, Record<string, number>> = {};
  for (const post of data.posts) {
    const category = runs.V[String(post.id)]?.category ?? "error";
    categoryByLabel[category] ??= {};
    const label = labels[String(post.id)];
    categoryByLabel[category][label] = (categoryByLabel[category][label] ?? 0) + 1;
  }
  const timing = (method: "V" | "M") => {
    const values = Object.values(runs[method]).filter((item) => item.ms > 0);
    const ms = values.map((item) => item.ms).sort((a, b) => a - b);
    return {
      calls: values.length,
      errors: Object.values(runs[method]).filter((item) => item.error).length,
      msMedian: ms[Math.floor(ms.length / 2)] ?? 0,
      msP90: ms[Math.floor(ms.length * 0.9)] ?? 0,
      promptTokensMean: values.length ? Math.round(values.reduce((sum, item) => sum + item.promptTokens, 0) / values.length) : 0,
    };
  };
  const summary = {
    labelsSource: labelFile.source,
    model: runs.model,
    posts: data.posts.length,
    ownPosts: data.posts.filter((post) => post.own).length,
    homePosts: data.posts.filter((post) => !post.own).length,
    authors: new Set(data.posts.map((post) => post.did)).size,
    images: data.posts.reduce((sum, post) => sum + post.images.length, 0),
    labelCounts: { all: count(() => true), home: count((post) => !post.own), own: count((post) => post.own) },
    methods,
    byFeature,
    visionCategoryByLabel: categoryByLabel,
    timing: { V: timing("V"), M: timing("M") },
  };
  await writePrivate(path.join(dir, "summary.json"), JSON.stringify(summary, null, 2));
  // 本人確認用。本文が入るので外へ出さない。
  const lines = ["# 創作物判定の取りこぼしと誤検出（非公開）", ""];
  for (const name of ["R1∪R2", "V", "M", "M∪R1"]) {
    lines.push(`## ${name}`, "");
    for (const post of data.posts) {
      const id = String(post.id);
      const label = labels[id];
      const predicted = preds[name][id];
      if (label === "unsure" || predicted === undefined || predicted === (label === "creative")) continue;
      lines.push(
        `- ${predicted ? "誤検出" : "取りこぼし"} #${id} [${runs.V[id]?.category ?? "?"} / M:${runs.M[id]?.category ?? "?"}] ` +
          `R1:${r1(post).cue ?? "-"} R2:${r2(post).cue ?? "-"} ${post.text.replace(/\s+/g, " ").slice(0, 80)} alt:${altText(post).slice(0, 60)}`,
      );
    }
    lines.push("");
  }
  await writePrivate(path.join(dir, "report.md"), lines.join("\n"));
  if (state!.stage === "ran") await saveState(dir, advance(state!, "reported"));
  for (const [name, value] of Object.entries(methods)) {
    const { all, home } = value;
    console.log(
      `${name.padEnd(10)} all P=${all.precision.toFixed(2)} R=${all.recall.toFixed(2)} F1=${all.f1.toFixed(2)} (tp${all.tp} fp${all.fp} fn${all.fn})` +
        ` | home P=${home.precision.toFixed(2)} R=${home.recall.toFixed(2)} (tp${home.tp} fp${home.fp} fn${home.fn})`,
    );
  }
  console.log(JSON.stringify({ labelCounts: summary.labelCounts, timing: summary.timing }));
}

// ---------------------------------------------------------------------------
// export（ホーム要約の方式 G/H へ）
// ---------------------------------------------------------------------------

async function exportCreative(dir: string) {
  const state = await loadState(dir);
  assertCreativeStage(state?.stage, "report");
  const digestDir = option("digest-dir");
  const method = option("method") ?? "M";
  if (!digestDir) throw new Error("--digest-dir=... が要ります。");
  assertOutsideRepo(path.resolve(digestDir));
  const data = await verified<Data>(dir, "data", state!.dataSha);
  const runs = await readJson<Runs>(path.join(dir, "runs.json"));
  const blobs = new Map(Object.entries(await readJson<Record<string, BlobMeta>>(path.join(dir, "blobs.json"))));
  const predicted = predictions(data.posts, blobs, runs)[method];
  if (!predicted) throw new Error(`判定 ${method} がありません。`);
  const creative = data.posts.filter((post) => predicted[String(post.id)]).map((post) => post.uri);
  const judged = data.posts.filter((post) => String(post.id) in predicted).map((post) => post.uri);
  const text = JSON.stringify({ method, createdAt: new Date().toISOString(), judged, creative });
  await writePrivate(path.join(path.resolve(digestDir), "creative.json"), text);
  console.log(`[export] method=${method} judged=${judged.length} creative=${creative.length} sha=${sha(text)}`);
}

async function main() {
  const dir = path.resolve(option("dir") ?? DEFAULT_CREATIVE_DIR);
  assertOutsideRepo(dir);
  if (command === "extract") return extract(dir);
  if (command === "sheets") return sheets(dir);
  if (command === "label") return label(dir);
  if (command === "run") return run(dir);
  if (command === "report") return report(dir);
  if (command === "export") return exportCreative(dir);
  console.log("使い方: evaluateCreativeImages.mts <extract|sheets|label|run|report|export> [--dir=...]（詳細はファイル冒頭）");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[ERROR][CREATIVE_IMAGES] ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
