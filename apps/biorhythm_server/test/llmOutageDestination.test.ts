import assert from "node:assert/strict";
import test from "node:test";
import { checkLlmOutage, OUTAGE_ALERT_MS } from "../src/llmOutageAlert.js";

const api = { name: "API", state: "down" } as const;
const placement = { name: "配置", state: "ok" } as const;
const webhook = "https://discord.com/api/v10/webhooks/1234567890/synthetic-token";

test("運用通知は許可された環境の Discord Webhook にだけ送る", async (t) => {
  const previousEnv = process.env;
  t.after(() => { process.env = previousEnv; });
  process.env = { NODE_ENV: "production" };
  t.mock.method(console, "log", () => {});
  const logError = t.mock.method(console, "error", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, _init: RequestInit) =>
    new Response(null, { status: 200 }));

  await checkLlmOutage(api, placement, 0);
  const invalidUrls = [
    "not a URL synthetic-token",
    webhook.replace("https:", "http:"),
    webhook.replace("discord.com", "notifications.invalid"),
    webhook.replace("discord.com", "user@discord.com"),
    webhook.replace("/webhooks/", "/channels/"),
    `${webhook}#fragment`,
  ];
  for (const url of invalidUrls) {
    process.env.OPS_DISCORD_WEBHOOK_URL = url;
    await checkLlmOutage(api, placement, 0);
    await checkLlmOutage(api, placement, OUTAGE_ALERT_MS);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(logError.mock.calls.every((call) => call.arguments.length === 1 &&
    !String(call.arguments[0]).includes("synthetic-token")));

  process.env.OPS_DISCORD_WEBHOOK_URL = ` ${webhook} `;
  process.env.NODE_ENV = "test";
  await checkLlmOutage(api, placement, 0);
  await checkLlmOutage(api, placement, OUTAGE_ALERT_MS);
  assert.equal(fetch.mock.callCount(), 0);

  process.env.NODE_ENV = "development";
  process.env.ALLOW_DEV_OPS_ALERTS = "true";
  await checkLlmOutage(api, placement, 0);
  await checkLlmOutage(api, placement, OUTAGE_ALERT_MS);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, request] = fetch.mock.calls[0]!.arguments;
  assert.equal(`${url.origin}${url.pathname}`, webhook);
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
});
