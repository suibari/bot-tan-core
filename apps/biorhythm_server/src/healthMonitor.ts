import {
  classifyHeartbeat,
  DEFAULT_DOWN_MS,
  DEFAULT_FRESH_MS,
  readHeartbeats,
  worstState,
  type HealthService,
  type HealthState,
  type HeartbeatRecord,
} from "@bsky-affirmative-bot/database";
import {
  safeFetch,
  ollamaNativeUrl,
  ollamaTextContextLength,
  fetchPlcDocument,
} from "@bsky-affirmative-bot/shared-configs";
import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { statfs } from "node:fs/promises";
import { checkLlmOutage } from "./llmOutageAlert.js";

/**
 * bot-tan.com のダッシュボードに出す死活監視。
 *
 * 各プロセスが書いたハートビート（bot_state の health:*）を読み、ここでしか
 * 分からないもの（ローカル LLM への疎通）はこのプロセスが自分でプローブする。
 */

/** UI 上のタイル。中身は複数のプローブの集約。 */
export type HealthTile = "jetstream" | "botServer" | "localLlm" | "webSearch" | "storage";

export interface DiskUsage {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
}

/**
 * ダッシュボードで項目をまとめる見出し。Jetstream と botたんサーバーのタイルは
 * Bluesky と Nagi の項目が混ざるので、どちらの話かをここで示す。無ければ共通扱い。
 */
export type HealthPartGroup = "bsky" | "nagi" | "shared";

export interface HealthPart {
  id?: string;
  name: string;
  group?: HealthPartGroup;
  state: HealthState;
  /** 最後に「生きている」と分かった時刻。 */
  lastOkAt?: string;
  lastError?: string;
  /** Informational detail, not an active error. */
  message?: string;
}

export interface HealthTileStatus {
  state: HealthState;
  parts: HealthPart[];
  disk?: DiskUsage;
}

export type HealthSnapshot = Record<HealthTile, HealthTileStatus> & {
  checkedAt: string;
};

const PROBE_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;
const DISK_WARNING_PERCENT = 80;
const DISK_CRITICAL_PERCENT = 90;

/**
 * Jetstream は「イベントが流れていること」ではなく接続が維持されていることを
 * 30秒ごとに報告するので、既定より少し緩めでよい。
 */
const JETSTREAM_FRESH_MS = 120_000;
const JETSTREAM_DOWN_MS = 300_000;
const RELAY_URL = "https://bsky.network";


interface ProbeResult {
  state: HealthState;
  lastOkAt?: string;
  lastError?: string;
}

let localLlmProbe: ProbeResult = { state: "unknown" };
let searxngProbe: ProbeResult = { state: "unknown" };
let searchBudgetPart: HealthPart = { name: "検索の無料枠", state: "unknown" };
let repoRelayProbe: ProbeResult = { state: "unknown" };
let diskProbe: ProbeResult & { disk?: DiskUsage } = { state: "unknown" };

export function classifyDiskUsage(usedPercent: number): HealthState {
  if (usedPercent >= DISK_CRITICAL_PERCENT) return "down";
  if (usedPercent >= DISK_WARNING_PERCENT) return "stale";
  return "ok";
}

/**
 * このプロセスが動いている本番ホストのファイルシステムを測る。
 * 開発機（.220）から本番機（.200）へ問い合わせるものではなく、.200へデプロイされた
 * biorhythm_server が自分自身を測る。DB等が別mountなら監視パスだけ差し替えられる。
 */
async function probeDiskUsage(): Promise<ProbeResult & { disk?: DiskUsage }> {
  const path = process.env.BIORHYTHM_DISK_PATH?.trim() || "/";
  try {
    const stats = await statfs(path);
    const totalBytes = stats.blocks * stats.bsize;
    const rawAvailableBytes = stats.bavail * stats.bsize;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(rawAvailableBytes)) {
      throw new Error("filesystem returned invalid capacity");
    }
    const availableBytes = Math.min(totalBytes, Math.max(0, rawAvailableBytes));
    const usedBytes = totalBytes - availableBytes;
    const usedPercent = Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100));
    const checkedAt = new Date().toISOString();
    return {
      state: classifyDiskUsage(usedPercent),
      lastOkAt: checkedAt,
      disk: { totalBytes, usedBytes, availableBytes, usedPercent },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      state: "down",
      lastOkAt: diskProbe.lastOkAt,
      lastError: `Disk probe failed: ${message.slice(0, 240)}`,
    };
  }
}

interface LatestCommit {
  cid: string;
  rev: string;
}

interface DidDocument {
  service?: Array<{
    id?: string;
    type?: string;
    serviceEndpoint?: string;
  }>;
}

interface RelayHostStatus {
  status?: string;
}

async function fetchJson<T>(url: URL): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await safeFetch(url.toString(), { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

const xrpcUrl = (base: string, method: string, params: Record<string, string>): URL => {
  const url = new URL(`/xrpc/${method}`, base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
};

export function classifyRepoRelay(
  pds: LatestCommit,
  relay: LatestCommit,
  hostStatus: string | undefined,
): HealthState {
  if (hostStatus !== "active") return "down";
  return pds.cid === relay.cid && pds.rev === relay.rev ? "ok" : "down";
}

/** botたんの実リポジトリを使い、PDSからRelayまでcommitが届いているか確認する。 */
async function probeRepoRelay(): Promise<ProbeResult> {
  const did = process.env.BSKY_DID ?? process.env.NAGI_BOT_DID;
  if (!did) return { state: "unconfigured" };

  try {
    if (!did.startsWith("did:plc:")) throw new Error("unsupported monitored DID method");
    const plcResponse = await fetchPlcDocument(did, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!plcResponse.ok) throw new Error(`HTTP ${plcResponse.status}`);
    const document = (await plcResponse.json()) as DidDocument;
    const pds = document.service?.find(
      (entry) => entry.id === "#atproto_pds" || entry.type === "AtprotoPersonalDataServer",
    )?.serviceEndpoint;
    if (!pds) throw new Error("monitored DID has no PDS endpoint");

    const hostname = new URL(pds).hostname;
    const commitParams = { did };
    const [pdsCommit, relayCommit, relayHost] = await Promise.all([
      fetchJson<LatestCommit>(xrpcUrl(pds, "com.atproto.sync.getLatestCommit", commitParams)),
      fetchJson<LatestCommit>(
        xrpcUrl(RELAY_URL, "com.atproto.sync.getLatestCommit", commitParams),
      ),
      fetchJson<RelayHostStatus>(
        xrpcUrl(RELAY_URL, "com.atproto.sync.getHostStatus", { hostname }),
      ),
    ]);

    let state = classifyRepoRelay(pdsCommit, relayCommit, relayHost.status);
    if (state === "down" && relayHost.status === "active") {
      // 並行取得した瞬間に新commitが入る競合だけは、PDS→Relayの順で再取得して除外する。
      const latestPds = await fetchJson<LatestCommit>(
        xrpcUrl(pds, "com.atproto.sync.getLatestCommit", commitParams),
      );
      const latestRelay = await fetchJson<LatestCommit>(
        xrpcUrl(RELAY_URL, "com.atproto.sync.getLatestCommit", commitParams),
      );
      state = classifyRepoRelay(latestPds, latestRelay, relayHost.status);
    }

    if (state !== "ok") {
      return {
        state,
        lastOkAt: repoRelayProbe.lastOkAt,
        lastError:
          relayHost.status !== "active"
            ? `Relay reports PDS host as ${relayHost.status ?? "unknown"}`
            : "Relay latest commit is behind the PDS",
      };
    }

    return { state: "ok", lastOkAt: new Date().toISOString() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      state: "stale",
      lastOkAt: repoRelayProbe.lastOkAt,
      lastError: `PDS/Relay probe failed: ${message.slice(0, 240)}`,
    };
  }
}

/**
 * ローカル LLM（Ollama の OpenAI 互換エンドポイント）への疎通確認。
 * `OLLAMA_BASE_URL` は `.../v1` まで含む前提（predefinedAffirmation.ts と同じ）。
 */
async function probeLocalLlm(): Promise<ProbeResult> {
  const baseUrl = process.env.OLLAMA_BASE_URL;
  if (!baseUrl) return { state: "unconfigured" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    // 内部ネットワークの固定アドレスなので safeFetch（SSRF 対策）は通さない。
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { state: "down", lastError: `HTTP ${response.status}` };
    }
    void warnOnContextLengthDrift(baseUrl);
    return { state: "ok", lastOkAt: new Date().toISOString() };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "down", lastError: message.slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * サーバが実際に使っている num_ctx と、こちらの予算計算が前提にしている値のズレを見張る。
 *
 * クライアントは num_ctx を送らない（サーバの OLLAMA_CONTEXT_LENGTH が唯一の源）ので、
 * 揃え忘れで runner が作り直される事故はもう起きない。代わりに、サーバ側だけ変えられると
 * ollamaBudget.ts の予算計算が実際とずれる。大きすぎればプロンプトが num_ctx を溢れて
 * リプライが空文字になり、小さすぎれば無駄に切り詰める。どちらも例外は出ないので
 * 気付けない。ここで能動的に気付く。
 *
 * 疎通確認のついでなので、失敗しても握り潰す（監視のために監視を壊さない）。
 * モデル未ロードのときは `models` が空なので、その回は黙って見送る。
 */
let lastContextDriftWarnAt = 0;
async function warnOnContextLengthDrift(baseUrl: string): Promise<void> {
  // 毎回の疎通ごとに出すとログが埋まる。1時間に1回で十分気付ける。
  if (Date.now() - lastContextDriftWarnAt < 60 * 60 * 1_000) return;
  try {
    const response = await fetch(`${ollamaNativeUrl(baseUrl)}/api/ps`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return;
    const data = (await response.json()) as {
      models?: { model?: string; context_length?: number }[];
    };
    const expected = ollamaTextContextLength();
    for (const loaded of data.models ?? []) {
      const actual = loaded.context_length;
      if (typeof actual !== "number" || actual === expected) continue;
      lastContextDriftWarnAt = Date.now();
      console.warn(
        `[WARN][OLLAMA_CTX] サーバの num_ctx が ${actual}、こちらの予算計算は ${expected} を前提にしている` +
          `（model=${loaded.model ?? "?"}）。systemd の OLLAMA_CONTEXT_LENGTH と ` +
          `OLLAMA_TEXT_CONTEXT_LENGTH を揃えること。`,
      );
      return;
    }
  } catch {
    // 監視のついでなので握り潰す。
  }
}

/**
 * 検索 gateway の疎通。自分で立てているサービスなので能動プローブにできる。
 * /healthz と /stats は Web 検索 API を呼ばないので、無料枠は減らない。
 *
 * `SEARXNG_BASE_URL` は LAN/loopback の固定アドレスなので safeFetch（SSRF 対策）は
 * 通さない。通すとプライベートアドレスとして自分の検索基盤が弾かれる。
 */
async function probeSearxng(): Promise<ProbeResult> {
  const baseUrl = process.env.SEARXNG_BASE_URL;
  if (!baseUrl) return { state: "unconfigured" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/healthz`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { state: "down", lastError: `HTTP ${response.status}` };
    }
    return { state: "ok", lastOkAt: new Date().toISOString() };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: "down", lastError: message.slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

type SearchBudget = { day?: string; used?: Record<string, number>; limits?: Record<string, number> };

/**
 * 検索 gateway の /stats にある、Web 検索 API の今日の使用量（2026-11-19 に SearXNG から切り替え）。
 * 使い切っても壊れてはいない（翌0時 JST に戻り、その間は Wikipedia だけで調べる）ので stale にする。
 */
export function searchBudgetHealthPart(budget: SearchBudget | undefined): HealthPart {
  const name = "検索の無料枠";
  const limits = Object.entries(budget?.limits ?? {});
  if (!limits.length) return { name, state: "unknown" };
  const usage = limits.map(([provider, limit]) => `${provider} ${budget?.used?.[provider] ?? 0}/${limit}`).join("、");
  const left = limits.some(([provider, limit]) => (budget?.used?.[provider] ?? 0) < limit);
  return left
    ? { name, state: "ok", message: `今日 ${usage}` }
    : { name, state: "stale", lastError: `今日の無料枠を使い切った（${usage}）。翌0時に戻る` };
}

async function probeSearchBudget(): Promise<HealthPart> {
  const baseUrl = process.env.SEARXNG_BASE_URL;
  if (!baseUrl) return { name: "検索の無料枠", state: "unconfigured" };
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/stats`, {
      headers: process.env.SEARXNG_API_KEY ? { Authorization: `Bearer ${process.env.SEARXNG_API_KEY}` } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return { name: "検索の無料枠", state: "unknown", lastError: `HTTP ${response.status}` };
    const stats = await response.json() as { budget?: SearchBudget };
    return searchBudgetHealthPart(stats.budget);
  } catch (e) {
    return { name: "検索の無料枠", state: "unknown", lastError: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}

/** ハートビート1件を、UI に渡す形へ整える。 */
function partFromHeartbeat(
  name: string,
  record: HeartbeatRecord | undefined,
  freshMs = DEFAULT_FRESH_MS,
  downMs = DEFAULT_DOWN_MS,
): HealthPart {
  const state = classifyHeartbeat(record, { freshMs, downMs });
  return {
    name,
    state,
    ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    // 直近が成功なら、過去のエラー文言は出さない（古い障害が残り続けて見える）。
    ...(state !== "ok" && record?.lastError ? { lastError: record.lastError } : {}),
  };
}

function partFromProbe(name: string, probe: ProbeResult): HealthPart {
  return {
    name,
    state: probe.state,
    ...(probe.lastOkAt ? { lastOkAt: probe.lastOkAt } : {}),
    ...(probe.lastError ? { lastError: probe.lastError } : {}),
  };
}

/** 高トラフィックのBluesky購読で、openだけでなくcommitも継続受信しているかを見る。 */
export function jetstreamActivityPart(
  record: HeartbeatRecord | undefined,
  now = Date.now(),
): HealthPart {
  const raw = record?.detail?.lastEventAt;
  const eventAt = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(eventAt)) {
    return { name: "Jetstream events", state: "unknown" };
  }

  const age = now - eventAt;
  const state: HealthState =
    age <= JETSTREAM_FRESH_MS ? "ok" : age <= JETSTREAM_DOWN_MS ? "stale" : "down";
  return {
    name: "Jetstream events",
    state,
    lastOkAt: new Date(eventAt).toISOString(),
    ...(state !== "ok" ? { lastError: "No recent commit events received" } : {}),
  };
}

/**
 * AppView が今どの Jetstream インスタンスを見ているか。
 *
 * 接続先は候補リストの中で自動的に切り替わるので、切り替わったこと自体に気づけないと
 * 「繋がってはいるが本命が死んでいる」状態を見逃す。ホスト名と切替回数だけを出す。
 */
export function jetstreamEndpointPart(
  record: HeartbeatRecord | undefined,
): HealthPart {
  const endpoint = record?.detail?.endpoint;
  if (typeof endpoint !== "string") {
    return { name: "AppView 接続先", state: "unknown" };
  }
  let host = endpoint;
  try {
    host = new URL(endpoint).host;
  } catch {
    // 解釈できない値はそのまま見せる。
  }
  const rotations = Number(record?.detail?.rotations ?? 0);
  const rotated = Number.isFinite(rotations) && rotations > 0;
  return {
    name: `AppView 接続先: ${host}`,
    // 切り替え履歴は現在の異常判定には使わない。
    state: "ok",
    ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    ...(rotated ? { message: `接続先の切り替え履歴: ${rotations}回` } : {}),
  };
}

/** botたんの書き込みが Jetstream から届くまでの遅れが、これを超えたら注意表示にする。 */
const BOT_WRITE_LAG_WARN_MS = 60_000;

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/** 遅延測定が「いまの状態」として通用する期間。 */
const BOT_WRITE_LAG_RECENT_MS = 300_000;

/**
 * AppView の Jetstream が実際に追いついているか。
 *
 * 接続の生死（servicePart）だけでは「繋がっているが数十分遅れて配っている」状態を
 * 見逃す（2026-10-01 に約52分）。AppView は botたんの書き込みを目印に、取り込み依頼から
 * Jetstream 到着までの時間を測ってハートビートに載せているので、それを出す。
 *
 * 測定は botたんが Nagi に書いたときにしか起きないので、5分で古いとみなすだけだと
 * 書き込みの無い時間帯はほぼ「まだわからない」になる。そこで、ハートビートが新しく
 * 未着の目印も無い（＝待たされている書き込みが1件も無い）なら、最後の測定が正常だった限り
 * ok とする。遅延が起きれば次の書き込みが oldestPendingMs に現れ、1分で stale になる。
 */
export function appviewDeliveryLagPart(
  record: HeartbeatRecord | undefined,
  now = Date.now(),
): HealthPart {
  const name = "AppView 配送遅延";
  const detail = record?.detail ?? {};
  const pending = Number(detail.oldestPendingMs);
  const lag = Number(detail.lastBotWriteLagMs);
  if (Number.isFinite(pending) && pending > BOT_WRITE_LAG_WARN_MS) {
    return {
      name,
      state: "stale",
      lastError: `botたんの書き込みが${minutes(pending)}分届いていません`,
    };
  }
  const measuredAt = typeof detail.lastBotWriteSeenAt === "string" ? detail.lastBotWriteSeenAt : undefined;
  const measuredMs = measuredAt ? Date.parse(measuredAt) : Number.NaN;
  const recent = Number.isFinite(measuredMs) && now - measuredMs <= BOT_WRITE_LAG_RECENT_MS;
  if (recent && Number.isFinite(lag)) {
    if (lag > BOT_WRITE_LAG_WARN_MS) {
      return {
        name,
        state: "stale",
        lastError: `直近のbotたんの書き込みは${minutes(lag)}分遅れて届きました（測定: ${measuredAt}）`,
      };
    }
    return { name, state: "ok", lastOkAt: measuredAt };
  }

  // ここからは測定が古いか、まだ無い。待ち中の目印が無いことを確かめられるときだけ ok。
  const heartbeatFresh =
    classifyHeartbeat(record, { freshMs: JETSTREAM_FRESH_MS, downMs: JETSTREAM_DOWN_MS, now }) === "ok";
  // 期限切れの目印は上で stale にしている。ここで pendingBotWrites が読めれば、
  // 待ち中のものがあっても1分以内＝まだ遅延ではない。古い AppView はこの値を出さない。
  const watchReporting = Number.isFinite(Number(detail.pendingBotWrites));
  const lastLagFine = !Number.isFinite(lag) || lag <= BOT_WRITE_LAG_WARN_MS;
  if (heartbeatFresh && watchReporting && lastLagFine) {
    return {
      name,
      state: "ok",
      ...(Number.isFinite(measuredMs) ? { lastOkAt: measuredAt } : {}),
      message: Number.isFinite(lag) && Number.isFinite(measuredMs)
        ? `直近の測定: ${Math.round(lag / 1000)}秒で到着（${measuredAt}）。遅れている書き込みはありません`
        : "まだ測定していませんが、遅れている書き込みはありません",
    };
  }
  if (!Number.isFinite(lag)) return { name, state: "unknown" };
  return { name, state: "unknown", message: measuredAt
    ? `直近の配送測定: ${measuredAt}（現在の遅延は未確認）` : "配送測定時刻が不明です" };
}

/**
 * 投稿済みなのに AppView に載っていない botたんの返信。
 *
 * 返信は投稿直後に取り込みを依頼するので通常は0件。AppView のワーカーが見つけ次第
 * 回収するが、0 でないこと自体が即時反映の経路の故障を示すので注意表示にする。
 */
export function botReplyIndexPart(
  record: HeartbeatRecord | undefined,
): HealthPart {
  const name = "botたん返信の反映";
  const count = Number(record?.detail?.unindexedBotReplies);
  if (!Number.isFinite(count)) return { name, state: "unknown" };
  if (count === 0) {
    return {
      name,
      state: "ok",
      ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    };
  }
  const oldest = Number(record?.detail?.oldestUnindexedReplyMs);
  return {
    name,
    state: "stale",
    lastError:
      `${count}件が AppView に未反映` +
      (Number.isFinite(oldest) ? `（最古 ${minutes(oldest)}分前）` : ""),
  };
}

/**
 * 並べた AppView API（nagi-appview-api-1 / -2、#274）をまとめて1行にする。
 * 1本でも生きていれば応答は続くので、全部落ちたときだけ down、一部なら stale。
 */
export function appviewApiPart(
  records: Array<[instance: string, record: HeartbeatRecord | undefined]>,
): HealthPart {
  const name = "Nagi AppView API";
  const parts = records.map(([instance, record]) => ({
    instance,
    part: partFromHeartbeat(name, record),
  }));
  const states = parts.map(({ part }) => part.state);
  const state: HealthState = states.every((value) => value === "ok")
    ? "ok"
    : states.every((value) => value === "unknown")
      ? "unknown"
      : states.some((value) => value === "ok" || value === "stale")
        ? "stale"
        : "down";
  const lastOkAt = parts
    .map(({ part }) => part.lastOkAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const failing = parts.filter(({ part }) => part.state !== "ok");
  return {
    name,
    state,
    ...(lastOkAt ? { lastOkAt } : {}),
    ...(state !== "ok" && failing.length
      ? {
          lastError: failing
            .map(({ instance, part }) => `${instance}: ${part.lastError ?? part.state}`)
            .join(" / "),
        }
      : {}),
  };
}

/**
 * Nagi AppView の行。#274 で indexer と API に分けた後はそれぞれのハートビートを見る。
 * 分離前（1プロセス）のハートビート nagi-appview しか無ければ、従来どおり1行で出す。
 */
export function appviewParts(get: (service: HealthService) => HeartbeatRecord | undefined): HealthPart[] {
  const indexer = get("nagi-appview-indexer");
  const api1 = get("nagi-appview-api-1");
  const api2 = get("nagi-appview-api-2");
  if (!indexer && !api1 && !api2) {
    return [
      servicePart("Nagi AppView", get("nagi-appview"), get("jetstream-appview")),
      botReplyIndexPart(get("nagi-appview")),
    ];
  }
  return [
    servicePart("Nagi AppView indexer", indexer, get("jetstream-appview")),
    appviewApiPart([
      ["api-1", api1],
      ["api-2", api2],
    ]),
    botReplyIndexPart(indexer),
  ];
}

const inGroup = (group: HealthPartGroup, part: HealthPart): HealthPart => ({ ...part, group });

const tile = (parts: HealthPart[]): HealthTileStatus => ({
  state: worstState(parts.map((part) => part.state)),
  parts,
});

/** プロセスと、そのプロセスが所有するJetstream接続の悪いほうをサービス状態にする。 */
export function servicePart(
  name: string,
  process: HeartbeatRecord | undefined,
  jetstream: HeartbeatRecord | undefined,
): HealthPart {
  const processPart = partFromHeartbeat(name, process);
  const streamPart = partFromHeartbeat(
    name,
    jetstream,
    JETSTREAM_FRESH_MS,
    JETSTREAM_DOWN_MS,
  );
  const state = worstState([processPart.state, streamPart.state]);
  const okTimes = [processPart.lastOkAt, streamPart.lastOkAt]
    .filter((value): value is string => Boolean(value))
    .sort();
  return {
    name,
    state,
    // 両方が揃っている場合は古いほう＝弱い側の最終成功を示す。
    ...(okTimes[0] ? { lastOkAt: okTimes[0] } : {}),
    ...(state !== "ok" && (streamPart.lastError || processPart.lastError)
      ? { lastError: streamPart.lastError ?? processPart.lastError }
      : {}),
  };
}

/**
 * 3コンシューマーのどれかが接続中なら上流は到達可能。
 * 一部だけ切れている問題はbotServer側の該当サービスへ出し、ここでは外部依存だけを表す。
 */
export function upstreamPart(parts: HealthPart[]): HealthPart {
  const states = parts.map((part) => part.state);
  const state: HealthState = states.includes("ok")
    ? "ok"
    : states.every((value) => value === "down")
      ? "down"
      : states.some((value) => value === "down" || value === "stale")
        ? "stale"
        : "unknown";
  const lastOkAt = parts
    .map((part) => part.lastOkAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  return {
    name: "Upstream WebSocket",
    state,
    ...(lastOkAt ? { lastOkAt } : {}),
    ...(state === "down"
      ? { lastError: parts.map((part) => part.lastError).find(Boolean) }
      : {}),
  };
}

const RECOVERY_LABELS: Record<string, string> = {
  idle: "監視中", capacity: "GPU容量待ち", stabilizing: "GPU容量の安定確認中",
  cooldown: "再試行待ち", recovering: "再ロード中", recovered: "全GPU配置に復旧",
  failed: "復旧失敗・再試行待ち", blocked: "連続失敗・自動回復停止", disabled: "自動回復無効",
};
export function ollamaPlacementPart(record: HeartbeatRecord | undefined): HealthPart {
  const name = "Ollama モデル配置";
  const id = "ollama-placement";
  const freshness = classifyHeartbeat(record);
  if (freshness !== "ok") return { id, name, state: freshness,
    ...(record?.lastError ? { lastError: record.lastError } : {}) };
  const detail = record?.detail ?? {};
  const percent = detail.gpuPercent;
  if (detail.placement === "unloaded") return { id, name, state: "unknown", message: "モデル未ロード" };
  if (detail.placement === "error") return { id, name, state: "stale", lastError: String(detail.lastResult ?? "配置取得失敗") };
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100
      || !["mixed", "gpu"].includes(String(detail.placement))) return { id, name, state: "unknown" };
  const recovery = RECOVERY_LABELS[String(detail.recovery)] ?? "回復状態不明";
  const message = `CPU ${100 - percent}% / GPU ${percent}%（メモリ配置）・${recovery}`;
  return { id, name, state: percent === 100 && detail.recovery !== "recovering" ? "ok" : "stale", message,
    ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    ...(Number(detail.failures) > 0 && typeof detail.lastResult === "string"
      ? { lastError: detail.lastResult } : {}) };
}

let cached: HealthSnapshot | null = null;

/** 直近のプローブ結果とハートビートから、ダッシュボードの状態を組み立てる。 */
export async function buildHealthSnapshot(): Promise<HealthSnapshot> {
  const heartbeats = await readHeartbeats();
  const get = (service: HealthService) => heartbeats.get(service);
  const bskyStream = partFromHeartbeat(
    "Bluesky botたん",
    get("jetstream-bsky"),
    JETSTREAM_FRESH_MS,
    JETSTREAM_DOWN_MS,
  );
  const nagiStream = partFromHeartbeat(
    "Nagi botたん",
    get("jetstream-nagi"),
    JETSTREAM_FRESH_MS,
    JETSTREAM_DOWN_MS,
  );
  const appviewStream = partFromHeartbeat(
    "Nagi AppView",
    get("jetstream-appview"),
    JETSTREAM_FRESH_MS,
    JETSTREAM_DOWN_MS,
  );

  const snapshot: HealthSnapshot = {
    checkedAt: new Date().toISOString(),
    jetstream: tile([
      inGroup("shared", upstreamPart([bskyStream, nagiStream, appviewStream])),
      inGroup("shared", partFromProbe("PDS → Relay", repoRelayProbe)),
      inGroup("bsky", jetstreamActivityPart(get("jetstream-bsky"))),
      inGroup("nagi", jetstreamEndpointPart(get("jetstream-appview"))),
      inGroup("nagi", appviewDeliveryLagPart(get("jetstream-appview"))),
    ]),
    botServer: tile([
      inGroup("bsky", servicePart("Bluesky botたん", get("bsky-bot"), get("jetstream-bsky"))),
      inGroup("nagi", servicePart("Nagi botたん", get("nagi-bot"), get("jetstream-nagi"))),
      ...appviewParts(get).map((part) => inGroup("nagi", part)),
    ]),
    localLlm: tile([partFromProbe("Ollama API", localLlmProbe), ollamaPlacementPart(get("ollama-placement"))]),
    webSearch: tile([partFromProbe("検索 gateway", searxngProbe), searchBudgetPart]),
    storage: {
      ...tile([partFromProbe("Disk", diskProbe)]),
      ...(diskProbe.disk ? { disk: diskProbe.disk } : {}),
    },
  };

  cached = snapshot;
  return snapshot;
}

/** 直近に組み立てた結果。WS のブロードキャストは毎回 DB を叩かずこれを使う。 */
export function getCachedHealthSnapshot(): HealthSnapshot | null {
  return cached;
}

export function startHealthMonitor(): () => void {
  const runProbes = async () => {
    [localLlmProbe, repoRelayProbe, searxngProbe, diskProbe, searchBudgetPart] = await Promise.all([
      probeLocalLlm(),
      probeRepoRelay(),
      probeSearxng(),
      probeDiskUsage(),
      probeSearchBudget(),
    ]);
    const snapshot = await buildHealthSnapshot();
    const [api, placement] = snapshot.localLlm.parts;
    if (api && placement) await checkLlmOutage(api, placement);
  };

  const timer = startWorkerLoop({ name: "BIO_HEALTH", intervalMs: PROBE_INTERVAL_MS, immediate: true, tick: runProbes });
  timer.unref();
  return () => clearInterval(timer);
}
