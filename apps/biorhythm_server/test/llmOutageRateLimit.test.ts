import assert from "node:assert/strict";
import test from "node:test";
import { checkLlmOutage, OUTAGE_ALERT_MS, RECOVERY_STABLE_MS } from "../src/llmOutageAlert.js";

test("Discord の Retry-After 中は送信せず、復帰時刻は引き続き記録する", async (t) => {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  process.env = {
    NODE_ENV: "production",
    OPS_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1234567890/synthetic-token",
  };
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  let first = true;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => {
    if (!first) return new Response(null, { status: 200 });
    first = false;
    return new Response(null, { status: 429, headers: { "Retry-After": "120.5" } });
  });
  const apiDown = { name: "API", state: "down" } as const;
  const apiUp = { name: "API", state: "ok" } as const;
  const placement = { name: "配置", state: "ok" } as const;

  await checkLlmOutage(apiDown, placement, 0);
  await checkLlmOutage(apiDown, placement, OUTAGE_ALERT_MS);
  await checkLlmOutage(apiDown, placement, OUTAGE_ALERT_MS + 30_000);
  const firstUp = OUTAGE_ALERT_MS + 60_000;
  await checkLlmOutage(apiUp, placement, firstUp);
  await checkLlmOutage(apiUp, placement, firstUp + RECOVERY_STABLE_MS);
  assert.equal(fetch.mock.callCount(), 1);

  await checkLlmOutage(apiUp, placement, OUTAGE_ALERT_MS + 150_000);
  assert.equal(fetch.mock.callCount(), 2);
  assert.match(JSON.parse(String(fetch.mock.calls[1]!.arguments[1].body)).content, /ダウン 11分/);
});
