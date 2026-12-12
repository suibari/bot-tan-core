import type { HealthPart } from "./healthMonitor.js";

/**
 * ローカル LLM 機（.220）が落ちたら Discord へ知らせる。
 *
 * LLM 機は毎週月曜 4:30 に自動再起動していて、BIOS 段階で固まり戻ってこないことがある。
 * 落ちた機械は自分では報告できないので、本番機（.200）のこのプロセスが外から見張る。
 *
 * - 落ちた通知は、ダウンが OUTAGE_ALERT_MS 続いたときだけ送る（週次再起動の2分では鳴らない）。
 * - 復帰の通知は、ダウンが RECOVERY_REPORT_MS 以上あれば落ちた通知の有無にかかわらず送る。
 *   週次再起動のたびに「復帰しました」が1通届くので、届かなければ通知経路ごと異常と分かる。
 * - 復帰はアップが RECOVERY_STABLE_MS 続いてから確定する。起動途中の行ったり来たりで鳴らさない。
 */

export const OUTAGE_ALERT_MS = 10 * 60_000;
export const RECOVERY_REPORT_MS = 60_000;
export const RECOVERY_STABLE_MS = 60_000;

export type LlmAvailability = "up" | "down" | "unknown";

/**
 * 「Ollama API」と「Ollama モデル配置」の2項目から、LLM 機が使える状態かを決める。
 *
 * - API が down → down（機械・Ollama が落ちている）。
 * - 配置のハートビートが down → down（LLM 機の監視サービスか本番 DB へのトンネルが止まっている。
 *   機械が落ちたときもここに出る）。
 * - 配置が GPU 0% → down（GPU が認識されず CPU だけで動いている。返信が実用にならない）。
 * - 配置の混在（GPU 一部）は自動回復の担当なので down にしない。
 */
export function classifyLlmAvailability(api: HealthPart, placement: HealthPart): {
  availability: LlmAvailability;
  reason?: string;
} {
  if (api.state === "down") {
    return { availability: "down", reason: `Ollama API に繋がらない（${api.lastError ?? "原因不明"}）` };
  }
  if (placement.state === "down") {
    return { availability: "down", reason: "モデル配置のハートビートが途絶えている（LLM 機の監視サービスかトンネルが停止）" };
  }
  if (placement.message?.startsWith("CPU 100% / GPU 0%")) {
    return { availability: "down", reason: "モデルが GPU に載っていない（CPU 100%）" };
  }
  if (api.state === "ok") return { availability: "up" };
  return { availability: "unknown" };
}

export interface OutageTracker {
  /** 連続ダウンの開始時刻。アップ中は null。 */
  downSince: number | null;
  /** 直近のダウン理由。通知文に使う。 */
  reason?: string;
  /** 落ちた通知を送り終えたか。送信に失敗したら次の判定で再送する。 */
  alerted: boolean;
  /** ダウン後に連続アップが始まった時刻。 */
  upSince: number | null;
}

export function createOutageTracker(): OutageTracker {
  return { downSince: null, alerted: false, upSince: null };
}

export type OutageEvent =
  | { kind: "down"; downSince: number; reason: string }
  | { kind: "recovered"; downSince: number; recoveredAt: number; alerted: boolean };

/**
 * 1回の判定結果を受けて状態を進め、送るべき通知を返す。
 * 送信の成否は `markSent` で戻す（down は成功するまで毎回返す）。
 */
export function stepOutageTracker(
  tracker: OutageTracker,
  observed: { availability: LlmAvailability; reason?: string },
  now: number,
): OutageEvent | null {
  // unknown（起動直後や設定なし）では状態を動かさない。
  if (observed.availability === "unknown") return null;

  if (observed.availability === "down") {
    tracker.upSince = null;
    if (tracker.downSince === null) {
      tracker.downSince = now;
      tracker.alerted = false;
    }
    tracker.reason = observed.reason ?? tracker.reason;
    if (!tracker.alerted && now - tracker.downSince >= OUTAGE_ALERT_MS) {
      return { kind: "down", downSince: tracker.downSince, reason: tracker.reason ?? "原因不明" };
    }
    return null;
  }

  // up
  if (tracker.downSince === null) return null;
  if (tracker.upSince === null) tracker.upSince = now;
  if (now - tracker.upSince < RECOVERY_STABLE_MS) return null;

  const event: OutageEvent | null =
    tracker.upSince - tracker.downSince >= RECOVERY_REPORT_MS || tracker.alerted
      ? { kind: "recovered", downSince: tracker.downSince, recoveredAt: tracker.upSince, alerted: tracker.alerted }
      : null;
  tracker.downSince = null;
  tracker.upSince = null;
  tracker.alerted = false;
  tracker.reason = undefined;
  return event;
}

export function markSent(tracker: OutageTracker, event: OutageEvent): void {
  if (event.kind === "down" && tracker.downSince === event.downSince) tracker.alerted = true;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}時間${m}分`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

function formatJst(ms: number): string {
  return new Date(ms).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
}

export function formatOutageMessage(event: OutageEvent, now: number): string {
  if (event.kind === "down") {
    return [
      `❌ **ローカルLLM機がダウンしています**（${formatDuration(now - event.downSince)}継続）`,
      `理由: ${event.reason}`,
      `開始: ${formatJst(event.downSince)}`,
    ].join("\n");
  }
  return [
    `✅ **ローカルLLM機が復帰しました**（ダウン ${formatDuration(event.recoveredAt - event.downSince)}）`,
    `${formatJst(event.downSince)} 〜 ${formatJst(event.recoveredAt)}`,
  ].join("\n");
}

/** 開発機の biorhythm_server が本番の通知先へ送らないための既定値。 */
export function opsAlertsAllowed(
  env: { NODE_ENV?: string; ALLOW_DEV_OPS_ALERTS?: string } = {
    NODE_ENV: process.env.NODE_ENV,
    ALLOW_DEV_OPS_ALERTS: process.env.ALLOW_DEV_OPS_ALERTS,
  },
): boolean {
  return env.NODE_ENV === "production" || env.ALLOW_DEV_OPS_ALERTS === "true";
}

const tracker = createOutageTracker();

function discordWebhookUrl(configured: string): URL | null {
  try {
    const url = new URL(configured);
    const isWebhookPath = /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(url.pathname);
    if (url.origin === "https://discord.com" && !url.username && !url.password && !url.hash && isWebhookPath) {
      return url;
    }
  } catch {
    // URL のパスに Webhook トークンがあるため、設定値も例外もログに残さない。
  }
  return null;
}

/**
 * ヘルス判定のたびに呼ぶ。通知先が無ければ何もしない。
 * 送信失敗はログだけ残し、down は次の判定で再送する（recovered は再送しない）。
 */
export async function checkLlmOutage(api: HealthPart, placement: HealthPart, now = Date.now()): Promise<void> {
  const configured = process.env.OPS_DISCORD_WEBHOOK_URL?.trim();
  if (!configured || !opsAlertsAllowed()) return;
  const webhook = discordWebhookUrl(configured);
  if (!webhook) {
    console.error("[ERROR][LLM_OUTAGE] Discord Webhook の設定が無効です");
    return;
  }

  const event = stepOutageTracker(tracker, classifyLlmAvailability(api, placement), now);
  if (!event) return;

  try {
    const response = await fetch(webhook, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: formatOutageMessage(event, now) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    markSent(tracker, event);
    console.log(`[INFO][LLM_OUTAGE] ${event.kind} を通知した`);
  } catch (error) {
    console.error(`[ERROR][LLM_OUTAGE] ${event.kind} の通知に失敗:`, error);
  }
}
