import assert from "node:assert/strict";
import test from "node:test";
import type { GeneratedImage, MoodSpritePlan } from "@bsky-affirmative-bot/bot-brain";
import type { MoodSpriteRow } from "@bsky-affirmative-bot/database";
import {
  moodSpriteTick,
  resetMoodSpriteWorkerState,
  type MoodSpriteDeps,
} from "../src/moodSpriteWorker.js";

const row = (overrides: Partial<MoodSpriteRow> = {}): MoodSpriteRow => ({
  id: 10,
  status: "FreeTime",
  mood: "全肯定たんは自室のソファでモルフォの隣に座っています。",
  school_nap: false,
  state: "queued",
  plan: null,
  image: null,
  reused_from: null,
  error: null,
  created_at: new Date("2026-12-08T00:00:00Z"),
  finished_at: null,
  ...overrides,
});

const plan: MoodSpritePlan = {
  action: "She strokes Morpho's fur.",
  props: ["a sofa"],
  outfit: "casual",
  companions: ["morpho"],
  expression: "happy",
};

const image = (conflict = 0, empty = false): GeneratedImage => ({
  data: Buffer.from("png"),
  mimeType: "image/png",
  width: 1024,
  height: 1024,
  cutout: { conflict, empty },
});

function fakeDeps(overrides: Partial<MoodSpriteDeps> = {}) {
  const calls: string[] = [];
  const prompts: string[] = [];
  const results: Array<{ id: number; result?: unknown; error?: string }> = [];
  const deps: MoodSpriteDeps = {
    enabled: () => true,
    take: async () => row(),
    currentSourceId: async () => undefined,
    pickSleep: async () => undefined,
    ollamaReady: async () => true,
    plan: async () => {
      calls.push("plan");
      return plan;
    },
    draw: async (prompt) => {
      calls.push("draw");
      prompts.push(prompt);
      return image();
    },
    pixelize: async () => Buffer.from("sprite"),
    complete: async (id, result) => void results.push({ id, result }),
    fail: async (id, error) => void results.push({ id, error }),
    unload: async () => void calls.push("unload"),
    prune: async () => undefined,
    now: () => 1_000_000,
    ...overrides,
  };
  return { deps, calls, prompts, results };
}

test("plans before drawing and stores the pixelized sprite", async () => {
  resetMoodSpriteWorkerState();
  const { deps, calls, results } = fakeDeps();
  await moodSpriteTick(deps);
  assert.deepEqual(calls, ["plan", "draw"]);
  assert.deepEqual(results, [{ id: 10, result: { plan, image: Buffer.from("sprite").toString("base64") } }]);
});

test("unloads the sidecar once the queue is empty", async () => {
  resetMoodSpriteWorkerState();
  let queue: MoodSpriteRow[] = [row()];
  const { deps, calls } = fakeDeps({ take: async () => queue.shift() });
  await moodSpriteTick(deps);
  await moodSpriteTick(deps);
  await moodSpriteTick(deps);
  assert.deepEqual(calls, ["plan", "draw", "unload"]);
});

test("waits without drawing while Ollama is not fully on the GPU", async () => {
  resetMoodSpriteWorkerState();
  const { deps, calls, results } = fakeDeps({ ollamaReady: async () => false });
  await moodSpriteTick(deps);
  assert.deepEqual(calls, []);
  assert.deepEqual(results, []);
});

test("reuses a sleeping sprite without touching the GPU", async () => {
  resetMoodSpriteWorkerState();
  let previous: number | undefined;
  const { deps, calls, results } = fakeDeps({
    take: async () => row({ status: "Sleep" }),
    currentSourceId: async () => 3,
    pickSleep: async (_schoolNap, previousId) => {
      previous = previousId;
      return { id: 5, image: "c2xlZXA=", plan: { sleeping: true } };
    },
    ollamaReady: async () => assert.fail("must not ask Ollama"),
  });
  await moodSpriteTick(deps);
  assert.equal(previous, 3);
  assert.deepEqual(calls, []);
  assert.deepEqual(results, [{ id: 10, result: { plan: { sleeping: true }, image: "c2xlZXA=", reusedFrom: 5 } }]);
});

test("asks for the school pool and the school plan during a weekday second sleep", async () => {
  resetMoodSpriteWorkerState();
  const asked: unknown[] = [];
  const { deps } = fakeDeps({
    take: async () => row({ status: "Sleep", school_nap: true }),
    pickSleep: async (schoolNap) => {
      asked.push(schoolNap);
      return undefined;
    },
    plan: async (status, _mood, schoolNap) => {
      asked.push([status, schoolNap]);
      return plan;
    },
  });
  await moodSpriteTick(deps);
  assert.deepEqual(asked, [true, ["Sleep", true]]);
});

test("redraws once with the other chroma key when the subject clashes", async () => {
  resetMoodSpriteWorkerState();
  const conflicts = [0.2, 0.01];
  const { deps, prompts, results } = fakeDeps({
    draw: async (prompt) => {
      prompts.push(prompt);
      return image(conflicts.shift());
    },
  });
  await moodSpriteTick(deps);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /magenta/);
  assert.match(prompts[1], /green/);
  assert.equal(results[0].error, undefined);
});

test("marks the row failed instead of retrying", async () => {
  resetMoodSpriteWorkerState();
  const { deps, results } = fakeDeps({
    draw: async () => {
      throw new Error("imagegen HTTP 500");
    },
  });
  await moodSpriteTick(deps);
  assert.deepEqual(results, [{ id: 10, error: "generation_failed" }]);

  const empty = fakeDeps({ plan: async () => null });
  await moodSpriteTick(empty.deps);
  assert.deepEqual(empty.results, [{ id: 10, error: "plan_failed" }]);
});

test("does nothing while disabled", async () => {
  resetMoodSpriteWorkerState();
  const { deps, calls } = fakeDeps({ enabled: () => false, take: async () => assert.fail("must not take") });
  await moodSpriteTick(deps);
  assert.deepEqual(calls, []);
});
