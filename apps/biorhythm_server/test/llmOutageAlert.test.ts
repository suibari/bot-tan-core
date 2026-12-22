import assert from "node:assert/strict";
import test from "node:test";
import { ollamaPlacementPart, type HealthPart } from "../src/healthMonitor.js";
import {
  OUTAGE_ALERT_MS,
  RECOVERY_STABLE_MS,
  classifyLlmAvailability,
  createOutageTracker,
  formatOutageMessage,
  markSent,
  opsAlertsAllowed,
  stepOutageTracker,
  type LlmAvailability,
} from "../src/llmOutageAlert.js";

const api = (state: HealthPart["state"], lastError?: string): HealthPart => ({
  id: "ollama-api",
  name: "Ollama API",
  state,
  ...(lastError ? { lastError } : {}),
});
const placementOk: HealthPart = { id: "ollama-placement", name: "Ollama モデル配置", state: "ok" };
const MIN = 60_000;

function placementWithGpu(gpuPercent: number): HealthPart {
  const at = new Date().toISOString();
  return ollamaPlacementPart({
    at,
    lastOkAt: at,
    detail: { placement: gpuPercent === 100 ? "gpu" : "mixed", gpuPercent, recovery: "idle" },
  });
}

test("API が落ちていれば down、診断は HTTP ステータスに限定する", () => {
  assert.deepEqual(classifyLlmAvailability(api("down", "HTTP 503"), placementOk), {
    availability: "down",
    reason: "Ollama API に繋がらない（HTTP 503）",
  });
  assert.deepEqual(classifyLlmAvailability(api("down", "fetch failed"), placementOk), {
    availability: "down",
    reason: "Ollama API に繋がらない",
  });
});

test("配置のハートビートが途絶えたら down", () => {
  const result = classifyLlmAvailability(api("ok"), { ...placementOk, state: "down" });
  assert.equal(result.availability, "down");
});

test("GPU 0% は down、混在は自動回復の担当なので up", () => {
  assert.equal(classifyLlmAvailability(api("ok"), placementWithGpu(0)).availability, "down");
  assert.equal(classifyLlmAvailability(api("ok"), placementWithGpu(60)).availability, "up");
  assert.equal(classifyLlmAvailability(api("ok"), placementWithGpu(100)).availability, "up");
});

test("API が未確認のうちは unknown", () => {
  assert.equal(classifyLlmAvailability(api("unknown"), placementOk).availability, "unknown");
});

function run(sequence: Array<[number, LlmAvailability]>) {
  const tracker = createOutageTracker();
  const events = [];
  for (const [at, availability] of sequence) {
    const event = stepOutageTracker(tracker, { availability, reason: "テスト" }, at);
    if (event) {
      events.push({ at, ...event });
      markSent(tracker, event);
    }
  }
  return events;
}

/** 30秒ごとの判定列を作る。 */
function timeline(segments: Array<[LlmAvailability, number]>, start = 0): Array<[number, LlmAvailability]> {
  const out: Array<[number, LlmAvailability]> = [];
  let t = start;
  for (const [availability, durationMs] of segments) {
    for (let end = t + durationMs; t < end; t += 30_000) out.push([t, availability]);
  }
  return out;
}

test("週次再起動（2分ダウン）は落ちた通知を出さず、復帰だけ知らせる", () => {
  const events = run(timeline([["up", 5 * MIN], ["down", 2 * MIN], ["up", 5 * MIN]]));
  assert.deepEqual(events.map((event) => event.kind), ["recovered"]);
  const [recovered] = events;
  assert.ok(recovered?.kind === "recovered");
  assert.equal(recovered.recoveredAt - recovered.downSince, 2 * MIN);
  assert.equal(recovered.alerted, false);
});

test("10分続くダウンで落ちた通知を1回だけ出し、戻ったら復帰を知らせる", () => {
  const events = run(timeline([["down", 30 * MIN], ["up", 5 * MIN]]));
  assert.deepEqual(events.map((event) => event.kind), ["down", "recovered"]);
  assert.equal(events[0]?.at, OUTAGE_ALERT_MS);
});

test("一瞬の取りこぼし（1分未満）は何も通知しない", () => {
  const events = run(timeline([["up", 2 * MIN], ["down", 30_000], ["up", 5 * MIN]]));
  assert.deepEqual(events, []);
});

test("起動途中の行ったり来たりでは復帰を確定しない", () => {
  const events = run(timeline([["down", 3 * MIN], ["up", 30_000], ["down", 30_000], ["up", 5 * MIN]]));
  assert.equal(events.length, 1);
  const [recovered] = events;
  assert.ok(recovered?.kind === "recovered");
  assert.equal(recovered.downSince, 0);
  assert.equal(recovered.recoveredAt, 4 * MIN);
  assert.equal(recovered.at, 4 * MIN + RECOVERY_STABLE_MS);
});

test("落ちた通知の送信に失敗したら次の判定で再送する", () => {
  const tracker = createOutageTracker();
  assert.equal(stepOutageTracker(tracker, { availability: "down", reason: "x" }, 0), null);
  const first = stepOutageTracker(tracker, { availability: "down", reason: "x" }, OUTAGE_ALERT_MS);
  assert.equal(first?.kind, "down");
  // markSent を呼ばない＝送信失敗
  const retry = stepOutageTracker(tracker, { availability: "down", reason: "x" }, OUTAGE_ALERT_MS + 30_000);
  assert.equal(retry?.kind, "down");
  markSent(tracker, retry!);
  assert.equal(stepOutageTracker(tracker, { availability: "down", reason: "x" }, OUTAGE_ALERT_MS + 60_000), null);
});

test("unknown は状態を動かさない", () => {
  const events = run([
    [0, "down"],
    [5 * MIN, "unknown"],
    [OUTAGE_ALERT_MS, "down"],
  ]);
  assert.deepEqual(events.map((event) => event.kind), ["down"]);
});

test("通知文にダウン時間を入れる", () => {
  const text = formatOutageMessage({ kind: "recovered", downSince: 0, recoveredAt: 134_000, alerted: false }, 200_000);
  assert.match(text, /復帰しました/);
  assert.match(text, /2分14秒/);
});

test("開発環境では明示しない限り通知しない", () => {
  assert.equal(opsAlertsAllowed({ NODE_ENV: "production" }), true);
  assert.equal(opsAlertsAllowed({ NODE_ENV: "development" }), false);
  assert.equal(opsAlertsAllowed({}), false);
  assert.equal(opsAlertsAllowed({ NODE_ENV: "development", ALLOW_DEV_OPS_ALERTS: "true" }), true);
});
