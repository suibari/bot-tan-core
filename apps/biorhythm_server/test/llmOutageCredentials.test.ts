import assert from "node:assert/strict";
import test from "node:test";
import { checkLlmOutage, OUTAGE_ALERT_MS } from "../src/llmOutageAlert.js";

test("通知の本文とログに上流や Webhook の資格情報を載せない", async (t) => {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  const webhook = "https://discord.com/api/webhooks/1234567890/synthetic-webhook-token";
  const upstreamSecret = "synthetic-upstream-secret";
  process.env = { NODE_ENV: "production", OPS_DISCORD_WEBHOOK_URL: webhook };
  const error = t.mock.method(console, "error", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => {
    throw new TypeError(`Mock fetch failed for ${webhook}`, { cause: new Error(webhook) });
  });
  const api = { name: "API", state: "down", lastError: `Malformed configured URL: ${upstreamSecret}` } as const;
  const placement = { name: "配置", state: "ok" } as const;

  await checkLlmOutage(api, placement, 0);
  await checkLlmOutage(api, placement, OUTAGE_ALERT_MS);

  assert.equal(fetch.mock.callCount(), 1);
  const body = JSON.parse(String(fetch.mock.calls[0]!.arguments[1].body));
  assert.match(body.content, /理由: Ollama API に繋がらない\n/);
  assert.ok(!body.content.includes(upstreamSecret));
  assert.equal(error.mock.callCount(), 1);
  assert.deepEqual(error.mock.calls[0]!.arguments, ["[ERROR][LLM_OUTAGE] down の通知に失敗: リクエストエラー"]);
});
