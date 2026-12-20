import assert from "node:assert/strict";
import test from "node:test";
import {
  AI_HYBRID_FORBIDDEN_FEATURES,
  AI_HYBRID_REQUIRED_TERMS_VERSION,
  AiHybridCircuit,
  acceptsAiHybridTerms,
  aiHybridCongestionReasons,
  aiHybridRouteDetails,
  parseAiHybridConfig,
  planAiHybrid,
  type AiHybridConfig,
} from "../src/config/aiHybrid.js";
import { AI_FEATURES } from "../src/config/aiRoutes.js";

const TERMS = "2027-01-01";

test("既定は observe・対象は Nagi 返信だけ・閾値は キュー10件超 / 待ち2分超 / 1日130回", () => {
  const config = parseAiHybridConfig({});
  assert.equal(config.mode, "observe");
  assert.deepEqual([...config.targets], ["NAGI_REPLY"]);
  assert.equal(config.queueThreshold, 10);
  assert.equal(config.waitSeconds, 120);
  assert.equal(config.dailyLimit, 130);
  assert.equal(config.failureLimit, 5);
  assert.equal(config.cooldownSeconds, 600);
  assert.equal(config.geminiTimeoutMs, 20_000);
  assert.equal(config.route, "35-lite-standard");
  assert.deepEqual(config.invalid, []);
});

test("規約の版がコードに無い間は、auto / on を書いても observe で動く", () => {
  // 本番のコードの値そのもの。規約改定の PR でここが変わるまで、外へは送れない。
  assert.equal(AI_HYBRID_REQUIRED_TERMS_VERSION, null);
  for (const mode of ["auto", "on"]) {
    const config = parseAiHybridConfig({ AI_HYBRID: mode });
    assert.equal(config.mode, "observe", mode);
    assert.equal(config.requestedMode, mode);
    assert.equal(config.termsPending, true);
  }
  // 規約の版が入れば、そのまま動く。
  assert.equal(parseAiHybridConfig({ AI_HYBRID: "auto" }, TERMS).mode, "auto");
  assert.equal(parseAiHybridConfig({ AI_HYBRID: "on" }, TERMS).mode, "on");
});

test("不正な値は1つでもあれば off に倒す", () => {
  const cases: Record<string, string>[] = [
    { AI_HYBRID: "yes" },
    { AI_HYBRID: "auto", AI_HYBRID_QUEUE_THRESHOLD: "ten" },
    { AI_HYBRID: "auto", AI_HYBRID_WAIT_SECONDS: "-1" },
    { AI_HYBRID: "auto", AI_HYBRID_WAIT_SECONDS: "0" },
    { AI_HYBRID: "auto", AI_HYBRID_DAILY_LIMIT: "1.5" },
    { AI_HYBRID: "auto", AI_HYBRID_FAILURE_LIMIT: "0" },
    { AI_HYBRID: "auto", AI_HYBRID_GEMINI_TIMEOUT_SECONDS: "999" },
    { AI_HYBRID: "auto", AI_HYBRID_FEATURES: "BSKY_REPLY" },
    // ローカルのルートや画像は回す先にできない
    { AI_HYBRID: "auto", AI_HYBRID_ROUTE: "ollama-chat" },
    { AI_HYBRID: "auto", AI_HYBRID_ROUTE: "image-gemini" },
    { AI_HYBRID: "auto", AI_HYBRID_ROUTE: "nope" },
  ];
  for (const env of cases) {
    const config = parseAiHybridConfig(env, TERMS);
    assert.equal(config.mode, "off", JSON.stringify(env));
    assert.ok(config.invalid.length > 0, JSON.stringify(env));
  }
});

test("画像生成とその周辺の処理は、許可リストに書いても対象にならず off に倒れる", () => {
  for (const name of AI_HYBRID_FORBIDDEN_FEATURES) {
    const config = parseAiHybridConfig(
      { AI_HYBRID: "on", AI_HYBRID_FEATURES: `NAGI_REPLY,${name}` },
      TERMS,
    );
    assert.equal(config.mode, "off", name);
    assert.equal(config.targets.has(name as any), false, name);
  }
  // 画像まわりのテキスト処理はローカルに固定されている（テキスト表の既定も ollama）。
  for (const key of [
    "BSKY_IMAGE_PROMPT",
    "BSKY_IMAGE_INSPECT",
    "BSKY_DRAWING_REQUEST",
    "NAGI_DRAWING_GIFT",
    "BIORHYTHM_SPRITE_SCENE",
    "NAGI_EMOJI_CAPTION",
  ] as const) {
    assert.ok(AI_HYBRID_FORBIDDEN_FEATURES.has(key), key);
    assert.equal(AI_FEATURES[key], "ollama-chat", key);
  }
});

test("AI_HYBRID_FEATURES を空にすると対象なし", () => {
  const config = parseAiHybridConfig({ AI_HYBRID: "auto", AI_HYBRID_FEATURES: "" }, TERMS);
  assert.equal(config.targets.size, 0);
  assert.deepEqual(planAiHybrid({ config, target: "NAGI_REPLY", reasons: ["queue"], blockers: [], circuitOpen: false }), {
    action: "local",
  });
});

test("回す先は Gemini のテキストモデル", () => {
  const details = aiHybridRouteDetails(parseAiHybridConfig({ MODEL_GEMINI_35_LITE: "" }, TERMS));
  assert.equal(details.route, "35-lite-standard");
  assert.match(details.model, /^gemini-/);
  assert.doesNotMatch(details.model, /image/);
  assert.equal(details.serviceTier, "standard");
});

test("混雑は キュー10件超 または 待ち2分超。ちょうどは混雑ではない", () => {
  const config = parseAiHybridConfig({ AI_HYBRID: "auto" }, TERMS);
  assert.deepEqual(aiHybridCongestionReasons(config, { queueLength: 10, waitSeconds: 120 }), []);
  assert.deepEqual(aiHybridCongestionReasons(config, { queueLength: 11, waitSeconds: 0 }), ["queue"]);
  assert.deepEqual(aiHybridCongestionReasons(config, { queueLength: 0, waitSeconds: 121 }), ["wait"]);
  assert.deepEqual(aiHybridCongestionReasons(config, { queueLength: 11, waitSeconds: 121 }), ["queue", "wait"]);
  const on = parseAiHybridConfig({ AI_HYBRID: "on" }, TERMS);
  assert.deepEqual(aiHybridCongestionReasons(on, { queueLength: 0, waitSeconds: 0 }), ["forced"]);
});

function plan(config: AiHybridConfig, overrides: Partial<Parameters<typeof planAiHybrid>[0]> = {}) {
  return planAiHybrid({
    config,
    target: "NAGI_REPLY",
    reasons: ["wait"],
    blockers: [],
    circuitOpen: false,
    ...overrides,
  });
}

test("off は何もしない。混雑していなければ記録もしない", () => {
  assert.deepEqual(plan(parseAiHybridConfig({ AI_HYBRID: "off" }, TERMS)), { action: "local" });
  assert.deepEqual(plan(parseAiHybridConfig({ AI_HYBRID: "auto" }, TERMS), { reasons: [] }), { action: "local" });
});

test("observe は送らず、送るはずだったことだけを記録する（年齢や非公開で送れない分も）", () => {
  const config = parseAiHybridConfig({ AI_HYBRID: "observe" }, TERMS);
  assert.deepEqual(plan(config), { action: "record", outcome: "observed" });
  assert.deepEqual(plan(config, { blockers: ["minor"] }), { action: "record", outcome: "observed" });
  // 規約の改定前に auto を書いた場合も同じ
  assert.deepEqual(plan(parseAiHybridConfig({ AI_HYBRID: "auto" })), { action: "record", outcome: "observed" });
});

test("auto は、送れない理由・連続失敗の抑制・上限0 のどれかがあればローカル", () => {
  const config = parseAiHybridConfig({ AI_HYBRID: "auto" }, TERMS);
  for (const blocker of ["minor", "age_unverified", "private_post", "terms_not_accepted"] as const) {
    assert.deepEqual(plan(config, { blockers: [blocker] }), { action: "record", outcome: "local_ineligible" });
  }
  assert.deepEqual(plan(config, { circuitOpen: true }), { action: "record", outcome: "local_circuit_open" });
  const noBudget = parseAiHybridConfig({ AI_HYBRID: "auto", AI_HYBRID_DAILY_LIMIT: "0" }, TERMS);
  assert.deepEqual(plan(noBudget), { action: "record", outcome: "local_daily_limit" });
  assert.deepEqual(plan(config), { action: "reserve" });
});

test("規約の同意は YYYY-MM-DD で比べ、legacy や規約の版が無いときは同意なし", () => {
  assert.equal(acceptsAiHybridTerms("2027-01-01", "2027-01-01"), true);
  assert.equal(acceptsAiHybridTerms("2027-02-01", "2027-01-01"), true);
  assert.equal(acceptsAiHybridTerms("2026-12-01", "2027-01-01"), false);
  // 'legacy' は文字列比較だと '2027-…' より大きい。形で弾くこと。
  assert.equal(acceptsAiHybridTerms("legacy", "2027-01-01"), false);
  assert.equal(acceptsAiHybridTerms(null, "2027-01-01"), false);
  assert.equal(acceptsAiHybridTerms("2027-01-01", null), false);
});

test("連続5回失敗で10分止め、成功で数え直す", () => {
  const circuit = new AiHybridCircuit(5, 600_000);
  const t0 = 1_000_000;
  for (let i = 0; i < 4; i++) assert.equal(circuit.recordFailure(t0), false);
  circuit.recordSuccess();
  for (let i = 0; i < 4; i++) assert.equal(circuit.recordFailure(t0), false);
  assert.equal(circuit.isOpen(t0), false);
  assert.equal(circuit.recordFailure(t0), true);
  assert.equal(circuit.isOpen(t0), true);
  assert.equal(circuit.isOpen(t0 + 599_999), true);
  assert.equal(circuit.isOpen(t0 + 600_000), false);
});
