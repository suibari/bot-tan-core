import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";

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
  readFileSync(new URL(`../../../packages/database/drizzle/${name}`, import.meta.url), "utf8")
    .split("--> statement-breakpoint");

before(async () => {
  if (!testUrl) return;
  await client`create schema if not exists nagi`;
  await client`drop table if exists nagi.push_subscriptions`;
  // 本番と同じ順に当て、主キーの付け替え（0109）が既存の表に効くことも確かめる。
  for (const name of [
    "0017_nagi_push_subscriptions.sql",
    "0053_nagi_push_installations.sql",
    "0109_nagi_push_subscriptions_per_account.sql",
  ]) {
    for (const statement of migration(name)) await client.unsafe(statement);
  }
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
