import assert from "node:assert/strict";
import test from "node:test";
import {
  appviewApiPart,
  appviewDeliveryLagPart,
  appviewParts,
  botReplyIndexPart,
  classifyDiskUsage,
  classifyRepoRelay,
  composeHealthSnapshot,
  fediTile,
  isFediConfigured,
  HEALTH_PART_IDS,
  jetstreamActivityPart,
  jetstreamEndpointPart,
  llmOutageParts,
  ollamaPlacementPart,
  probeNagiPds,
  searchBudgetHealthPart,
  servicePart,
  stepMissingPartsLog,
  upstreamPart,
  type HealthPart,
  type HealthProbes,
  type HealthSnapshot,
  type HealthTile,
  type PartReading,
} from "../src/healthMonitor.js";
import type { HealthService, HeartbeatRecord } from "@bsky-affirmative-bot/database";

const now = () => new Date().toISOString();

test("サービスはプロセスとJetstream接続の両方が正常なときだけok", () => {
  const okAt = now();
  assert.equal(
    servicePart(
      HEALTH_PART_IDS.nagiAppview,
      "Nagi AppView",
      { at: okAt, lastOkAt: okAt },
      { at: okAt, lastOkAt: okAt },
    ).state,
    "ok",
  );

  assert.equal(
    servicePart(
      HEALTH_PART_IDS.nagiAppview,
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
  const part = (state: PartReading["state"]): PartReading => ({ state });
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

const TILES: HealthTile[] = ["jetstream", "botServer", "localLlm", "webSearch", "storage", "fedi"];

const probes = (): HealthProbes => ({
  localLlm: { state: "ok", lastOkAt: now() },
  searxng: { state: "down", lastError: "HTTP 502" },
  searchBudget: searchBudgetHealthPart(undefined),
  repoRelay: { state: "unknown" },
  nagiPds: { state: "ok", lastOkAt: now() },
  disk: { state: "ok", lastOkAt: now(), disk: { totalBytes: 100, usedBytes: 10, availableBytes: 90, usedPercent: 10 } },
  fediConfigured: true,
});

const heartbeats = (services: Partial<Record<HealthService, HeartbeatRecord>>) =>
  (service: HealthService) => services[service];

/** 分離前（role=all の1プロセス）と分離後（indexer + API）の両方の状態。 */
function snapshots(): Record<"legacy" | "split", HealthSnapshot> {
  const okAt = now();
  const ok: HeartbeatRecord = { at: okAt, lastOkAt: okAt };
  const appviewStream: HeartbeatRecord = {
    ...ok,
    detail: { endpoint: "wss://jetstream1.us-east.bsky.network/subscribe", pendingBotWrites: 0 },
  };
  const shared = {
    "jetstream-bsky": { ...ok, detail: { lastEventAt: okAt } },
    "jetstream-nagi": ok,
    "jetstream-appview": appviewStream,
    "bsky-bot": ok,
    "nagi-bot": ok,
    "fedi-bot": ok,
    "misskey-stream": ok,
  } satisfies Partial<Record<HealthService, HeartbeatRecord>>;
  return {
    legacy: composeHealthSnapshot(
      heartbeats({ ...shared, "nagi-appview": { ...ok, detail: { unindexedBotReplies: 0 } } }),
      probes(),
    ),
    split: composeHealthSnapshot(
      heartbeats({
        ...shared,
        "nagi-appview-indexer": { ...ok, detail: { unindexedBotReplies: 0 } },
        "nagi-appview-api-1": ok,
        "nagi-appview-api-2": ok,
      }),
      probes(),
    ),
  };
}

const allParts = (snapshot: HealthSnapshot) => TILES.flatMap((tile) => snapshot[tile].parts);

/** タイルごとの部品 ID の並び。公開済みの ID なので、変えたらこのテストを落とす。 */
const idsByTile = (snapshot: HealthSnapshot) =>
  Object.fromEntries(TILES.map((tile) => [tile, snapshot[tile].parts.map((part) => part.id)]));

test("分離前・分離後のどちらでも、全部品が重ならない安定IDを持つ", () => {
  for (const [label, snapshot] of Object.entries(snapshots())) {
    const ids = allParts(snapshot).map((part) => part.id);
    for (const id of ids) {
      assert.equal(typeof id, "string", `${label}: id の無い部品がある`);
      assert.match(id, /^[a-z0-9-]+$/, `${label}: ${id}`);
    }
    // タイルをまたいでも重ならない（履歴のキーはスナップショット全体で一意）。
    assert.equal(new Set(ids).size, ids.length, `${label}: ${ids.join(", ")}`);
    // JSON（/health と WebSocket の配信形）にしても id が残る。
    const wire = JSON.parse(JSON.stringify(snapshot)) as HealthSnapshot;
    assert.deepEqual(allParts(wire).map((part) => part.id), ids);
  }
});

test("部品の並びとIDの対応は公開済みの値から変わらない", () => {
  const { legacy, split } = snapshots();
  const common = {
    jetstream: [
      "upstream-websocket",
      "pds-relay",
      "jetstream-events",
      "appview-jetstream-endpoint",
      "appview-delivery-lag",
    ],
    localLlm: ["ollama-api", "ollama-placement"],
    webSearch: ["search-gateway", "search-budget"],
    storage: ["disk"],
    fedi: ["fedi-bot", "misskey-stream"],
  };
  assert.deepEqual(idsByTile(legacy), {
    ...common,
    botServer: ["bsky-bot", "nagi-bot", "nagi-appview", "bot-reply-index", "nagi-pds"],
  });
  assert.deepEqual(idsByTile(split), {
    ...common,
    botServer: [
      "bsky-bot",
      "nagi-bot",
      "nagi-appview-indexer",
      "nagi-appview-api",
      "bot-reply-index",
      "nagi-pds",
    ],
  });

  // 表示名との対応も固定する（ID だけ入れ替わる取り違えを防ぐ）。
  const names = Object.fromEntries(allParts(split).map((part) => [part.id, part.name]));
  assert.deepEqual(names, {
    "upstream-websocket": "Upstream WebSocket",
    "pds-relay": "PDS → Relay",
    "jetstream-events": "Jetstream events",
    "appview-jetstream-endpoint": "AppView 接続先: jetstream1.us-east.bsky.network",
    "appview-delivery-lag": "AppView 配送遅延",
    "bsky-bot": "Bluesky botたん",
    "nagi-bot": "Nagi botたん",
    "nagi-appview-indexer": "Nagi AppView indexer",
    "nagi-appview-api": "Nagi AppView API",
    "bot-reply-index": "botたん返信の反映",
    "nagi-pds": "Nagi PDS",
    "ollama-api": "Ollama API",
    "ollama-placement": "Ollama モデル配置",
    "search-gateway": "検索 gateway",
    "search-budget": "検索の無料枠",
    disk: "Disk",
    "fedi-bot": "fedibot（Misskey）",
    "misskey-stream": "Misskey ストリーミング",
  });
  assert.equal(
    allParts(legacy).find((part) => part.id === "nagi-appview")?.name,
    "Nagi AppView",
  );

  // 定数に置いた ID は、どちらかの状態で必ず使われている（使われない ID を残さない）。
  const used = new Set([...allParts(legacy), ...allParts(split)].map((part) => part.id));
  assert.deepEqual([...used].sort(), Object.values(HEALTH_PART_IDS).sort());
});

test("AppView 接続先の部品は、接続先ホストが変わっても同じIDのまま", () => {
  const a = jetstreamEndpointPart({ detail: { endpoint: "wss://jetstream1.us-east.bsky.network/subscribe" } });
  const b = jetstreamEndpointPart({ detail: { endpoint: "wss://jetstream2.us-west.bsky.network/subscribe", rotations: 1 } });
  const missing = jetstreamEndpointPart(undefined);
  assert.notEqual(a.name, b.name);
  assert.equal(a.id, "appview-jetstream-endpoint");
  assert.equal(b.id, a.id);
  assert.equal(missing.id, a.id);
});

test("状態が変わっても部品のIDは変わらない", () => {
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const dead: HeartbeatRecord = { at: old, lastOkAt: old, lastError: "gone" };
  const down = composeHealthSnapshot(() => dead, {
    localLlm: { state: "down", lastError: "fetch failed" },
    searxng: { state: "unconfigured" },
    searchBudget: { id: HEALTH_PART_IDS.searchBudget, name: "検索の無料枠", state: "unconfigured" },
    repoRelay: { state: "stale", lastError: "timeout" },
    nagiPds: { state: "down", lastError: "HTTP 503" },
    disk: { state: "down", lastError: "Disk probe failed" },
    fediConfigured: true,
  });
  // 全ハートビートが古い（= 分離後の行も「ある」）ので分離後の並びになる。
  assert.deepEqual(idsByTile(down), idsByTile(snapshots().split));
  const empty = composeHealthSnapshot(() => undefined, probes());
  assert.deepEqual(idsByTile(empty), idsByTile(snapshots().legacy));
});

test("Nagi PDS は公開URLの _health が2xxなら ok", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const result = await probeNagiPds({
    previous: { state: "down", lastError: "HTTP 503" },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response('{"version":"test"}', { status: 200 });
    },
  });
  assert.equal(result.state, "ok");
  assert.ok(Number.isFinite(Date.parse(result.lastOkAt ?? "")));
  assert.equal(result.lastError, undefined);
  assert.deepEqual(calls.map((call) => call.url), ["https://pds.nagi.nexus/xrpc/_health"]);
  assert.ok(calls[0]!.init.signal);
});

test("Nagi PDS はHTTPエラー・接続失敗・タイムアウトで down になり、前回の lastOkAt を残す", async () => {
  const lastOkAt = "2026-12-21T00:00:00.000Z";
  const failures: [label: string, fetchImpl: (url: string, init: RequestInit) => Promise<Response>, error: RegExp][] = [
    ["503", async () => new Response("unavailable", { status: 503 }), /^HTTP 503$/],
    ["転送", async () => new Response(null, { status: 302, headers: { location: "/" } }), /^HTTP 302$/],
    ["接続失敗", async () => { throw new TypeError("fetch failed"); }, /^fetch failed$/],
    [
      "タイムアウト",
      // 応答しない相手。abort されなければ1秒後に 200 を返し、テストが落ちる。
      (_url, init) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response("late")), 1_000);
        init.signal!.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(init.signal!.reason);
        });
      }),
      /timeout/i,
    ],
  ];
  for (const [label, fetchImpl, error] of failures) {
    const result = await probeNagiPds({ fetchImpl, previous: { state: "ok", lastOkAt }, timeoutMs: 20 });
    assert.equal(result.state, "down", label);
    assert.match(result.lastError ?? "", error, label);
    assert.equal(result.lastOkAt, lastOkAt, label);
  }
});

test("Nagi PDS の状態で変わるのは、その部品と botServer タイルの集約だけ", () => {
  const okAt = now();
  const ok: HeartbeatRecord = { at: okAt, lastOkAt: okAt, detail: { unindexedBotReplies: 0 } };
  const base = probes();
  const compose = (nagiPds: HealthProbes["nagiPds"]) =>
    composeHealthSnapshot(() => ok, { ...base, nagiPds }, okAt);
  const up = compose({ state: "ok", lastOkAt: okAt });
  const down = compose({ state: "down", lastOkAt: okAt, lastError: "HTTP 503" });

  assert.equal(up.botServer.state, "ok");
  assert.equal(down.botServer.state, "down");
  assert.deepEqual(down.botServer.parts.at(-1), {
    id: "nagi-pds",
    name: "Nagi PDS",
    group: "nagi",
    state: "down",
    lastOkAt: okAt,
    lastError: "HTTP 503",
  });
  assert.deepEqual(down.botServer.parts.slice(0, -1), up.botServer.parts.slice(0, -1));
  const { botServer: _up, ...upRest } = up;
  const { botServer: _down, ...downRest } = down;
  assert.deepEqual(downRest, upRest);

  // 起動直後、最初のプローブが終わるまで。
  assert.equal(compose({ state: "unknown" }).botServer.parts.at(-1)?.state, "unknown");
});

test("LLM停止通知の2部品は composeHealthSnapshot の出力から ID で取れる", () => {
  const snapshot = composeHealthSnapshot(() => undefined, probes());
  const found = llmOutageParts(snapshot);
  assert.ok(found.ok);
  assert.equal(found.api.id, "ollama-api");
  assert.equal(found.placement.id, "ollama-placement");
  assert.equal(found.api, snapshot.localLlm.parts.find((part) => part.id === "ollama-api"));
  assert.equal(found.placement, snapshot.localLlm.parts.find((part) => part.id === "ollama-placement"));
});

const llmTile = (parts: HealthPart[]) => ({ localLlm: { state: "ok" as const, parts } });
const apiPart: HealthPart = { id: HEALTH_PART_IDS.ollamaApi, name: "Ollama API", state: "down" };
const placementPart: HealthPart = { id: HEALTH_PART_IDS.ollamaPlacement, name: "Ollama 配置", state: "ok" };
const dummyPart: HealthPart = { id: HEALTH_PART_IDS.disk, name: "ダミー", state: "ok" };

test("LLM停止通知の部品は、並び順やダミー部品に左右されない", () => {
  for (const parts of [
    [apiPart, placementPart],
    [placementPart, apiPart],
    [dummyPart, placementPart, apiPart],
    [placementPart, dummyPart, apiPart, dummyPart],
  ]) {
    const found = llmOutageParts(llmTile(parts));
    assert.ok(found.ok);
    assert.equal(found.api, apiPart);
    assert.equal(found.placement, placementPart);
  }
});

test("LLM停止通知の部品が無いときは、足りないIDを返す", () => {
  assert.deepEqual(llmOutageParts(llmTile([apiPart, dummyPart])), { ok: false, missing: ["ollama-placement"] });
  assert.deepEqual(llmOutageParts(llmTile([placementPart])), { ok: false, missing: ["ollama-api"] });
  assert.deepEqual(llmOutageParts(llmTile([dummyPart])), { ok: false, missing: ["ollama-api", "ollama-placement"] });
  assert.deepEqual(llmOutageParts(llmTile([])), { ok: false, missing: ["ollama-api", "ollama-placement"] });
});

test("LLM停止通知の部品は localLlm タイルの外からは拾わない", () => {
  const snapshot = composeHealthSnapshot(() => undefined, probes());
  const moved = {
    ...snapshot,
    localLlm: { ...snapshot.localLlm, parts: [] },
    storage: { ...snapshot.storage, parts: [...snapshot.storage.parts, ...snapshot.localLlm.parts] },
  };
  assert.deepEqual(llmOutageParts(moved), { ok: false, missing: ["ollama-api", "ollama-placement"] });
});

test("部品が見つからないログは、入ったとき1回と復帰の1行だけ", () => {
  const missing = [HEALTH_PART_IDS.ollamaPlacement];
  let wasMissing = false;
  const logs: { level: string; message: string }[] = [];
  for (const current of [[], missing, missing, missing, [], [], missing, []] as (typeof missing)[]) {
    const step = stepMissingPartsLog(wasMissing, current);
    wasMissing = step.missing;
    if (step.log) logs.push(step.log);
  }
  assert.deepEqual(logs.map((log) => log.level), ["warn", "info", "warn", "info"]);
  assert.match(logs[0]!.message, /^\[WARN\]\[LLM_OUTAGE\].*ollama-placement/);
  assert.match(logs[1]!.message, /^\[INFO\]\[LLM_OUTAGE\]/);
});

test("AppViewの再起動後、botたんの書き込みの到着を確かめるまで配送遅延はunknownにする", () => {
  const current = Date.parse("2026-12-23T00:10:00.000Z");
  const fresh = new Date(current - 30_000).toISOString();
  const startedAt = new Date(current - 5 * 60_000).toISOString();
  const unconfirmed = appviewDeliveryLagPart({
    at: fresh,
    lastOkAt: fresh,
    detail: { pendingBotWrites: 0, botWriteConfirmed: false, startedAt },
  }, current);
  assert.equal(unconfirmed.state, "unknown");
  assert.match(unconfirmed.message ?? "", /再起動後、到着をまだ確認していません/);
  assert.match(unconfirmed.message ?? "", new RegExp(startedAt));

  // 未確認でも、期限を過ぎた待ちがあれば遅延として出す。
  assert.equal(
    appviewDeliveryLagPart({
      at: fresh,
      lastOkAt: fresh,
      detail: { pendingBotWrites: 1, oldestPendingMs: 6 * 60_000, botWriteConfirmed: false, startedAt },
    }, current).state,
    "stale",
  );

  // 一度届いたのを確かめたあとは、これまでどおり。
  const confirmed = appviewDeliveryLagPart({
    at: fresh,
    lastOkAt: fresh,
    detail: {
      pendingBotWrites: 0,
      botWriteConfirmed: true,
      startedAt,
      lastBotWriteLagMs: 2_000,
      lastBotWriteSeenAt: new Date(current - 60_000).toISOString(),
    },
  }, current);
  assert.equal(confirmed.state, "ok");

  // botWriteConfirmed を出さない古い AppView は、これまでどおり ok。
  assert.equal(
    appviewDeliveryLagPart({ at: fresh, lastOkAt: fresh, detail: { pendingBotWrites: 0 } }, current).state,
    "ok",
  );
});

test("イベント時刻は進んでいてbotたんの分だけ届かないときは、indexerではなく上流（Jetstream）不調として出す", () => {
  const at = now();
  // 夜間〜早朝で、Nagi の他の利用者の commit は1時間前が最後（#402）。判定は AppView の
  // stallScope（全イベントの time_us の進み）に任せ、表示はこの値に左右されない。
  const anHourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
  const indexerOk: HeartbeatRecord = { at, lastOkAt: at, detail: { unindexedBotReplies: 0 } };
  // AppView は bot-only の遅延中もハートビートを送り続ける。
  const botOnly: HeartbeatRecord = {
    at,
    lastOkAt: at,
    detail: {
      pendingBotWrites: 20,
      oldestPendingMs: 13 * 60_000,
      stallScope: "bot-only",
      botWriteConfirmed: false,
      lastOtherEventAt: anHourAgo,
      streamTimeAt: at,
      streamAdvancedAt: at,
    },
  };
  const lagPart = appviewDeliveryLagPart(botOnly);
  assert.equal(lagPart.state, "stale");
  assert.equal(
    lagPart.lastError,
    "上流（Jetstream）不調: Jetstream の配信（イベント時刻）は進んでいますが、botたんの書き込みが13分届いていません",
  );
  const parts = appviewParts((service) =>
    service === "nagi-appview-indexer"
      ? indexerOk
      : service === "jetstream-appview"
        ? botOnly
        : service === "nagi-appview-api-1" || service === "nagi-appview-api-2"
          ? { at, lastOkAt: at }
          : undefined,
  );
  assert.equal(parts.find((part) => part.name === "Nagi AppView indexer")?.state, "ok");
});

test("全部止まっている・未確認・古いハートビートは上流不調と混同しない", () => {
  const at = now();
  const earlier = new Date(Date.now() - 90_000).toISOString();
  // 全停止（イベント時刻ごと止まっている）: AppView は従来どおり失敗を書き、ハートビートを止める。
  const allStopped: HeartbeatRecord = {
    at,
    lastOkAt: earlier,
    lastErrorAt: at,
    lastError: "接続中だが botたんの書き込みが6分届いていない (wss://jetstream.example/subscribe)",
    detail: { pendingBotWrites: 1, oldestPendingMs: 6 * 60_000 },
  };
  const stopped = appviewDeliveryLagPart(allStopped);
  assert.equal(stopped.state, "stale");
  assert.doesNotMatch(stopped.lastError ?? "", /上流/);
  const indexer = servicePart(
    HEALTH_PART_IDS.nagiAppviewIndexer,
    "Nagi AppView indexer",
    { at, lastOkAt: at },
    allStopped,
  );
  assert.equal(indexer.state, "down");

  // 再起動後の未確認（遅延はまだ起きていない）は unknown のまま。
  const unconfirmed = appviewDeliveryLagPart({
    at,
    lastOkAt: at,
    detail: { pendingBotWrites: 0, botWriteConfirmed: false, startedAt: earlier },
  });
  assert.equal(unconfirmed.state, "unknown");
  assert.doesNotMatch(`${unconfirmed.message} ${unconfirmed.lastError ?? ""}`, /上流/);

  // ハートビートが途絶えたまま残った stallScope では、上流不調と言い続けない。
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const leftover = appviewDeliveryLagPart({
    at: old,
    lastOkAt: old,
    detail: { pendingBotWrites: 1, oldestPendingMs: 6 * 60_000, stallScope: "bot-only" },
  });
  assert.doesNotMatch(leftover.lastError ?? "", /上流/);
});

test("fedibot の2部品は、設定が無ければどちらも unconfigured", () => {
  const okAt = now();
  const ok: HeartbeatRecord = { at: okAt, lastOkAt: okAt };
  // ハートビートが残っていても、動かしていない環境なら unconfigured
  const tile = fediTile(() => ok, false);
  assert.equal(tile.state, "unconfigured");
  assert.deepEqual(
    tile.parts.map((part) => [part.id, part.state]),
    [
      ["fedi-bot", "unconfigured"],
      ["misskey-stream", "unconfigured"],
    ],
  );
  const snapshot = composeHealthSnapshot(() => ok, { ...probes(), fediConfigured: false });
  assert.deepEqual(snapshot.fedi, tile);
});

test("fedi の設定は FEDI_BOT_SERVER_URL か、定期ポストの送り先の fedi で判断する", () => {
  assert.equal(isFediConfigured({}), false);
  assert.equal(isFediConfigured({ FEDI_BOT_SERVER_URL: " " }), false);
  assert.equal(isFediConfigured({ SCHEDULED_POST_TARGETS: "bsky,nagi" }), false);
  assert.equal(isFediConfigured({ SCHEDULED_POST_TARGETS: "bsky,nagifedi" }), false);
  assert.equal(isFediConfigured({ FEDI_BOT_SERVER_URL: "http://127.0.0.1:3005" }), true);
  // 本番は URL を書かず（既定値で送る）、送り先に fedi を入れている
  assert.equal(isFediConfigured({ SCHEDULED_POST_TARGETS: "bsky, nagi, fedi" }), true);
});

test("fedi-bot のハートビートは既定の鮮度（90秒で stale、180秒で down）で判定する", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const state = (record: HeartbeatRecord | undefined) =>
    fediTile((service) => (service === "fedi-bot" ? record : undefined), true).parts[0]!.state;
  assert.equal(state(undefined), "unknown");
  assert.equal(state({ at: ago(30_000), lastOkAt: ago(30_000) }), "ok");
  assert.equal(state({ at: ago(120_000), lastOkAt: ago(120_000) }), "stale");
  assert.equal(state({ at: ago(200_000), lastOkAt: ago(200_000) }), "down");
});

test("Misskey ストリーミングは接続の鮮度で見て、切断の記録があれば down", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const stream = (record: HeartbeatRecord | undefined) =>
    fediTile((service) => (service === "misskey-stream" ? record : undefined), true).parts[1]!;
  // pong は30秒ごと、書き込みは60秒に1回。100秒前でも ok（既定の90秒だと揺れる）
  assert.equal(stream({ at: ago(100_000), lastOkAt: ago(100_000) }).state, "ok");
  assert.equal(stream({ at: ago(200_000), lastOkAt: ago(200_000) }).state, "stale");
  assert.equal(stream({ at: ago(400_000), lastOkAt: ago(400_000) }).state, "down");
  const closed = stream({
    at: ago(1_000),
    lastOkAt: ago(30_000),
    lastErrorAt: ago(1_000),
    lastError: "Misskey stream closed (code 1006)",
  });
  assert.equal(closed.state, "down");
  assert.equal(closed.lastError, "Misskey stream closed (code 1006)");
  // 張り直したら ok に戻り、古いエラー文は出さない
  const reopened = stream({
    at: ago(0),
    lastOkAt: ago(0),
    lastErrorAt: ago(1_000),
    lastError: "Misskey stream closed (code 1006)",
  });
  assert.equal(reopened.state, "ok");
  assert.equal(reopened.lastError, undefined);
});

test("Misskey 側（上流）の不調では fedi タイルも既存のタイルも悪くならない。fedi-bot が落ちれば fedi タイルが down", () => {
  const okAt = now();
  const ok: HeartbeatRecord = { at: okAt, lastOkAt: okAt, detail: { unindexedBotReplies: 0, lastEventAt: okAt } };
  const failed: HeartbeatRecord = { at: okAt, lastOkAt: new Date(Date.now() - 5_000).toISOString(), lastErrorAt: okAt, lastError: "closed" };
  // probes() は呼ぶたびに now() を取るので、比較する3つで同じものを使う
  const base = probes();
  const compose = (overrides: Partial<Record<HealthService, HeartbeatRecord>>) =>
    composeHealthSnapshot((service) => overrides[service] ?? ok, base, okAt);

  const healthy = compose({});
  assert.equal(healthy.fedi.state, "ok");

  const upstreamDown = compose({ "misskey-stream": failed });
  assert.equal(upstreamDown.fedi.state, "ok");
  assert.equal(upstreamDown.fedi.parts[1]!.state, "down");
  const { fedi: _a, ...healthyRest } = healthy;
  const { fedi: _b, ...upstreamRest } = upstreamDown;
  assert.deepEqual(upstreamRest, healthyRest);

  const botDown = compose({ "fedi-bot": failed });
  assert.equal(botDown.fedi.state, "down");
  assert.equal(botDown.fedi.parts[0]!.state, "down");
  // 既存タイル（botServer など）は fedi-bot の状態で変わらない
  const { fedi: _c, ...botDownRest } = botDown;
  assert.deepEqual(botDownRest, healthyRest);
});
