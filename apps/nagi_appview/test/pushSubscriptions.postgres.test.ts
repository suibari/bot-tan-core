import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const testUrl = process.env.NAGI_PUSH_TEST_DATABASE_URL;
if (testUrl) {
  assert.equal(new URL(testUrl).pathname, "/nagi_push_test");
  process.env.DATABASE_URL = testUrl;
} else process.env.DATABASE_URL = "postgres://user:pass@localhost:5432/nagi_push_test";
const skip = testUrl ? false : "NAGI_PUSH_TEST_DATABASE_URL が未設定";
const { client } = await import("@bsky-affirmative-bot/database");
const {
  invalidateInstallation,
  invalidateSubscription,
  listSubscriptions,
  markSubscriptionSuccess,
  refreshSubscription,
  upsertSubscription,
} = await import("../src/queries/pushSubscriptions.js");

const migration = (name: string) =>
  readFileSync(new URL(`../../../packages/database/drizzle/legacy/${name}`, import.meta.url), "utf8")
    .split("--> statement-breakpoint");
const prepare = fileURLToPath(new URL("../../../packages/database/scripts/prepareDrizzlePush.mjs", import.meta.url));
const runPrepare = () => promisify(execFile)(process.execPath, [prepare]);

before(async () => {
  if (!testUrl) return;
  await client`create schema if not exists nagi`;
  await client`drop table if exists nagi.push_subscriptions`;
  for (const name of [
    "0017_nagi_push_subscriptions.sql",
    "0053_nagi_push_installations.sql",
    "0118_push_subscription_locale.sql",
  ]) {
    for (const statement of migration(name)) await client.unsafe(statement);
  }
  const endpoint = "https://push.example/legacy";
  const did = "did:plc:legacy";
  await client`insert into nagi.push_subscriptions
    (endpoint, recipient_did, p256dh, auth)
    values (${endpoint}, ${did}, 'legacy-key', 'legacy-auth')`;
  const results = await Promise.all([runPrepare(), runPrepare()]);
  assert.equal(results.filter(({ stdout }) => stdout.includes("Widened push subscription primary key")).length, 1);
  assert.equal(results.filter(({ stdout }) => stdout.includes("Push subscription primary key is already compatible")).length, 1);
  assert.deepEqual(await listSubscriptions(did), [
    { endpoint, p256dh: "legacy-key", auth: "legacy-auth", locale: undefined },
  ]);
});
after(() => client.end());

const alice = "did:plc:push-alice";
const bob = "did:plc:push-bob";
const sub = (endpoint: string) => ({
  endpoint,
  keys: { p256dh: `p256dh-${endpoint}`, auth: `auth-${endpoint}` },
});
const installation = () => ({ installationId: randomUUID(), capability: randomUUID() });
const endpoints = async (did: string) => (await listSubscriptions(did)).map((s) => s.endpoint).sort();

test("同じ端末を複数アカウントが購読し、片方の操作がもう片方に及ばない", { skip }, async () => {
  const device = `https://push.example/${randomUUID()}`;
  const rotated = `https://push.example/${randomUUID()}`;
  const ia = installation();
  const ib = installation();

  assert.deepEqual(await upsertSubscription(alice, sub(device), ia), { registered: true });
  assert.deepEqual(await upsertSubscription(bob, sub(device), ib), { registered: true });
  assert.deepEqual(await endpoints(alice), [device]);
  assert.deepEqual(await endpoints(bob), [device]);

  // installationはアカウントごと。別DIDのinstallationで登録はできない。
  assert.deepEqual(await upsertSubscription(bob, sub(device), ia), {
    registered: false,
    reason: "installation_conflict",
  });

  await markSubscriptionSuccess(device, bob);
  const [aliceRow] = await client`select last_success_at from nagi.push_subscriptions
    where endpoint = ${device} and recipient_did = ${alice}`;
  assert.equal(aliceRow.last_success_at, null);

  // 購読鍵の更新はinstallationの行だけを移す。
  assert.deepEqual(await refreshSubscription(ia, sub(rotated)), { registered: true });
  assert.deepEqual(await endpoints(alice), [rotated]);
  assert.deepEqual(await endpoints(bob), [device]);
  assert.deepEqual(await refreshSubscription(ib, sub(rotated)), { registered: true });
  assert.deepEqual(await endpoints(bob), [rotated]);

  // ログアウトしたアカウントの登録だけを止める。
  assert.deepEqual(await invalidateInstallation(ia), { deleted: 1 });
  assert.deepEqual(await endpoints(alice), []);
  assert.deepEqual(await endpoints(bob), [rotated]);

  // 止めたアカウントが同じ端末で登録し直せる。
  const ia2 = installation();
  assert.deepEqual(await upsertSubscription(alice, sub(rotated), ia2), { registered: true });
  assert.deepEqual(await endpoints(alice), [rotated]);

  // プッシュサービスが購読を失効させたら、その端末の全アカウントを止める。
  await invalidateSubscription(rotated, "push_service_410");
  assert.deepEqual(await endpoints(alice), []);
  assert.deepEqual(await endpoints(bob), []);
});

test("installationを送らない旧クライアントも、アカウントごとに登録できる", { skip }, async () => {
  const device = `https://push.example/${randomUUID()}`;
  assert.deepEqual(await upsertSubscription(alice, sub(device)), { registered: true });
  assert.deepEqual(await upsertSubscription(bob, sub(device)), { registered: true });
  assert.deepEqual(await upsertSubscription(alice, sub(device)), { registered: true });
  assert.ok((await endpoints(alice)).includes(device));
  assert.ok((await endpoints(bob)).includes(device));

  // 旧クライアントの行は、新クライアントの登録でcapability方式へ移る。
  const ia = installation();
  assert.deepEqual(await upsertSubscription(alice, sub(device), ia), { registered: true });
  const rows = await client`select recipient_did, installation_id from nagi.push_subscriptions
    where endpoint = ${device} order by recipient_did`;
  assert.deepEqual(
    rows.map((r) => [r.recipient_did, r.installation_id]),
    [
      [alice, ia.installationId],
      [bob, null],
    ],
  );
});

test("capability で別の installation を置き換えず、旧クライアントの行は引き継げる", { skip }, async () => {
  const did = "did:plc:installation-owner";
  const device = `https://push.example/${randomUUID()}`;
  const other = `https://push.example/${randomUUID()}`;
  const legacy = `https://push.example/${randomUUID()}`;
  const first = installation();
  const second = installation();
  await upsertSubscription(did, sub(device), first);
  await upsertSubscription(did, sub(other), second);
  await upsertSubscription(did, sub(legacy));

  assert.deepEqual(await refreshSubscription(first, sub(other)), {
    registered: false,
    reason: "endpoint_conflict",
  });
  assert.deepEqual(await endpoints(did), [device, other, legacy].sort());
  assert.deepEqual(await refreshSubscription(second, sub(other)), { registered: true });
  assert.deepEqual(await refreshSubscription(first, sub(legacy)), { registered: true });
  assert.deepEqual(await endpoints(did), [other, legacy].sort());
  assert.deepEqual(await invalidateInstallation(first), { deleted: 1 });
  assert.deepEqual(await refreshSubscription(first, sub(device)), {
    registered: false,
    reason: "invalid_capability",
  });
  assert.deepEqual(await endpoints(did), [other]);
});

test("登録時の言語を購読ごとに保存し、送らない旧クライアントは保存済みの言語を変えない", { skip }, async () => {
  const did = "did:plc:push-locale";
  const device = `https://push.example/${randomUUID()}`;
  const ia = installation();
  const locale = async () => (await listSubscriptions(did)).find((s) => s.endpoint === device)?.locale;

  assert.deepEqual(await upsertSubscription(did, sub(device), ia, "en"), { registered: true });
  assert.equal(await locale(), "en");
  // 言語を変えたら再登録で追従する。
  assert.deepEqual(await upsertSubscription(did, sub(device), ia, "ja"), { registered: true });
  assert.equal(await locale(), "ja");
  assert.deepEqual(await upsertSubscription(did, sub(device), ia), { registered: true });
  assert.equal(await locale(), "ja");
  // SW の鍵の更新では言語を変えない。
  const rotated = `https://push.example/${randomUUID()}`;
  await upsertSubscription(did, sub(device), ia, "en");
  assert.deepEqual(await refreshSubscription(ia, sub(rotated)), { registered: true });
  assert.equal((await listSubscriptions(did)).find((s) => s.endpoint === rotated)?.locale, "en");
});
