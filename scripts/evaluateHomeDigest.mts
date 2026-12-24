/**
 * ホームリスト要約（botたんのまとめ）の事前評価（#423）。実装ではなく評価。
 *
 * 段階は extract → label → run → report の順にしか進めない（state.json で強制）。
 * **要約を見る前にラベルを付ける**ため、run を一度でも実行したら label は受け付けない。
 *
 *   # 1. 本番 DB から、閲覧者本人のホーム範囲だけを読み取り専用で書き出す
 *   HOME_DIGEST_DATABASE_URL=... HOME_DIGEST_ALLOWED_VIEWERS=did:plc:... \
 *     pnpm home-digest:evaluate -- extract --viewer=did:plc:... [--days=14]
 *   # 2. ラベル（要約を見る前）。本人が付けるか、実際のリアクション・返信・引用から付ける
 *   pnpm home-digest:evaluate -- label --serve              # ブラウザの表で付ける（127.0.0.1:8423）
 *   pnpm home-digest:evaluate -- label                      # 端末で付ける。1=逃したくない 2=見たかった 3=どちらでも
 *   pnpm home-digest:evaluate -- label --from-interactions  # 本人のラベルが無いときの代わり
 *   # 2.5 メンション先を持たない古い data.json なら補う（facet だけを読み取り専用で読む。段階は変えない）
 *   HOME_DIGEST_DATABASE_URL=... HOME_DIGEST_ALLOWED_VIEWERS=... pnpm home-digest:evaluate -- mentions
 *   # 3. 方式 A / B / C / C+ / D / E / F を、3日固定窓と条件窓で回す（Ollama へは1本ずつ）
 *   pnpm home-digest:evaluate -- run [--methods=A,B,C,C+,D,E,F] [--kinds=fixed,conditional]
 *   # 4. 集計。summary.json は集計値だけ（名前・本文なし）。report.md は本人確認用（外へ出さない）
 *   pnpm home-digest:evaluate -- report
 *
 * 書き出し先は `--dir`（既定 ~/.local/share/bot-tan-eval/home-digest-423）。**リポジトリの中は拒否する**。
 * 実在の利用者の名前と本文が入るので、docs/ には集計値と言い換えた失敗例だけを書くこと。
 *
 * 本番 DB へは書き込まない。接続は default_transaction_read_only=on、クエリは BEGIN READ ONLY の中。
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  assertStage,
  buildLinePrompt,
  buildOllamaRequestBody,
  conditionalWindows,
  didOfUri,
  displayName,
  excerpt,
  factFlags,
  fixedWindows,
  groupByAuthor,
  groupFeatures,
  groupPosts,
  groupReservedKind,
  keepScore,
  selectWithReserved,
  parseLines,
  postsInWindow,
  selectGroups,
  summarize,
  templateLine,
  type DigestLine,
  type EvalActor,
  type EvalPost,
  type EvalWindow,
  type ExtractedData,
  type FeatureContext,
  type Group,
  type GroupFeatures,
  type Label,
  type LabelFile,
  type PromptGroup,
  type ReservedKind,
  type Selected,
  type Stage,
  type WindowResult,
} from "./homeDigest/core.mts";
import {
  authorActivityQuery,
  excludedCountsQuery,
  extractLinks,
  extractMentions,
  facetsQuery,
  mentionsHandleInText,
  viewerHandleQuery,
  interactionQueries,
  parseVector,
  pausesTableQuery,
  setPausesTable,
  viewerQueries,
  windowPostsQuery,
  type Query,
} from "./homeDigest/extract.mts";
import { applyLabel, completeLabels, renderLabelPage } from "./homeDigest/labelSheet.mts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const command = argv.find((item) => !item.startsWith("--"));
const option = (name: string) => argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3);
const flag = (name: string) => argv.includes(`--${name}`);

export const DEFAULT_DIR = path.join(os.homedir(), ".local/share/bot-tan-eval/home-digest-423");

/** 書き出し先がリポジトリの中なら拒否する。実在の利用者の本文が入るため。 */
export function assertOutsideRepo(dir: string, repoRoot = REPO_ROOT): void {
  const relative = path.relative(path.resolve(repoRoot), path.resolve(dir));
  if (!relative.startsWith("..") && !path.isAbsolute(relative))
    throw new Error(`書き出し先（${dir}）がリポジトリの中です。リポジトリ外を --dir で指定してください。`);
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

type State = { stage: Stage; dataSha: string; labelsSha?: string; runsSha?: string; mentionsSha?: string; creativeSha?: string; history: { stage: Stage; at: string }[] };

async function writePrivate(file: string, content: string) {
  const temp = `${file}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function loadState(dir: string): Promise<State | undefined> {
  const file = path.join(dir, "state.json");
  return existsSync(file) ? readJson<State>(file) : undefined;
}

async function saveState(dir: string, state: State) {
  await writePrivate(path.join(dir, "state.json"), JSON.stringify(state, null, 2));
}

/** state に記録したハッシュと、ファイルの中身が一致するか。ラベルを後から書き換えた形跡を拒否する。 */
async function verified(dir: string, name: "data" | "labels" | "runs" | "mentions" | "creative", expected: string | undefined) {
  const text = await readFile(path.join(dir, `${name}.json`), "utf8");
  if (!expected || sha(text) !== expected)
    throw new Error(`${name}.json が記録と一致しません。段階をやり直してください（extract --force）。`);
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// extract
// ---------------------------------------------------------------------------

async function extract(dir: string) {
  const viewerDid = option("viewer");
  const url = process.env.HOME_DIGEST_DATABASE_URL;
  const botDid = process.env.NAGI_BOT_DID;
  if (!viewerDid || !url || !botDid)
    throw new Error("--viewer と HOME_DIGEST_DATABASE_URL、NAGI_BOT_DID が要ります。");
  // 他人の投稿を評価材料にするのは、同意を得た閲覧者のホーム範囲だけ（#423）。
  const allowed = (process.env.HOME_DIGEST_ALLOWED_VIEWERS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!allowed.includes(viewerDid))
    throw new Error("この閲覧者は HOME_DIGEST_ALLOWED_VIEWERS にありません。同意を得た人のホームだけを読みます。");
  const state = await loadState(dir);
  if (state && !flag("force")) throw new Error(`すでに ${state.stage} まで進んでいます。やり直すなら --force（ラベルと結果は退避します）。`);
  if (state) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    for (const name of ["data", "labels", "runs", "state", "report", "summary"]) {
      for (const ext of [".json", ".md"]) {
        const file = path.join(dir, `${name}${ext}`);
        if (existsSync(file)) await rename(file, path.join(dir, `${name}.${stamp}${ext}`));
      }
    }
  }
  const days = Number(option("days") ?? 14);
  const until = new Date().toISOString();
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const activitySince = new Date(Date.now() - (days + 30) * 86_400_000).toISOString();
  const interactionSince = new Date(Date.now() - (days + 90) * 86_400_000).toISOString();

  const { default: postgres } = await import("postgres");
  const sql = postgres(url, {
    max: 1,
    connection: { default_transaction_read_only: "on", application_name: "home-digest-eval-423" } as any,
  });
  try {
    const data = await sql.begin("read only", async (tx) => {
      const run = async (query: Query) => {
        assertNoDateParams(query);
        return (await tx.unsafe(query.text, query.params as any[])) as any[];
      };
      const readOnly = await tx.unsafe("show transaction_read_only");
      if (readOnly[0]?.transaction_read_only !== "on") throw new Error("読み取り専用になっていません。");
      const pausesTableExists = Boolean((await run(pausesTableQuery))[0]?.exists);
      setPausesTable(pausesTableExists);
      const [viewerQ, membersQ, mutesQ] = viewerQueries(viewerDid);
      const viewer = (await run(viewerQ))[0];
      if (!viewer?.registered) throw new Error("閲覧者が Nagi に登録されていません。");
      const memberRows = await run(membersQ);
      const members: EvalActor[] = memberRows
        .filter((row) => row.did !== viewerDid && row.did !== botDid)
        .map((row) => ({ did: row.did, handle: row.handle, displayName: row.display_name }));
      const mutes = await run(mutesQ);
      const of = (type: string) => mutes.filter((row) => row.subject_type === type).map((row) => row.subject as string);
      const windowParams = {
        viewerDid,
        botDid,
        members: members.map((member) => member.did),
        since,
        until,
        mutedActors: of("actor"),
        mutedTags: of("tag"),
        hiddenPosts: of("post"),
      };
      const postRows = await run(windowPostsQuery(windowParams));
      const posts: EvalPost[] = postRows.map((row) => ({
        uri: row.uri,
        did: row.did,
        text: row.text,
        indexedAt: new Date(row.indexed_at).toISOString(),
        createdAt: new Date(row.record_created_at).toISOString(),
        replyRootUri: row.reply_root_uri,
        replyParentUri: row.reply_parent_uri,
        quoteUri: row.quote_uri,
        images: Number(row.images) || 0,
        video: Boolean(row.video),
        links: extractLinks(row.facets, row.embed),
        mentions: [
          ...new Set([
            ...extractMentions(row.facets),
            ...(mentionsHandleInText(row.text, viewer.handle ?? "") ? [viewerDid] : []),
          ]),
        ],
        embedding: parseVector(row.embedding),
      }));
      const excludedRow = (await run(excludedCountsQuery(windowParams)))[0] ?? {};
      const activity: Record<string, string[]> = {};
      for (const row of await run(authorActivityQuery(windowParams.members, activitySince, until))) {
        (activity[row.did] ??= []).push(new Date(row.indexed_at).toISOString());
      }
      const [reactionsQ, viewerPostsQ, probesQ, keywordsQ] = interactionQueries(viewerDid, interactionSince, until);
      const reactions = await run(reactionsQ);
      const viewerPostRows = await run(viewerPostsQ);
      const interactions = [
        ...reactions.map((row) => ({ kind: "reaction" as const, subjectUri: row.subject_uri, at: new Date(row.created_at).toISOString() })),
        ...viewerPostRows.flatMap((row) => [
          ...(row.reply_parent_uri ? [{ kind: "reply" as const, subjectUri: row.reply_parent_uri, at: new Date(row.indexed_at).toISOString() }] : []),
          ...(row.quote_uri ? [{ kind: "quote" as const, subjectUri: row.quote_uri, at: new Date(row.indexed_at).toISOString() }] : []),
        ]),
      ].map((item) => ({ ...item, subjectDid: didOfUri(item.subjectUri) }));
      const probes = (await run(probesQ)).map((row) => parseVector(row.embedding)).filter(Boolean) as number[][];
      const keywords = (await run(keywordsQ)).map((row) => row.keyword as string);
      const result: ExtractedData = {
        version: 1,
        viewerDid,
        botDid,
        extractedAt: until,
        since,
        until,
        members,
        posts,
        authorActivity: activity,
        interactions,
        viewerPosts: viewerPostRows.map((row) => ({ indexedAt: new Date(row.indexed_at).toISOString(), embedding: parseVector(row.embedding) })),
        // アクティビティ解析を止めている人は、興味の材料を使わない（#407）。
        viewerProbes: viewer.paused ? [] : probes,
        viewerKeywords: viewer.paused ? [] : keywords,
        viewerAnalysisPaused: Boolean(viewer.paused),
        excluded: {
          deleted: Number(excludedRow.deleted ?? 0),
          operatorHidden: Number(excludedRow.operator_hidden ?? 0),
          analysisPaused: Number(excludedRow.analysis_paused ?? 0),
          pausesTableExists: pausesTableExists ? 1 : 0,
          mutedActors: windowParams.mutedActors.length,
          mutedTags: windowParams.mutedTags.length,
        },
      };
      return result;
    });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const text = JSON.stringify(data);
    await writePrivate(path.join(dir, "data.json"), text);
    await saveState(dir, { stage: "extracted", dataSha: sha(text), history: [{ stage: "extracted", at: new Date().toISOString() }] });
    console.log(
      `[extract] members=${data.members.length} posts=${data.posts.length} authorsPosted=${new Set(data.posts.map((post) => post.did)).size} ` +
        `interactions=${data.interactions.length} viewerPosts=${data.viewerPosts.length} probes=${data.viewerProbes.length} ` +
        `excluded=${JSON.stringify(data.excluded)} → ${dir}`,
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** AGENTS.md: raw SQL のパラメータに Date を残さない。 */
export function assertNoDateParams(query: Query) {
  const walk = (value: unknown): boolean => value instanceof Date || (Array.isArray(value) && value.some(walk));
  if (query.params.some(walk)) throw new Error(`${query.name}: Date のパラメータは ISO 文字列にしてください。`);
}

// ---------------------------------------------------------------------------
// mentions（古い data.json へメンション先を補う。投稿とラベルには触れない）
// ---------------------------------------------------------------------------

/** mentions.json があれば、記録したハッシュを確かめて投稿へ重ねる。 */
async function withMentions(dir: string, state: State, data: ExtractedData): Promise<ExtractedData> {
  if (!state.mentionsSha) return data;
  const mentions = (await verified(dir, "mentions", state.mentionsSha)) as Record<string, string[]>;
  return { ...data, posts: data.posts.map((post) => ({ ...post, mentions: post.mentions ?? mentions[post.uri] ?? [] })) };
}

/**
 * 抽出済みの投稿の facet だけを、読み取り専用で読み直してメンション先を取る。
 * 対象は data.json にある URI だけ。結果は DID の一覧だけを mentions.json に置く。
 * 段階は進めも戻しもしない（ラベルの前後を問わない。要約の材料の範囲は変わらないため）。
 */
async function mentions(dir: string) {
  const state = await loadState(dir);
  if (!state) throw new Error("先に extract を実行してください。");
  const data = (await verified(dir, "data", state.dataSha)) as ExtractedData;
  const allowed = (process.env.HOME_DIGEST_ALLOWED_VIEWERS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!allowed.includes(data.viewerDid)) throw new Error("この閲覧者は HOME_DIGEST_ALLOWED_VIEWERS にありません。");
  const url = process.env.HOME_DIGEST_DATABASE_URL;
  if (!url) throw new Error("HOME_DIGEST_DATABASE_URL が要ります。");
  const { default: postgres } = await import("postgres");
  const sql = postgres(url, { max: 1, connection: { default_transaction_read_only: "on", application_name: "home-digest-eval-423" } as any });
  try {
    const rows = await sql.begin("read only", async (tx) => {
      const readOnly = await tx.unsafe("show transaction_read_only");
      if (readOnly[0]?.transaction_read_only !== "on") throw new Error("読み取り専用になっていません。");
      const query = facetsQuery(data.posts.map((post) => post.uri));
      assertNoDateParams(query);
      const handleQuery = viewerHandleQuery(data.viewerDid);
      const handle = ((await tx.unsafe(handleQuery.text, handleQuery.params as any[])) as any[])[0]?.handle ?? "";
      return { facets: (await tx.unsafe(query.text, query.params as any[])) as any[], handle: handle as string };
    });
    const result: Record<string, string[]> = {};
    for (const post of data.posts) result[post.uri] = mentionsHandleInText(post.text, rows.handle) ? [data.viewerDid] : [];
    for (const row of rows.facets)
      if (row.uri in result) result[row.uri] = [...new Set([...result[row.uri], ...extractMentions(row.facets)])];
    const text = JSON.stringify(result);
    await writePrivate(path.join(dir, "mentions.json"), text);
    await saveState(dir, { ...state, mentionsSha: sha(text) });
    const toViewer = Object.values(result).filter((dids) => dids.includes(data.viewerDid)).length;
    console.log(`[mentions] posts=${data.posts.length} found=${rows.facets.length} mentioningViewer=${toViewer}`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// ---------------------------------------------------------------------------
// label
// ---------------------------------------------------------------------------

export function labelsFromInteractions(data: ExtractedData): LabelFile {
  const interacted = new Set(data.interactions.map((item) => item.subjectUri));
  const labels: Record<string, Label> = {};
  for (const post of data.posts) labels[post.uri] = interacted.has(post.uri) ? "must" : "either";
  return { source: "interactions", createdAt: new Date().toISOString(), labels };
}

async function label(dir: string) {
  const state = await loadState(dir);
  assertStage(state?.stage, "label");
  const data = (await verified(dir, "data", state!.dataSha)) as ExtractedData;
  const draftFile = path.join(dir, "labels.draft.json");
  if (flag("serve")) return serveLabelSheet(dir, state!, data, draftFile);
  let file: LabelFile;
  if (flag("from-interactions")) {
    if (existsSync(draftFile)) throw new Error("本人のラベルの途中があります。混ぜないため、--from-interactions は使えません。");
    file = labelsFromInteractions(data);
  } else {
    file = existsSync(draftFile)
      ? await readJson<LabelFile>(draftFile)
      : { source: "owner", createdAt: new Date().toISOString(), labels: {} };
    const names = new Map(data.members.map((member) => [member.did, member]));
    const todo = data.posts.filter((post) => !file.labels[post.uri]);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log(`未ラベル ${todo.length} 件 / 全 ${data.posts.length} 件。1=逃したくない 2=見たかった 3=どちらでも q=中断して保存`);
    try {
      for (const [index, post] of todo.entries()) {
        const actor = names.get(post.did);
        const tags = [post.images ? `画像${post.images}` : "", post.video ? "動画" : "", post.links.length ? "リンク" : "", post.replyParentUri ? "返信" : ""].filter(Boolean);
        console.log(
          `\n[${index + 1}/${todo.length}] ${displayName(actor, post.did)} (@${actor?.handle ?? post.did}) ` +
            `${new Date(post.indexedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })} ${tags.join(" ")}\n${post.text}`,
        );
        const answer = (await rl.question("> ")).trim();
        if (answer === "q") break;
        const value = ({ "1": "must", "2": "want", "3": "either" } as const)[answer as "1" | "2" | "3"];
        if (!value) {
          console.log("1/2/3/q のどれかで答えてください。この投稿は次回に回します。");
          continue;
        }
        file.labels[post.uri] = value;
        await writePrivate(draftFile, JSON.stringify(file));
      }
    } finally {
      rl.close();
    }
    const left = data.posts.filter((post) => !file.labels[post.uri]).length;
    if (left && !flag("finalize")) {
      console.log(`残り ${left} 件。続きは同じコマンドで。残りを「どちらでも」として締めるなら --finalize。`);
      return;
    }
    for (const post of data.posts) file.labels[post.uri] ??= "either";
  }
  await saveLabels(dir, state!, file);
}

async function saveLabels(dir: string, state: State, file: LabelFile): Promise<string> {
  // 確定の直前にもう一度段階を確かめる（表を開いたまま別の端末で run された場合に備える）。
  const current = await loadState(dir);
  assertStage(current?.stage, "label");
  const text = JSON.stringify(file);
  await writePrivate(path.join(dir, "labels.json"), text);
  await saveState(dir, {
    ...state,
    stage: "labeled",
    labelsSha: sha(text),
    history: [...state.history, { stage: "labeled", at: new Date().toISOString() }],
  });
  const counts = Object.values(file.labels).reduce<Record<string, number>>((acc, value) => ({ ...acc, [value]: (acc[value] ?? 0) + 1 }), {});
  const summary = `[label] source=${file.source} ${JSON.stringify(counts)}`;
  console.log(summary);
  return summary;
}

/** ブラウザで開くラベル付けの表。127.0.0.1 だけで待ち受け、合言葉の無い書き込みは拒否する。 */
async function serveLabelSheet(dir: string, state: State, data: ExtractedData, draftFile: string) {
  const { createServer } = await import("node:http");
  const { randomBytes, timingSafeEqual } = await import("node:crypto");
  let file: LabelFile = existsSync(draftFile)
    ? await readJson<LabelFile>(draftFile)
    : { source: "owner", createdAt: new Date().toISOString(), labels: {} };
  if (file.source !== "owner") throw new Error("下書きが本人のラベルではありません。");
  const token = randomBytes(16).toString("hex");
  const port = Number(option("port") ?? 8423);
  const authorized = (url: URL) => {
    const given = Buffer.from(url.searchParams.get("t") ?? "");
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const readBody = async (req: import("node:http").IncomingMessage) => {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 10_000) throw new Error("too large");
    }
    return JSON.parse(raw || "{}");
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const send = (status: number, body: string, type = "text/plain; charset=utf-8") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(body);
    };
    try {
      if (!authorized(url)) return send(403, "合言葉の付いた URL で開いてください。");
      if (req.method === "GET" && url.pathname === "/")
        return send(200, renderLabelPage(data, file, token), "text/html; charset=utf-8");
      if (req.method === "POST" && url.pathname === "/label") {
        file = applyLabel(file, data, await readBody(req));
        await writePrivate(draftFile, JSON.stringify(file));
        return send(200, "ok");
      }
      if (req.method === "POST" && url.pathname === "/finish") {
        const body = await readBody(req);
        const complete = completeLabels(file, data, body?.remainingAsEither === true);
        const summary = await saveLabels(dir, state, complete);
        send(200, `確定しました。このタブは閉じてかまいません。${summary}`);
        server.close();
        return;
      }
      send(404, "not found");
    } catch (error) {
      send(400, (error as Error).message);
    }
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const done = data.posts.filter((post) => file.labels[post.uri]).length;
  console.log(`[label] ${done}/${data.posts.length} 件付け済み。ブラウザで次を開いてください（確定するとこのコマンドは終わります）:`);
  console.log(`  http://127.0.0.1:${port}/?t=${token}`);
  await new Promise<void>((resolve) => server.on("close", resolve));
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

/**
 * E = C に別枠（本人宛て・3行日記・画像付き）を足したもの。F = D（LLM なし）に同じ別枠を足したもの。
 * G / H = E / F の「画像付き」を「創作物と判定された画像付き」に絞ったもの（判定は creative.json）。
 */
export const METHODS = ["A", "B", "C", "C+", "D", "E", "F", "G", "H"] as const;
const RESERVED_METHODS: readonly string[] = ["E", "F", "G", "H"];
const TEMPLATE_METHODS: readonly string[] = ["D", "F", "H"];
type Method = (typeof METHODS)[number];

export const GROUPING = {
  similarity: Number(process.env.HOME_DIGEST_SIMILARITY ?? 0.6),
  maxGapMs: 6 * 3_600_000,
  crossAuthorLinks: true,
};
export const RARE_MAX_POSTS_30D = 10;
export const MAX_LINES = 5;

const MAX_GROUPS_PER_CALL = 12;
const MAX_POSTS_PER_GROUP = 6;
const MAX_POST_CHARS = 160;

type Llm = (prompt: string, numPredict: number) => Promise<{ content: string; ms: number; promptTokens: number; outputTokens: number }>;

function ollamaClient(): Llm {
  const base = (process.env.OLLAMA_BASE_URL ?? "").replace(/\/+$/, "").replace(/\/v1$/, "");
  const model = process.env.HOME_DIGEST_MODEL ?? process.env.OLLAMA_MODEL;
  if (!base || !model) throw new Error("OLLAMA_BASE_URL と OLLAMA_MODEL が要ります。");
  const temperature = Number(process.env.HOME_DIGEST_TEMPERATURE ?? 0.3);
  return async (prompt, numPredict) => {
    const started = performance.now();
    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildOllamaRequestBody(model, prompt, numPredict, temperature)),
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = (await response.json()) as any;
    return {
      content: body?.message?.content ?? "",
      ms: performance.now() - started,
      promptTokens: body?.prompt_eval_count ?? 0,
      outputTokens: body?.eval_count ?? 0,
    };
  };
}

async function heavyCheck(): Promise<(text: string) => boolean> {
  const { isPainfulText } = await import("../packages/bot_brain/src/ai/careGuard.ts");
  const { containsHealthInfo } = await import("../packages/bot_brain/src/ai/validateTitle.ts");
  return (text: string) => isPainfulText(text) || containsHealthInfo(text);
}

async function careRules(): Promise<string> {
  const { careNarrativeRules } = await import("../packages/bot_brain/src/ai/careRules.ts");
  return careNarrativeRules(true, ["重い話の投稿は材料から外してあります。残りの材料だけで書くこと。"]);
}

export type RunContext = {
  data: ExtractedData;
  isHeavy: (text: string) => boolean;
  careRules: string;
  llm?: Llm;
};

export function windowsFor(data: ExtractedData, kinds: readonly EvalWindow["kind"][]): EvalWindow[] {
  const opens = [
    ...data.viewerPosts.map((post) => post.indexedAt),
    ...data.interactions.filter((item) => item.kind === "reaction").map((item) => item.at),
  ];
  return [
    ...(kinds.includes("fixed") ? fixedWindows(data.since, data.until, 3) : []),
    ...(kinds.includes("conditional")
      ? conditionalWindows(data.since, data.until, opens, data.posts.map((post) => post.indexedAt))
      : []),
  ];
}

export function featureContext(data: ExtractedData, window: EvalWindow, postsByUri: Map<string, EvalPost>): FeatureContext {
  const start = new Date(window.start).getTime();
  const ownProbes = data.viewerAnalysisPaused
    ? []
    : data.viewerPosts
        .filter((post) => post.embedding && new Date(post.indexedAt).getTime() <= start)
        .slice(-10)
        .map((post) => post.embedding!);
  return {
    windowStart: window.start,
    postsByUri,
    authorActivity: data.authorActivity,
    interactions: data.interactions,
    probes: [...ownProbes, ...data.viewerProbes],
    keywords: data.viewerKeywords,
    rareMaxPosts30d: RARE_MAX_POSTS_30D,
  };
}

export async function runWindow(ctx: RunContext, window: EvalWindow, method: Method): Promise<WindowResult> {
  const { data } = ctx;
  const postsByUri = new Map(data.posts.map((post) => [post.uri, post]));
  const actors = new Map(data.members.map((member) => [member.did, member]));
  // botたんと閲覧者本人は extract で外しているが、念のためここでも外す。
  const posts = postsInWindow(data.posts, window).filter((post) => post.did !== data.botDid && post.did !== data.viewerDid);
  const groups =
    method === "A" ? groupByAuthor(posts, ctx.isHeavy) : groupPosts(posts, { ...GROUPING, isHeavy: ctx.isHeavy });
  const fctx = featureContext(data, window, postsByUri);
  const features = new Map(groups.map((group) => [group.id, groupFeatures(group, fctx)]));
  let chosen: { group: Group; features: GroupFeatures; reason?: Selected["reason"] }[];
  let dropped: WindowResult["droppedGroups"] = [];
  const template = TEMPLATE_METHODS.includes(method);
  if (method !== "A" && method !== "B") {
    const options = { maxLines: MAX_LINES, interestGates: method === "C+" };
    const reserved = new Map<string, ReservedKind>();
    if (RESERVED_METHODS.includes(method)) {
      const creativeOnly = method === "G" || method === "H";
      for (const group of groups) {
        const kind = groupReservedKind(group, postsByUri, data.viewerDid, { creativeOnly });
        if (kind) reserved.set(group.id, kind);
      }
    }
    const selected =
      RESERVED_METHODS.includes(method)
        ? selectWithReserved(groups, features, reserved, options)
        : selectGroups(groups, features, options);
    const ids = new Set(selected.map((item) => item.group.id));
    chosen = selected;
    dropped = groups
      .filter((group) => !ids.has(group.id))
      .map((group) => ({ group, keep: keepScore(features.get(group.id)!, method === "C+") }))
      .sort((a, b) => b.keep - a.keep)
      .map((item, rank) => ({
        groupId: item.group.id,
        postUris: item.group.postUris,
        authorDids: item.group.authorDids,
        rare: features.get(item.group.id)!.rare,
        keep: item.keep,
        rank,
      }));
  } else {
    chosen = [...groups]
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((group) => ({ group, features: features.get(group.id)! }));
  }
  const names = (group: Group) => group.authorDids.map((did) => displayName(actors.get(did), did));
  const lines: DigestLine[] = chosen.map(({ group, features: f, reason }) => ({
    groupId: group.id,
    authorNames: names(group),
    text:
      group.heavy
        ? ""
        : template
          ? templateLine(group, f, group.postUris.map((uri) => postsByUri.get(uri)!))
          : "",
    link: group.representativeUri,
    heavy: group.heavy,
    postCount: group.postUris.length,
    postUris: group.postUris,
    section: reason === "to-viewer" || reason === "diary" || reason === "creative" || reason === "media" ? reason : "main",
    generatedBy: group.heavy ? "link-only" : template ? "template" : "llm",
  }));
  const llmStats = { calls: 0, ms: 0, promptTokens: 0, outputTokens: 0, failures: 0 };
  const needLlm = lines.filter((line) => line.generatedBy === "llm");
  if (needLlm.length && ctx.llm) {
    for (let offset = 0; offset < needLlm.length; offset += MAX_GROUPS_PER_CALL) {
      const batch = needLlm.slice(offset, offset + MAX_GROUPS_PER_CALL);
      const shortIds = new Map(batch.map((line, i) => [`g${i + 1}`, line]));
      const promptGroups: PromptGroup[] = [...shortIds].map(([id, line]) => {
        const group = chosen.find((item) => item.group.id === line.groupId)!.group;
        return {
          id,
          author: line.authorNames.join("、"),
          posts: samplePosts(group.postUris.map((uri) => postsByUri.get(uri)!), MAX_POSTS_PER_GROUP).map((post) => ({
            at: post.indexedAt,
            text: excerpt(post.text, MAX_POST_CHARS),
            tags: [
              post.images || post.video ? "media" : "",
              post.links.length || post.quoteUri ? "link" : "",
              post.replyParentUri ? "reply" : "",
            ].filter(Boolean),
          })),
        };
      });
      const prompt = buildLinePrompt(promptGroups, ctx.careRules);
      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        try {
          const response = await ctx.llm(prompt, 80 * batch.length + 64);
          llmStats.calls++;
          llmStats.ms += response.ms;
          llmStats.promptTokens += response.promptTokens;
          llmStats.outputTokens += response.outputTokens;
          for (const item of parseLines(response.content)) {
            const line = shortIds.get(item.id);
            if (line) line.text = item.text;
          }
          ok = true;
        } catch (error) {
          llmStats.failures++;
          console.warn(`[WARN][HOME_DIGEST] ${window.id} ${method} batch=${offset}: ${(error as Error).message}`);
        }
      }
    }
  }
  const otherNames = (group: Group) =>
    data.members
      .filter((member) => !group.authorDids.includes(member.did))
      .flatMap((member) => [member.displayName, member.handle.split(".")[0]])
      .filter((name) => name && [...name].length >= 3);
  const flags = lines
    .filter((line) => line.generatedBy === "llm")
    .map((line) => {
      const group = chosen.find((item) => item.group.id === line.groupId)!.group;
      const sources = group.postUris.map((uri) => postsByUri.get(uri)!.text);
      return { groupId: line.groupId, flags: line.text ? factFlags(line.text, sources, otherNames(group)) : ["missing-line" as const] };
    });
  return {
    windowId: window.id,
    kind: window.kind,
    method,
    postCount: posts.length,
    authorCount: new Set(posts.map((post) => post.did)).size,
    groupCount: groups.length,
    lines,
    coveredUris: chosen.flatMap((item) => item.group.postUris),
    droppedGroups: dropped,
    flags,
    llm: llmStats,
  };
}

/** 長いグループは頭・終わり・間を均等に取る。 */
function samplePosts(posts: EvalPost[], max: number): EvalPost[] {
  if (posts.length <= max) return posts;
  const picked = new Set<number>();
  for (let i = 0; i < max; i++) picked.add(Math.round((i * (posts.length - 1)) / (max - 1)));
  return [...picked].sort((a, b) => a - b).map((i) => posts[i]);
}

async function run(dir: string) {
  const state = await loadState(dir);
  assertStage(state?.stage, "run");
  await verified(dir, "labels", state!.labelsSha);
  const methods = (option("methods")?.split(",") ?? [...METHODS]) as Method[];
  if (methods.some((method) => method === "G" || method === "H")) await registerCreative(dir, state!);
  const current = (await loadState(dir))!;
  const data = await withCreative(dir, current, await withMentions(dir, current, (await verified(dir, "data", current.dataSha)) as ExtractedData));
  if (methods.some((method) => RESERVED_METHODS.includes(method)) && data.posts.some((post) => !post.mentions))
    throw new Error("E〜H には投稿のメンション先が要ります。古い data.json なら先に mentions を実行してください。");
  const kinds = (option("kinds")?.split(",") ?? ["fixed", "conditional"]) as EvalWindow["kind"][];
  const ctx: RunContext = {
    data,
    isHeavy: await heavyCheck(),
    careRules: await careRules(),
    llm: methods.some((method) => !TEMPLATE_METHODS.includes(method)) ? ollamaClient() : undefined,
  };
  // 先に ran へ進める。ここから先はラベルを付け直せない（結果を1行でも見たら判断が引っ張られる）。
  await saveState(dir, { ...current, stage: "ran", history: [...current.history, { stage: "ran", at: new Date().toISOString() }] });
  const runsFile = path.join(dir, "runs.json");
  const previous: WindowResult[] = flag("resume") && existsSync(runsFile) ? await readJson<WindowResult[]>(runsFile) : [];
  const results: WindowResult[] = [...previous];
  for (const window of windowsFor(data, kinds)) {
    for (const method of methods) {
      if (results.some((result) => result.windowId === window.id && result.method === method)) continue;
      const result = await runWindow(ctx, window, method);
      results.push(result);
      console.log(
        `[run] ${window.id} ${method} posts=${result.postCount} groups=${result.groupCount} lines=${result.lines.length} ` +
          `llm=${result.llm.calls}calls/${Math.round(result.llm.ms)}ms/${result.llm.promptTokens}tok fail=${result.llm.failures}`,
      );
      await writePrivate(runsFile, JSON.stringify(results));
    }
  }
  const text = JSON.stringify(results);
  await writePrivate(runsFile, text);
  const latest = (await loadState(dir))!;
  await saveState(dir, { ...latest, runsSha: sha(text) });
}

// ---------------------------------------------------------------------------
// creative（方式 G/H 用の創作物判定。evaluateCreativeImages.mts の export が creative.json を置く）
// ---------------------------------------------------------------------------

type CreativeFile = { method: string; createdAt: string; judged: string[]; creative: string[] };

/**
 * creative.json を初めて使うときにハッシュを記録する。記録した後に中身が変われば止める（判定を差し替えて
 * 結果を見比べ直すことはできるが、同じ runs.json の中で混ぜない）。画像付き投稿がすべて判定済みであることも確かめる。
 */
async function registerCreative(dir: string, state: State) {
  const text = await readFile(path.join(dir, "creative.json"), "utf8").catch(() => {
    throw new Error("G・H には creative.json が要ります（evaluateCreativeImages.mts export --digest-dir=...）。");
  });
  if (state.creativeSha && state.creativeSha !== sha(text))
    throw new Error("creative.json が前回の run と違います。別の判定で比べるなら別の --dir で回してください。");
  const file = JSON.parse(text) as CreativeFile;
  const data = (await verified(dir, "data", state.dataSha)) as ExtractedData;
  const judged = new Set(file.judged);
  const missing = data.posts.filter((post) => post.images > 0 && !judged.has(post.uri)).length;
  if (missing) throw new Error(`画像付き投稿 ${missing} 件が creative.json で未判定です。`);
  if (!state.creativeSha) await saveState(dir, { ...state, creativeSha: sha(text) });
}

async function withCreative(dir: string, state: State, data: ExtractedData): Promise<ExtractedData> {
  if (!state.creativeSha) return data;
  const file = (await verified(dir, "creative", state.creativeSha)) as CreativeFile;
  const creative = new Set(file.creative);
  const judged = new Set(file.judged);
  return { ...data, posts: data.posts.map((post) => (judged.has(post.uri) ? { ...post, creative: creative.has(post.uri) } : post)) };
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

type Review = Record<string, { verdict: "ok" | "fact-error" | "over-merge" | "under-split" | "vague"; note?: string }>;

async function report(dir: string) {
  const state = await loadState(dir);
  assertStage(state?.stage, "report");
  const data = (await verified(dir, "data", state!.dataSha)) as ExtractedData;
  const labelFile = (await verified(dir, "labels", state!.labelsSha)) as LabelFile;
  const results = (await verified(dir, "runs", state!.runsSha)) as WindowResult[];
  const reviewFile = path.join(dir, "review.json");
  const review: Review = existsSync(reviewFile) ? await readJson<Review>(reviewFile) : {};
  const postsByUri = new Map(data.posts.map((post) => [post.uri, post]));
  const actors = new Map(data.members.map((member) => [member.did, member]));
  const windows = new Map(windowsFor(data, ["fixed", "conditional"]).map((window) => [window.id, window]));
  const rareByWindow = new Map<string, Set<string>>();
  for (const window of windows.values()) {
    const fctx = featureContext(data, window, postsByUri);
    const authors = new Set(postsInWindow(data.posts, window).map((post) => post.did));
    const start = new Date(window.start).getTime();
    rareByWindow.set(
      window.id,
      new Set(
        [...authors].filter(
          (did) =>
            (fctx.authorActivity[did] ?? []).filter(
              (time) => new Date(time).getTime() <= start && new Date(time).getTime() > start - 30 * 86_400_000,
            ).length <= RARE_MAX_POSTS_30D,
        ),
      ),
    );
  }
  const summary = summarize(results, labelFile.labels, rareByWindow, postsByUri);
  const reviewCounts: Record<string, Record<string, number>> = {};
  for (const [key, value] of Object.entries(review)) {
    const method = key.split("|")[0];
    reviewCounts[method] ??= {};
    reviewCounts[method][value.verdict] = (reviewCounts[method][value.verdict] ?? 0) + 1;
  }
  const flagCounts: Record<string, Record<string, number>> = {};
  for (const result of results) {
    for (const item of result.flags) {
      for (const name of item.flags) {
        flagCounts[result.method] ??= {};
        flagCounts[result.method][name] = (flagCounts[result.method][name] ?? 0) + 1;
      }
    }
  }
  const heavyLines = Object.fromEntries(
    METHODS.map((method) => [method, results.filter((r) => r.method === method).reduce((n, r) => n + r.lines.filter((l) => l.heavy).length, 0)]),
  );
  // 落ち方: 落ちた must の投稿を、落ちた理由の形で数える（本文は出さない）。
  const missReasons: Record<string, Record<string, number>> = {};
  for (const result of results) {
    for (const group of result.droppedGroups) {
      const must = group.postUris.filter((uri) => labelFile.labels[uri] === "must");
      if (!must.length) continue;
      const posts = group.postUris.map((uri) => postsByUri.get(uri)!);
      const reason = [
        group.rare ? "rare-author" : "frequent-author",
        posts.every((post) => post.replyParentUri) ? "reply" : "root",
        posts.some((post) => post.images || post.video || post.links.length) ? "with-media-or-link" : "text-only",
      ].join("/");
      const key = `${result.method}/${result.kind}`;
      missReasons[key] ??= {};
      missReasons[key][reason] = (missReasons[key][reason] ?? 0) + must.length;
    }
  }
  const windowStats = [...windows.values()].map((window) => {
    const posts = postsInWindow(data.posts, window);
    return { id: window.id, kind: window.kind, hours: (new Date(window.end).getTime() - new Date(window.start).getTime()) / 3_600_000, posts: posts.length, authors: new Set(posts.map((p) => p.did)).size };
  });
  const aggregate = {
    issue: 423,
    generatedAt: new Date().toISOString(),
    labelSource: labelFile.source,
    dataset: {
      days: Math.round((new Date(data.until).getTime() - new Date(data.since).getTime()) / 86_400_000),
      members: data.members.length,
      posts: data.posts.length,
      authorsPosted: new Set(data.posts.map((post) => post.did)).size,
      postsWithEmbedding: data.posts.filter((post) => post.embedding).length,
      labels: Object.values(labelFile.labels).reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {}),
      excluded: data.excluded,
      viewerAnalysisPaused: data.viewerAnalysisPaused,
    },
    windows: {
      fixed: summarizeWindows(windowStats.filter((w) => w.kind === "fixed")),
      conditional: summarizeWindows(windowStats.filter((w) => w.kind === "conditional")),
    },
    settings: { grouping: GROUPING, rareMaxPosts30d: RARE_MAX_POSTS_30D, maxLines: MAX_LINES, model: process.env.HOME_DIGEST_MODEL ?? process.env.OLLAMA_MODEL },
    methods: summary,
    flags: flagCounts,
    heavyLinkOnlyLines: heavyLines,
    review: reviewCounts,
    missReasons,
  };
  await writePrivate(path.join(dir, "summary.json"), JSON.stringify(aggregate, null, 2));
  await writePrivate(path.join(dir, "report.md"), privateReport(results, data, labelFile, actors, postsByUri, review));
  await saveState(dir, { ...state!, stage: "reported", history: [...state!.history, { stage: "reported", at: new Date().toISOString() }] });
  console.log(JSON.stringify(aggregate, null, 2));
}

function summarizeWindows(stats: { hours: number; posts: number; authors: number }[]) {
  const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  return {
    count: stats.length,
    hoursMean: mean(stats.map((s) => s.hours)),
    postsMean: mean(stats.map((s) => s.posts)),
    postsMax: Math.max(0, ...stats.map((s) => s.posts)),
    authorsMean: mean(stats.map((s) => s.authors)),
  };
}

/** 本人の確認用。名前と本文が入るので、作業ディレクトリの外へ出さない。 */
function privateReport(
  results: WindowResult[],
  data: ExtractedData,
  labels: LabelFile,
  actors: Map<string, EvalActor>,
  postsByUri: Map<string, EvalPost>,
  review: Review,
): string {
  const out: string[] = ["# ホームリスト要約の評価（本人確認用・外へ出さない）", ""];
  for (const result of results) {
    out.push(`## ${result.windowId} / ${result.method}（投稿${result.postCount}・グループ${result.groupCount}・行${result.lines.length}）`, "");
    for (const line of result.lines) {
      const flags = result.flags.find((item) => item.groupId === line.groupId)?.flags ?? [];
      const verdict = review[`${result.method}|${result.windowId}|${line.groupId}`]?.verdict;
      out.push(
        `- ${line.section && line.section !== "main" ? `［別枠:${line.section}］` : ""}${line.authorNames.join("・")}：${line.heavy ? "（リンクのみ）" : line.text}（${line.postCount}件）${flags.length ? ` ⚠${flags.join(",")}` : ""}${verdict ? ` [${verdict}]` : ""}`,
        `  - key: \`${result.method}|${result.windowId}|${line.groupId}\``,
      );
      for (const uri of line.postUris.slice(0, 6)) {
        const post = postsByUri.get(uri)!;
        out.push(`  - ${labels.labels[uri] ?? "-"} ${excerpt(post.text, 80)}`);
      }
    }
    const missed = result.droppedGroups.filter((group) => group.postUris.some((uri) => labels.labels[uri] === "must"));
    for (const group of missed) {
      const first = postsByUri.get(group.postUris[0])!;
      out.push(`- ✗落ちた must：${displayName(actors.get(first.did), first.did)}${group.rare ? "（珍しい人）" : ""}：${excerpt(first.text, 80)}`);
    }
    out.push("");
  }
  void data;
  return out.join("\n");
}

// ---------------------------------------------------------------------------

async function main() {
  const dir = path.resolve(option("dir") ?? DEFAULT_DIR);
  assertOutsideRepo(dir);
  if (command === "extract") return extract(dir);
  if (command === "label") return label(dir);
  if (command === "mentions") return mentions(dir);
  if (command === "run") return run(dir);
  if (command === "report") return report(dir);
  console.log("使い方: evaluateHomeDigest.mts <extract|label|run|report> [--dir=...]（詳細はファイル冒頭）");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[ERROR][HOME_DIGEST] ${(error as Error).message}`);
    process.exitCode = 1;
  });
}
