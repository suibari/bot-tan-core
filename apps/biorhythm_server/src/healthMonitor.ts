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
export type HealthTile = "jetstream" | "botServer" | "localLlm" | "webSearch" | "storage" | "fedi";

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

/**
 * 部品の安定 ID（#355）。表示名や AppView の接続先が変わっても変えない。
 *
 * bot-tan.com のステータス履歴（Cloudflare Worker が毎分 /health を取って D1 に残す）は
 * この ID を部品のキーにする。**一度公開した ID は変えないこと**。変えると、その部品の
 * 履歴がそこで切れる。ID はスナップショット全体（全タイル）で重ならないようにする。
 */
export const HEALTH_PART_IDS = {
  upstreamWebsocket: "upstream-websocket",
  pdsRelay: "pds-relay",
  jetstreamEvents: "jetstream-events",
  appviewJetstreamEndpoint: "appview-jetstream-endpoint",
  appviewDeliveryLag: "appview-delivery-lag",
  bskyBot: "bsky-bot",
  nagiBot: "nagi-bot",
  /** 分離前（#274 以前、role=all の1プロセス）の Nagi AppView。indexer とは別の部品として扱う。 */
  nagiAppview: "nagi-appview",
  nagiAppviewIndexer: "nagi-appview-indexer",
  nagiAppviewApi: "nagi-appview-api",
  botReplyIndex: "bot-reply-index",
  nagiPds: "nagi-pds",
  ollamaApi: "ollama-api",
  ollamaPlacement: "ollama-placement",
  searchGateway: "search-gateway",
  searchBudget: "search-budget",
  disk: "disk",
  /** Misskey 版 botたん（fedi_bot_server）のプロセス。自前の部品。 */
  fediBot: "fedi-bot",
  /** fedi-bot から接続先 Misskey サーバーへのストリーミング接続。上流の部品。 */
  misskeyStream: "misskey-stream",
} as const;

export type HealthPartId = (typeof HEALTH_PART_IDS)[keyof typeof HEALTH_PART_IDS];

export interface HealthPart {
  /** 安定 ID。HEALTH_PART_IDS のどれか。 */
  id: HealthPartId;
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
/** 利用者から見た Nagi PDS の公開URL。botたんの書き込み先を指す BOT_PDS_URL とは別物。 */
const NAGI_PDS_URL = "https://pds.nagi.nexus";

export interface ProbeResult {
  state: HealthState;
  lastOkAt?: string;
  lastError?: string;
}

let localLlmProbe: ProbeResult = { state: "unknown" };
let searxngProbe: ProbeResult = { state: "unknown" };
let searchBudgetPart: HealthPart = { id: HEALTH_PART_IDS.searchBudget, name: "検索の無料枠", state: "unknown" };
let repoRelayProbe: ProbeResult = { state: "unknown" };
let nagiPdsProbe: ProbeResult = { state: "unknown" };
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
 * Nagi PDS そのものが公開URLで応答しているか。2xx だけを ok とする。
 * pds-relay は Relay 側の問題でも down になるので、PDS の稼働はこちらで見る。
 */
export async function probeNagiPds({
  fetchImpl = safeFetch,
  previous = nagiPdsProbe,
  timeoutMs = PROBE_TIMEOUT_MS,
}: {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  previous?: ProbeResult;
  timeoutMs?: number;
} = {}): Promise<ProbeResult> {
  try {
    const response = await fetchImpl(`${NAGI_PDS_URL}/xrpc/_health`, {
      // 別ページへ転送された先の 200 を、PDS の応答と取り違えない。
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 本文は使わない。読み残すと safeFetch の接続が閉じないので捨てる。
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { state: "ok", lastOkAt: new Date().toISOString() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: "down", lastOkAt: previous.lastOkAt, lastError: message.slice(0, 300) };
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
  const id = HEALTH_PART_IDS.searchBudget;
  const name = "検索の無料枠";
  const limits = Object.entries(budget?.limits ?? {});
  if (!limits.length) return { id, name, state: "unknown" };
  const usage = limits.map(([provider, limit]) => `${provider} ${budget?.used?.[provider] ?? 0}/${limit}`).join("、");
  const left = limits.some(([provider, limit]) => (budget?.used?.[provider] ?? 0) < limit);
  return left
    ? { id, name, state: "ok", message: `今日 ${usage}` }
    : { id, name, state: "stale", lastError: `今日の無料枠を使い切った（${usage}）。翌0時に戻る` };
}

async function probeSearchBudget(): Promise<HealthPart> {
  const baseUrl = process.env.SEARXNG_BASE_URL;
  const id = HEALTH_PART_IDS.searchBudget;
  if (!baseUrl) return { id, name: "検索の無料枠", state: "unconfigured" };
  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/stats`, {
      headers: process.env.SEARXNG_API_KEY ? { Authorization: `Bearer ${process.env.SEARXNG_API_KEY}` } : {},
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return { id, name: "検索の無料枠", state: "unknown", lastError: `HTTP ${response.status}` };
    const stats = await response.json() as { budget?: SearchBudget };
    return searchBudgetHealthPart(stats.budget);
  } catch (e) {
    return { id, name: "検索の無料枠", state: "unknown", lastError: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}

/**
 * 部品を組み立てる途中の判定結果。ID も表示名も持たず、スナップショットへはそのまま出さない。
 * （上流の集約・サービスの合成・AppView API の束ねの材料にだけ使う。）
 */
export type PartReading = Pick<HealthPart, "state" | "lastOkAt" | "lastError">;

/** ハートビート1件を判定する。部品として出すときは呼び出し側で ID と表示名を付ける。 */
function partFromHeartbeat(
  record: HeartbeatRecord | undefined,
  freshMs = DEFAULT_FRESH_MS,
  downMs = DEFAULT_DOWN_MS,
): PartReading {
  const state = classifyHeartbeat(record, { freshMs, downMs });
  return {
    state,
    ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    // 直近が成功なら、過去のエラー文言は出さない（古い障害が残り続けて見える）。
    ...(state !== "ok" && record?.lastError ? { lastError: record.lastError } : {}),
  };
}

function partFromProbe(id: HealthPartId, name: string, probe: ProbeResult): HealthPart {
  return {
    id,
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
  const id = HEALTH_PART_IDS.jetstreamEvents;
  if (!Number.isFinite(eventAt)) {
    return { id, name: "Jetstream events", state: "unknown" };
  }

  const age = now - eventAt;
  const state: HealthState =
    age <= JETSTREAM_FRESH_MS ? "ok" : age <= JETSTREAM_DOWN_MS ? "stale" : "down";
  return {
    id,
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
  // 表示名には接続先ホストが入るが、ID は接続先が変わっても同じ。
  const id = HEALTH_PART_IDS.appviewJetstreamEndpoint;
  const endpoint = record?.detail?.endpoint;
  if (typeof endpoint !== "string") {
    return { id, name: "AppView 接続先", state: "unknown" };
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
    id,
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

/** 上流の Jetstream がbotたんの分だけ配っていないときの表示の頭。 */
export const UPSTREAM_JETSTREAM_TROUBLE = "上流（Jetstream）不調";
/** bot-only の根拠。Nagi の利用者の流量ではなく、Jetstream の配信そのものが進んでいること（#402）。 */
const UPSTREAM_STREAM_ADVANCING = "Jetstream の配信（イベント時刻）は進んでいますが";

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
  const id = HEALTH_PART_IDS.appviewDeliveryLag;
  const name = "AppView 配送遅延";
  const detail = record?.detail ?? {};
  const pending = Number(detail.oldestPendingMs);
  const lag = Number(detail.lastBotWriteLagMs);
  // Jetstream のイベント時刻（全イベントの time_us）は進んでいるのに、botたんの書き込みだけが
  // 届かない（#398、判定は #402 で Nagi の流量に頼らない形にした）。接続も受信も動いているので、
  // indexer ではなく上流（Jetstream）の不調として出す。イベント時刻ごと止まっているときは
  // AppView が stallScope: "all" で失敗を書くので、indexer の行が down になる。
  // AppView はこのときもハートビートを送り続けるので、indexer の行は ok のまま。
  // 判定は鮮度の確かなハートビートに限る（古い detail の stallScope で表示し続けない）。
  if (
    detail.stallScope === "bot-only" &&
    classifyHeartbeat(record, { freshMs: JETSTREAM_FRESH_MS, downMs: JETSTREAM_DOWN_MS, now }) === "ok"
  ) {
    return {
      id,
      name,
      state: "stale",
      lastError: Number.isFinite(pending)
        ? `${UPSTREAM_JETSTREAM_TROUBLE}: ${UPSTREAM_STREAM_ADVANCING}、botたんの書き込みが${minutes(pending)}分届いていません`
        : `${UPSTREAM_JETSTREAM_TROUBLE}: ${UPSTREAM_STREAM_ADVANCING}、botたんの書き込みが届いていません`,
    };
  }
  if (Number.isFinite(pending) && pending > BOT_WRITE_LAG_WARN_MS) {
    return {
      id,
      name,
      state: "stale",
      lastError: `botたんの書き込みが${minutes(pending)}分届いていません`,
    };
  }
  // AppView の目印はメモリにしか無く、再起動で消える。起動してから botたんの書き込みが
  // 届いたのを確かめるまでは、「待ち中の目印が無い」を正常の根拠にしない（#398）。
  // botWriteConfirmed を出さない古い AppView は、これまでどおりの判定に乗る。
  if (detail.botWriteConfirmed === false) {
    const startedAt = typeof detail.startedAt === "string" ? detail.startedAt : undefined;
    return {
      id,
      name,
      state: "unknown",
      message: startedAt
        ? `再起動後、到着をまだ確認していません（起動: ${startedAt}）`
        : "再起動後、到着をまだ確認していません",
    };
  }
  const measuredAt = typeof detail.lastBotWriteSeenAt === "string" ? detail.lastBotWriteSeenAt : undefined;
  const measuredMs = measuredAt ? Date.parse(measuredAt) : Number.NaN;
  const recent = Number.isFinite(measuredMs) && now - measuredMs <= BOT_WRITE_LAG_RECENT_MS;
  if (recent && Number.isFinite(lag)) {
    if (lag > BOT_WRITE_LAG_WARN_MS) {
      return {
        id,
        name,
        state: "stale",
        lastError: `直近のbotたんの書き込みは${minutes(lag)}分遅れて届きました（測定: ${measuredAt}）`,
      };
    }
    return { id, name, state: "ok", lastOkAt: measuredAt };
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
      id,
      name,
      state: "ok",
      ...(Number.isFinite(measuredMs) ? { lastOkAt: measuredAt } : {}),
      message: Number.isFinite(lag) && Number.isFinite(measuredMs)
        ? `直近の測定: ${Math.round(lag / 1000)}秒で到着（${measuredAt}）。遅れている書き込みはありません`
        : "まだ測定していませんが、遅れている書き込みはありません",
    };
  }
  if (!Number.isFinite(lag)) return { id, name, state: "unknown" };
  return { id, name, state: "unknown", message: measuredAt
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
  const id = HEALTH_PART_IDS.botReplyIndex;
  const name = "botたん返信の反映";
  const count = Number(record?.detail?.unindexedBotReplies);
  if (!Number.isFinite(count)) return { id, name, state: "unknown" };
  if (count === 0) {
    return {
      id,
      name,
      state: "ok",
      ...(record?.lastOkAt ? { lastOkAt: record.lastOkAt } : {}),
    };
  }
  const oldest = Number(record?.detail?.oldestUnindexedReplyMs);
  return {
    id,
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
  // インスタンスごとの判定は束ねる材料で、部品としては外へ出さない（PartReading）。
  const parts = records.map(([instance, record]) => ({
    instance,
    part: partFromHeartbeat(record),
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
    id: HEALTH_PART_IDS.nagiAppviewApi,
    name: "Nagi AppView API",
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
      servicePart(HEALTH_PART_IDS.nagiAppview, "Nagi AppView", get("nagi-appview"), get("jetstream-appview")),
      botReplyIndexPart(get("nagi-appview")),
    ];
  }
  return [
    servicePart(HEALTH_PART_IDS.nagiAppviewIndexer, "Nagi AppView indexer", indexer, get("jetstream-appview")),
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
  id: HealthPartId,
  name: string,
  process: HeartbeatRecord | undefined,
  jetstream: HeartbeatRecord | undefined,
): HealthPart {
  const processPart = partFromHeartbeat(process);
  const streamPart = partFromHeartbeat(
    jetstream,
    JETSTREAM_FRESH_MS,
    JETSTREAM_DOWN_MS,
  );
  const state = worstState([processPart.state, streamPart.state]);
  const okTimes = [processPart.lastOkAt, streamPart.lastOkAt]
    .filter((value): value is string => Boolean(value))
    .sort();
  return {
    id,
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
export function upstreamPart(parts: PartReading[]): HealthPart {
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
    id: HEALTH_PART_IDS.upstreamWebsocket,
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
  const id = HEALTH_PART_IDS.ollamaPlacement;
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

/**
 * fedi-bot を動かしている環境か。biorhythm_server が fedi-bot へ定期ポストを送る設定
 * （FEDI_BOT_SERVER_URL、または SCHEDULED_POST_TARGETS の fedi）があれば、動かしているとみなす。
 *
 * FEDI_BOT_SERVER_URL は ScheduledPostService で既定値（localhost:3005）を持つので、
 * 本番では書かずに SCHEDULED_POST_TARGETS=…,fedi だけで fedi-bot へ送っている。
 * URL だけを見ると、動いている fedi-bot を「使ってない」と出してしまう。
 */
export function isFediConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.FEDI_BOT_SERVER_URL?.trim()) return true;
  return (env.SCHEDULED_POST_TARGETS ?? "")
    .split(",")
    .some((target) => target.trim() === "fedi");
}

/**
 * fedibot（Misskey）の2部品。fedi-bot プロセス（自前）と Misskey ストリーミング接続（上流）。
 *
 * #398 と同じく、自前と上流を混ぜない。タイルの state は fedi-bot だけで決め、
 * Misskey サーバー側の不調では fedi タイルを悪くしない（misskey-stream は部品として別に出す）。
 * 設定が無い環境では、2部品とも unconfigured にする。
 */
export function fediTile(
  get: (service: HealthService) => HeartbeatRecord | undefined,
  configured: boolean,
): HealthTileStatus {
  if (!configured) {
    return {
      state: "unconfigured",
      parts: [
        { id: HEALTH_PART_IDS.fediBot, name: "fedibot（Misskey）", state: "unconfigured" },
        { id: HEALTH_PART_IDS.misskeyStream, name: "Misskey ストリーミング", state: "unconfigured" },
      ],
    };
  }
  const bot: HealthPart = {
    id: HEALTH_PART_IDS.fediBot,
    name: "fedibot（Misskey）",
    ...partFromHeartbeat(get("fedi-bot")),
  };
  // ping は30秒ごと、書き込みは60秒に1回なので、既定の90秒では揺れる。Jetstream と同じ接続の鮮度で見る。
  const stream: HealthPart = {
    id: HEALTH_PART_IDS.misskeyStream,
    name: "Misskey ストリーミング",
    ...partFromHeartbeat(get("misskey-stream"), JETSTREAM_FRESH_MS, JETSTREAM_DOWN_MS),
  };
  return { state: bot.state, parts: [bot, stream] };
}

let cached: HealthSnapshot | null = null;

/** composeHealthSnapshot に渡す、このプロセスが自分で測ったプローブの結果。 */
export interface HealthProbes {
  localLlm: ProbeResult;
  searxng: ProbeResult;
  searchBudget: HealthPart;
  repoRelay: ProbeResult;
  nagiPds: ProbeResult;
  disk: ProbeResult & { disk?: DiskUsage };
  /** fedi-bot を動かしている環境か（isFediConfigured）。プローブではなく設定の読み取り。 */
  fediConfigured: boolean;
}

/**
 * ハートビートとプローブの結果から、ダッシュボードの状態を組み立てる。DB も時計以外の
 * 外部状態も読まない純粋な組み立てで、部品の ID と並びはここで決まる。
 */
export function composeHealthSnapshot(
  get: (service: HealthService) => HeartbeatRecord | undefined,
  probes: HealthProbes,
  checkedAt = new Date().toISOString(),
): HealthSnapshot {
  const streams = [get("jetstream-bsky"), get("jetstream-nagi"), get("jetstream-appview")].map(
    (record) => partFromHeartbeat(record, JETSTREAM_FRESH_MS, JETSTREAM_DOWN_MS),
  );

  return {
    checkedAt,
    jetstream: tile([
      inGroup("shared", upstreamPart(streams)),
      inGroup("shared", partFromProbe(HEALTH_PART_IDS.pdsRelay, "PDS → Relay", probes.repoRelay)),
      inGroup("bsky", jetstreamActivityPart(get("jetstream-bsky"))),
      inGroup("nagi", jetstreamEndpointPart(get("jetstream-appview"))),
      inGroup("nagi", appviewDeliveryLagPart(get("jetstream-appview"))),
    ]),
    botServer: tile([
      inGroup("bsky", servicePart(HEALTH_PART_IDS.bskyBot, "Bluesky botたん", get("bsky-bot"), get("jetstream-bsky"))),
      inGroup("nagi", servicePart(HEALTH_PART_IDS.nagiBot, "Nagi botたん", get("nagi-bot"), get("jetstream-nagi"))),
      ...appviewParts(get).map((part) => inGroup("nagi", part)),
      inGroup("nagi", partFromProbe(HEALTH_PART_IDS.nagiPds, "Nagi PDS", probes.nagiPds)),
    ]),
    localLlm: tile([
      partFromProbe(HEALTH_PART_IDS.ollamaApi, "Ollama API", probes.localLlm),
      ollamaPlacementPart(get("ollama-placement")),
    ]),
    webSearch: tile([
      partFromProbe(HEALTH_PART_IDS.searchGateway, "検索 gateway", probes.searxng),
      probes.searchBudget,
    ]),
    storage: {
      ...tile([partFromProbe(HEALTH_PART_IDS.disk, "Disk", probes.disk)]),
      ...(probes.disk.disk ? { disk: probes.disk.disk } : {}),
    },
    fedi: fediTile(get, probes.fediConfigured),
  };
}

/** 直近のプローブ結果とハートビートから、ダッシュボードの状態を組み立てる。 */
export async function buildHealthSnapshot(): Promise<HealthSnapshot> {
  const heartbeats = await readHeartbeats();
  const snapshot = composeHealthSnapshot((service) => heartbeats.get(service), {
    localLlm: localLlmProbe,
    searxng: searxngProbe,
    searchBudget: searchBudgetPart,
    repoRelay: repoRelayProbe,
    nagiPds: nagiPdsProbe,
    disk: diskProbe,
    fediConfigured: isFediConfigured(),
  });
  cached = snapshot;
  return snapshot;
}

/** 直近に組み立てた結果。WS のブロードキャストは毎回 DB を叩かずこれを使う。 */
export function getCachedHealthSnapshot(): HealthSnapshot | null {
  return cached;
}

/** LLM 停止通知（llmOutageAlert）の判定に使う部品の ID。 */
const LLM_OUTAGE_PART_IDS = [HEALTH_PART_IDS.ollamaApi, HEALTH_PART_IDS.ollamaPlacement] as const;

export type LlmOutageParts =
  | { ok: true; api: HealthPart; placement: HealthPart }
  | { ok: false; missing: HealthPartId[] };

/**
 * LLM 停止通知に渡す2部品（ollama-api と ollama-placement）を ID で取り出す（#357）。
 * 並び順には頼らない。探すのは Nagi LLM タイル（localLlm）の中だけ。
 * 見つからない ID があれば ok: false と、足りない ID を返す。
 */
export function llmOutageParts(snapshot: Pick<HealthSnapshot, "localLlm">): LlmOutageParts {
  const byId = (id: HealthPartId) => snapshot.localLlm.parts.find((part) => part.id === id);
  const api = byId(HEALTH_PART_IDS.ollamaApi);
  const placement = byId(HEALTH_PART_IDS.ollamaPlacement);
  if (api && placement) return { ok: true, api, placement };
  return { ok: false, missing: LLM_OUTAGE_PART_IDS.filter((id) => !byId(id)) };
}

export interface MissingPartsLogStep {
  /** 次回へ持ち越す「見つからない状態にいるか」。 */
  missing: boolean;
  log?: { level: "warn" | "info"; message: string };
}

/**
 * 部品が見つからないときのログを抑える。判定は30秒ごとに回るので、見つからない状態へ
 * 入ったときに [WARN] を1回、見つかるようになったときに復帰を1行だけ出す。
 */
export function stepMissingPartsLog(wasMissing: boolean, missing: readonly HealthPartId[]): MissingPartsLogStep {
  if (missing.length > 0) {
    if (wasMissing) return { missing: true };
    return {
      missing: true,
      log: {
        level: "warn",
        message: `[WARN][LLM_OUTAGE] localLlm タイルに部品 ${missing.join(", ")} が無いので、停止通知の判定を見送る`,
      },
    };
  }
  if (!wasMissing) return { missing: false };
  return {
    missing: false,
    log: { level: "info", message: "[INFO][LLM_OUTAGE] localLlm タイルの部品が揃ったので、停止通知の判定を再開する" },
  };
}

let partsMissing = false;

export function startHealthMonitor(): () => void {
  const runProbes = async () => {
    [localLlmProbe, repoRelayProbe, searxngProbe, diskProbe, searchBudgetPart, nagiPdsProbe] = await Promise.all([
      probeLocalLlm(),
      probeRepoRelay(),
      probeSearxng(),
      probeDiskUsage(),
      probeSearchBudget(),
      probeNagiPds(),
    ]);
    const snapshot = await buildHealthSnapshot();
    const found = llmOutageParts(snapshot);
    const step = stepMissingPartsLog(partsMissing, found.ok ? [] : found.missing);
    partsMissing = step.missing;
    if (step.log?.level === "warn") console.warn(step.log.message);
    if (step.log?.level === "info") console.log(step.log.message);
    // 部品が見つからないときは判定を見送る。tracker を動かすと、部品が無いだけで
    // 「止まった」「戻った」を通知しかねない。
    if (found.ok) await checkLlmOutage(found.api, found.placement);
  };

  const timer = startWorkerLoop({ name: "BIO_HEALTH", intervalMs: PROBE_INTERVAL_MS, immediate: true, tick: runProbes });
  timer.unref();
  return () => clearInterval(timer);
}
