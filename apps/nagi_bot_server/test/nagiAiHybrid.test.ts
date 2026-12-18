import assert from "node:assert/strict";
import test from "node:test";

process.env.NAGI_BOT_DID ??= "did:plc:bot";
const {
  AiHybridCircuit,
  parseAiHybridConfig,
} = await import("@bsky-affirmative-bot/shared-configs");
const { planNagiHybridReply, isAdultBirthDate } = await import("../src/nagiAiHybrid.js");
const { generateWithHybridFallback } = await import("../src/createNagiReply.js");

type Deps = Parameters<typeof planNagiHybridReply>[1] & {};

const TERMS = "2027-01-01";
const now = new Date("2027-02-01T00:00:00Z");
const job = {
  sourceUri: "at://did:plc:alice/com.suibari.nagi.post/3abc",
  authorDid: "did:plc:alice",
  nextAttemptAt: new Date(now.getTime() - 10_000),
  recordJson: { text: "hello" },
};

function harness(
  env: Record<string, string>,
  options: {
    congestion?: { queueLength: number; waitSeconds: number };
    blockers?: string[];
    reserveId?: number | undefined;
    terms?: string | null;
    circuit?: InstanceType<typeof AiHybridCircuit>;
  } = {},
) {
  const config = parseAiHybridConfig(env, options.terms === undefined ? TERMS : options.terms);
  const calls = { measure: 0, blockers: 0, record: [] as any[], reserve: [] as any[], failed: [] as any[], logs: [] as any[] };
  const circuit = options.circuit ?? new AiHybridCircuit(config.failureLimit, config.cooldownSeconds * 1000);
  const deps: Deps = {
    config: () => config,
    circuit: () => circuit,
    measure: async () => {
      calls.measure += 1;
      return options.congestion ?? { queueLength: 11, waitSeconds: 0 };
    },
    loadBlockers: async () => {
      calls.blockers += 1;
      return (options.blockers ?? []) as any;
    },
    record: async (input) => {
      calls.record.push(input);
    },
    reserve: async (input, limit) => {
      calls.reserve.push({ input, limit });
      return "reserveId" in options ? options.reserveId : 42;
    },
    markFailed: async (id, error) => {
      calls.failed.push({ id, error });
    },
    log: (entry) => calls.logs.push(entry),
  };
  return { deps, calls, circuit };
}

test("off なら混雑も測らない", async () => {
  const { deps, calls } = harness({ AI_HYBRID: "off" });
  assert.equal(await planNagiHybridReply(job, deps, now), undefined);
  assert.equal(calls.measure, 0);
});

test("混雑していなければ記録もせずローカル", async () => {
  const { deps, calls } = harness({ AI_HYBRID: "auto" }, { congestion: { queueLength: 10, waitSeconds: 120 } });
  assert.equal(await planNagiHybridReply(job, deps, now), undefined);
  assert.equal(calls.blockers, 0);
  assert.equal(calls.record.length, 0);
  assert.equal(calls.reserve.length, 0);
});

test("observe は送らず、理由と送れない理由だけを記録する", async () => {
  const { deps, calls } = harness(
    { AI_HYBRID: "observe" },
    { congestion: { queueLength: 3, waitSeconds: 200 }, blockers: ["age_unverified"] },
  );
  assert.equal(await planNagiHybridReply(job, deps, now), undefined);
  assert.equal(calls.reserve.length, 0, "observe で枠を取ってはいけない");
  assert.equal(calls.record.length, 1);
  assert.equal(calls.record[0].outcome, "observed");
  assert.deepEqual(calls.record[0].reasons, ["wait"]);
  assert.deepEqual(calls.record[0].blockers, ["age_unverified"]);
  assert.deepEqual(calls.record[0].congestion, { queueLength: 3, waitSeconds: 200 });
});

test("規約の版がコードに無い間は、AI_HYBRID=auto / on でも送らない", async () => {
  for (const mode of ["auto", "on"]) {
    const { deps, calls } = harness({ AI_HYBRID: mode }, { terms: null });
    assert.equal(await planNagiHybridReply(job, deps, now), undefined, mode);
    assert.equal(calls.reserve.length, 0, mode);
    assert.equal(calls.record[0]?.outcome, "observed", mode);
    assert.equal(calls.record[0]?.mode, "observe", mode);
  }
});

test("auto：18歳未満・年齢未確認・非公開・規約未同意はローカル", async () => {
  for (const blocker of ["minor", "age_unverified", "private_post", "terms_not_accepted"]) {
    const { deps, calls } = harness({ AI_HYBRID: "auto" }, { blockers: [blocker] });
    assert.equal(await planNagiHybridReply(job, deps, now), undefined, blocker);
    assert.equal(calls.reserve.length, 0, blocker);
    assert.equal(calls.record[0].outcome, "local_ineligible", blocker);
  }
});

test("auto：枠が取れたら Gemini のテキストルートで返す。上限ならローカル", async () => {
  const { deps, calls } = harness({ AI_HYBRID: "auto" });
  const plan = await planNagiHybridReply(job, deps, now);
  assert.ok(plan);
  assert.equal(plan.eventId, 42);
  assert.equal(plan.route.provider, "gemini");
  assert.equal(plan.route.route, "35-lite-standard");
  assert.match(plan.route.model, /^gemini-/);
  assert.doesNotMatch(plan.route.model, /image/);
  assert.equal(plan.route.timeoutMs, 20_000);
  assert.equal(calls.reserve[0].limit, 130);

  const limited = harness({ AI_HYBRID: "auto" }, { reserveId: undefined });
  assert.equal(await planNagiHybridReply(job, limited.deps, now), undefined);
  assert.equal(limited.calls.reserve.length, 1);
});

test("on は混雑していなくても回す（それでも年齢・非公開・上限は効く）", async () => {
  const { deps } = harness({ AI_HYBRID: "on" }, { congestion: { queueLength: 0, waitSeconds: 0 } });
  const plan = await planNagiHybridReply(job, deps, now);
  assert.equal(plan?.route.provider, "gemini");
  const minor = harness({ AI_HYBRID: "on" }, { congestion: { queueLength: 0, waitSeconds: 0 }, blockers: ["minor"] });
  assert.equal(await planNagiHybridReply(job, minor.deps, now), undefined);
});

test("失敗を記録し、連続5回で10分止める。止めている間はローカル", async () => {
  const circuit = new AiHybridCircuit(5, 600_000);
  const { deps, calls } = harness({ AI_HYBRID: "auto" }, { circuit });
  for (let i = 0; i < 5; i++) {
    const plan = await planNagiHybridReply(job, deps, now);
    assert.ok(plan, `attempt ${i + 1}`);
    await plan.onFailure(new Error("503"));
  }
  assert.equal(calls.failed.length, 5);
  assert.equal(calls.failed[0].id, 42);
  assert.equal(circuit.isOpen(), true);
  assert.equal(await planNagiHybridReply(job, deps, new Date()), undefined);
  assert.equal(calls.record.at(-1).outcome, "local_circuit_open");
});

test("判定が落ちてもローカルで続ける", async () => {
  const { deps } = harness({ AI_HYBRID: "auto" });
  deps.measure = async () => {
    throw new Error("db down");
  };
  assert.equal(await planNagiHybridReply(job, deps, now), undefined);
});

test("Gemini が失敗したら再試行せず、すぐローカルで1回だけ作り直す", async () => {
  const geminiRoute = { route: "35-lite-standard" as const, model: "gemini-x", provider: "gemini" as const };
  const localRoute = { route: "ollama-chat" as const, model: "gemma" };
  const events: string[] = [];
  const hybrid = {
    fallback: localRoute,
    onSuccess: () => events.push("success"),
    onFailure: async () => {
      events.push("failure");
    },
  };
  const tried: string[] = [];
  const result = await generateWithHybridFallback(geminiRoute, hybrid, async (route) => {
    tried.push(route.model);
    if (route.provider === "gemini") throw new Error("503");
    return "local reply";
  });
  assert.equal(result, "local reply");
  assert.deepEqual(tried, ["gemini-x", "gemma"]);
  assert.deepEqual(events, ["failure"]);

  // 成功なら Gemini の1回だけ
  tried.length = 0;
  events.length = 0;
  assert.equal(
    await generateWithHybridFallback(geminiRoute, hybrid, async (route) => {
      tried.push(route.model);
      return "gemini reply";
    }),
    "gemini reply",
  );
  assert.deepEqual(tried, ["gemini-x"]);
  assert.deepEqual(events, ["success"]);

  // ハイブリッドでなければ、渡されたルートで1回だけ
  tried.length = 0;
  await generateWithHybridFallback(localRoute, undefined, async (route) => {
    tried.push(route.model);
    return "x";
  });
  assert.deepEqual(tried, ["gemma"]);
});

test("成人の判定は18歳の誕生日当日から", () => {
  assert.equal(isAdultBirthDate("2009-02-01", now), true);
  assert.equal(isAdultBirthDate("2009-02-02", now), false);
  assert.equal(isAdultBirthDate("not-a-date", now), false);
});
