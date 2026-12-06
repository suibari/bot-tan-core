import assert from "node:assert/strict";
import test from "node:test";
import { checkLlmOutage, OUTAGE_ALERT_MS, RECOVERY_STABLE_MS } from "../src/llmOutageAlert.js";

test("Discord の送信確認があったときだけダウン通知を送信済みにする", async (t) => {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  process.env = {
    NODE_ENV: "production",
    OPS_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1234567890/synthetic-token?thread_id=98765&wait=false",
  };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const timeout = t.mock.method(AbortSignal, "timeout", (_ms: number) => new AbortController().signal);
  const statuses = [204, 503, 200, 503];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, _init: RequestInit) =>
    new Response(null, { status: statuses.shift() }));
  const apiDown = { name: "API", state: "down" } as const;
  const apiUp = { name: "API", state: "ok" } as const;
  const placement = { name: "配置", state: "ok" } as const;
  const interval = 30_000;

  await checkLlmOutage(apiDown, placement, 0);
  await checkLlmOutage(apiDown, placement, OUTAGE_ALERT_MS - 1);
  assert.equal(fetch.mock.callCount(), 0);
  for (let tick = 0; tick < 4; tick++) {
    await checkLlmOutage(apiDown, placement, OUTAGE_ALERT_MS + tick * interval);
  }
  assert.equal(fetch.mock.callCount(), 3);
  for (const call of fetch.mock.calls) {
    const [url, request] = call.arguments;
    assert.equal(url.searchParams.get("wait"), "true");
    assert.equal(url.searchParams.get("thread_id"), "98765");
    assert.ok(request.signal instanceof AbortSignal);
  }
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments[0]), [15_000, 15_000, 15_000]);

  const firstUp = OUTAGE_ALERT_MS + 5 * interval;
  await checkLlmOutage(apiUp, placement, firstUp);
  await checkLlmOutage(apiUp, placement, firstUp + RECOVERY_STABLE_MS - 1);
  assert.equal(fetch.mock.callCount(), 3);
  await checkLlmOutage(apiUp, placement, firstUp + RECOVERY_STABLE_MS);
  await checkLlmOutage(apiUp, placement, firstUp + RECOVERY_STABLE_MS + interval);
  assert.equal(fetch.mock.callCount(), 4);
  assert.match(JSON.parse(String(fetch.mock.calls[3]!.arguments[1].body)).content, /復帰しました/);
});
