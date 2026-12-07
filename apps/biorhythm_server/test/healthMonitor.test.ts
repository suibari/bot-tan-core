import assert from "node:assert/strict";
import test from "node:test";
import {
  appviewApiPart,
  appviewDeliveryLagPart,
  appviewParts,
  botReplyIndexPart,
  classifyDiskUsage,
  classifyRepoRelay,
  jetstreamActivityPart,
  jetstreamEndpointPart,
  ollamaPlacementPart,
  searchBudgetHealthPart,
  servicePart,
  upstreamPart,
  type HealthPart,
} from "../src/healthMonitor.js";

const now = () => new Date().toISOString();

test("サービスはプロセスとJetstream接続の両方が正常なときだけok", () => {
  const okAt = now();
  assert.equal(
    servicePart(
      "Nagi AppView",
      { at: okAt, lastOkAt: okAt },
      { at: okAt, lastOkAt: okAt },
    ).state,
    "ok",
  );

  assert.equal(
    servicePart(
      "Nagi AppView",
      { at: okAt, lastOkAt: okAt },
      {
        at: okAt,
        lastOkAt: new Date(Date.now() - 1_000).toISOString(),
        lastErrorAt: okAt,
        lastError: "connection closed",
      },
    ).state,
    "down",
  );
});

test("上流は1接続でも生きていればok、全接続断でdown", () => {
  const part = (state: HealthPart["state"]): HealthPart => ({ name: state, state });
  assert.equal(upstreamPart([part("down"), part("ok"), part("down")]).state, "ok");
  assert.equal(upstreamPart([part("down"), part("down"), part("down")]).state, "down");
});

test("WebSocketが開いていてもcommit受信が止まればJetstreamをdownにする", () => {
  const current = Date.parse("2026-08-17T00:10:00.000Z");
  assert.equal(jetstreamActivityPart(undefined, current).state, "unknown");
  assert.equal(
    jetstreamActivityPart(
      { detail: { lastEventAt: "2026-08-17T00:09:00.000Z" } },
      current,
    ).state,
    "ok",
  );
  assert.equal(
    jetstreamActivityPart(
      { detail: { lastEventAt: "2026-08-17T00:07:30.000Z" } },
      current,
    ).state,
    "stale",
  );
  assert.equal(
    jetstreamActivityPart(
      { detail: { lastEventAt: "2026-08-17T00:04:00.000Z" } },
      current,
    ).state,
    "down",
  );
});

test("PDSとRelayの最新commitが一致しない場合はdown", () => {
  const pds = { cid: "pds-cid", rev: "3m-pds" };
  assert.equal(classifyRepoRelay(pds, pds, "active"), "ok");
  assert.equal(
    classifyRepoRelay(pds, { cid: "relay-cid", rev: "3m-relay" }, "active"),
    "down",
  );
  assert.equal(classifyRepoRelay(pds, pds, "offline"), "down");
});

test("ディスク使用率は80%で注意、90%で要対応になる", () => {
  assert.equal(classifyDiskUsage(79.9), "ok");
  assert.equal(classifyDiskUsage(80), "stale");
  assert.equal(classifyDiskUsage(89.9), "stale");
  assert.equal(classifyDiskUsage(90), "down");
});

test("AppViewの配送遅延はbotたんの書き込みの到着時間で判定する", () => {
  assert.equal(appviewDeliveryLagPart(undefined).state, "unknown");
  assert.equal(
    appviewDeliveryLagPart({ detail: { lastBotWriteLagMs: 1_500, lastBotWriteSeenAt: now() } }).state,
    "ok",
  );
  const late = appviewDeliveryLagPart({
    detail: { lastBotWriteLagMs: 52 * 60_000, lastBotWriteSeenAt: now() },
  });
  assert.equal(late.state, "stale");
  assert.match(late.lastError ?? "", /52分遅れ/);
  const waiting = appviewDeliveryLagPart({
    detail: { lastBotWriteLagMs: 1_000, oldestPendingMs: 6 * 60_000 },
  });
  assert.equal(waiting.state, "stale");
  assert.match(waiting.lastError ?? "", /6分届いていません/);
});

test("AppViewに未反映のbotたん返信が1件でもあれば注意表示にする", () => {
  assert.equal(botReplyIndexPart(undefined).state, "unknown");
  assert.equal(
    botReplyIndexPart({ detail: { unindexedBotReplies: 0 } }).state,
    "ok",
  );
  const missing = botReplyIndexPart({
    detail: { unindexedBotReplies: 3, oldestUnindexedReplyMs: 10 * 60_000 },
  });
  assert.equal(missing.state, "stale");
  assert.equal(missing.lastError, "3件が AppView に未反映（最古 10分前）");
});


test("履歴だけでJetstreamを異常にせず、古い測定は現在の遅延と区別する", () => {
  const endpoint = jetstreamEndpointPart({ detail: { endpoint: "wss://jetstream.example/subscribe", rotations: 3 } });
  assert.equal(endpoint.state, "ok");
  assert.match(endpoint.message!, /3回/);
  assert.equal(endpoint.lastError, undefined);
  const old = appviewDeliveryLagPart({ detail: {
    lastBotWriteLagMs: 300_000, lastBotWriteSeenAt: new Date(Date.now() - 360_000).toISOString(),
  } });
  assert.equal(old.state, "unknown");
  assert.equal(old.lastError, undefined);
  assert.equal(appviewDeliveryLagPart({ detail: { lastBotWriteLagMs: 300_000 } }).state, "unknown");
});

test("書き込みの無い時間帯でも、遅れている目印が無ければ配送遅延はokにする", () => {
  const current = Date.parse("2026-11-29T12:00:00.000Z");
  const fresh = new Date(current - 30_000).toISOString();
  const hourAgo = new Date(current - 3_600_000).toISOString();
  const quiet = appviewDeliveryLagPart({
    at: fresh,
    lastOkAt: fresh,
    detail: { pendingBotWrites: 0, lastBotWriteLagMs: 2_000, lastBotWriteSeenAt: hourAgo },
  }, current);
  assert.equal(quiet.state, "ok");
  assert.equal(quiet.lastOkAt, hourAgo);
  assert.match(quiet.message ?? "", /2秒で到着/);

  // 再起動直後でまだ測定が無くても、目印の監視が動いていればok。
  assert.equal(
    appviewDeliveryLagPart({ at: fresh, lastOkAt: fresh, detail: { pendingBotWrites: 0 } }, current).state,
    "ok",
  );

  // 書いた直後で、まだ期限内の待ちがあるだけなら遅延ではない。
  assert.equal(
    appviewDeliveryLagPart({
      at: fresh,
      lastOkAt: fresh,
      detail: { pendingBotWrites: 1, oldestPendingMs: 20_000 },
    }, current).state,
    "ok",
  );

  // ハートビートが古ければ、待ちが無いことも確かめられない。
  const staleBeat = new Date(current - 600_000).toISOString();
  assert.equal(
    appviewDeliveryLagPart({ at: staleBeat, lastOkAt: staleBeat, detail: { pendingBotWrites: 0 } }, current).state,
    "unknown",
  );

  // 最後の測定が遅延だったものは、古くなっても ok に戻さない。
  assert.equal(
    appviewDeliveryLagPart({
      at: fresh,
      lastOkAt: fresh,
      detail: { pendingBotWrites: 0, lastBotWriteLagMs: 10 * 60_000, lastBotWriteSeenAt: hourAgo },
    }, current).state,
    "unknown",
  );
});

test("LLM配置・回復・未ロード・監視停止を区別する", () => {
  const record = (detail: Record<string, unknown>) => ({ lastOkAt: now(), at: now(), detail });
  const mixed = ollamaPlacementPart(record({ placement: "mixed", gpuPercent: 64, recovery: "capacity" }));
  assert.equal(mixed.state, "stale");
  assert.match(mixed.message!, /CPU 36% \/ GPU 64%/);
  assert.match(mixed.message!, /GPU容量待ち/);
  assert.equal(ollamaPlacementPart(record({ placement: "gpu", gpuPercent: 100, recovery: "idle" })).state, "ok");
  assert.equal(ollamaPlacementPart(record({ placement: "unloaded" })).state, "unknown");
  assert.equal(ollamaPlacementPart(record({ placement: "mixed", gpuPercent: NaN })).state, "unknown");
  assert.equal(ollamaPlacementPart({ lastOkAt: new Date(Date.now() - 200_000).toISOString() }).state, "down");
});

test("検索の無料枠は残りがあれば ok、全部使い切ったら stale（壊れてはいない）", () => {
  const limits = { tavily: 32, exa: 80 };
  const ok = searchBudgetHealthPart({ day: "2026-11-19", used: { tavily: 32, exa: 5 }, limits });
  assert.equal(ok.state, "ok");
  assert.equal(ok.message, "今日 tavily 32/32、exa 5/80");
  const spent = searchBudgetHealthPart({ day: "2026-11-19", used: { tavily: 32, exa: 80 }, limits });
  assert.equal(spent.state, "stale");
  assert.match(spent.lastError ?? "", /使い切った/);
  assert.equal(searchBudgetHealthPart(undefined).state, "unknown");
});

test("AppView API は1本でも生きていれば stale、全部落ちたら down", () => {
  const okAt = now();
  const ok = { at: okAt, lastOkAt: okAt };
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const dead = { at: old, lastOkAt: old };
  assert.equal(appviewApiPart([["api-1", ok], ["api-2", ok]]).state, "ok");
  const half = appviewApiPart([["api-1", ok], ["api-2", dead]]);
  assert.equal(half.state, "stale");
  assert.match(half.lastError ?? "", /api-2/);
  assert.equal(appviewApiPart([["api-1", dead], ["api-2", dead]]).state, "down");
  assert.equal(appviewApiPart([["api-1", undefined], ["api-2", undefined]]).state, "unknown");
});

test("AppView の行は分離後のハートビートがあればそちらを見る", () => {
  const okAt = now();
  const ok = { at: okAt, lastOkAt: okAt };
  const legacy = appviewParts((service) =>
    service === "nagi-appview" || service === "jetstream-appview" ? ok : undefined,
  );
  assert.deepEqual(legacy.map((part) => part.name), ["Nagi AppView", "botたん返信の反映"]);

  const split = appviewParts((service) =>
    service === "nagi-appview-indexer"
      ? { ...ok, detail: { unindexedBotReplies: 0 } }
      : service === "nagi-appview-api-1" || service === "jetstream-appview"
        ? ok
        : undefined,
  );
  assert.deepEqual(split.map((part) => part.name), [
    "Nagi AppView indexer",
    "Nagi AppView API",
    "botたん返信の反映",
  ]);
  assert.equal(split[0].state, "ok");
  assert.equal(split[1].state, "stale");
  assert.equal(split[2].state, "ok");
});
