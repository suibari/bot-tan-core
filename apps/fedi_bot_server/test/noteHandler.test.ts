import assert from "node:assert/strict";
import test from "node:test";
import type { FeatureIntentResult } from "@bsky-affirmative-bot/bot-brain/feature-intent";
import { handleNote, type NoteHandlerDeps } from "../src/noteHandler.js";
import type { SendJob } from "../src/sendQueue.js";
import { BOT_ID, note } from "./helpers.js";

const NOW = new Date("2026-11-22T00:01:00.000Z");
const none: FeatureIntentResult = { detector: "llm", intents: new Set() };

function setup(overrides: Partial<NoteHandlerDeps> = {}) {
  const jobs: SendJob[] = [];
  const replies: { noteId: string; text: string }[] = [];
  const frequencies: [string, number][] = [];
  const intentInputs: unknown[] = [];
  const deps: NoteHandlerDeps = {
    host: "misskey.io",
    botUserId: BOT_ID,
    isFollower: () => true,
    getReplyFrequency: async () => 100,
    setReplyFrequency: async (userId, frequency) => {
      frequencies.push([userId, frequency]);
    },
    claimReplySlot: async () => true,
    resolveIntents: async (input) => {
      intentInputs.push(input);
      return none;
    },
    createPredefinedReply: async ({ displayName }) => `${displayName}さん、えらい！ #えらい`,
    enqueue: (job) => jobs.push(job),
    createReply: async (target, text) => {
      replies.push({ noteId: target.id, text });
    },
    now: () => NOW,
    random: () => 0,
    ...overrides,
  };
  const flush = async () => {
    for (const job of jobs) await job.run();
  };
  return { deps, jobs, replies, frequencies, intentInputs, flush };
}

test("フォロワーの普通の投稿に定型文を返す（本文は無害化してから）", async () => {
  const { deps, jobs, replies, flush } = setup();
  assert.equal(await handleNote(note(), deps), "replied");
  assert.equal(jobs[0]?.droppable, true);
  await flush();
  assert.deepEqual(replies, [{ noteId: "n1", text: "アリスさん、えらい！ ＃えらい" }]);
});

test("英語のノートにも日本語の定型文を返す", async () => {
  const languages: string[] = [];
  const { deps } = setup({
    createPredefinedReply: async ({ languageName, displayName }) => {
      languages.push(languageName);
      return `${displayName}さん、えらい！`;
    },
  });
  assert.equal(await handleNote(note({ text: "I finished my homework!" }), deps), "replied");
  assert.deepEqual(languages, ["日本語"]);
});

test("フォロワーでなければ何もしない", async () => {
  const { deps, jobs } = setup({ isFollower: () => false });
  assert.equal(await handleNote(note(), deps), "not-follower");
  assert.equal(jobs.length, 0);
});

test("10分以内なら返さない", async () => {
  const { deps, jobs } = setup({ claimReplySlot: async () => false });
  assert.equal(await handleNote(note(), deps), "interval");
  assert.equal(jobs.length, 0);
});

test("返信頻度0なら返信は返さないが、絵文字は付ける（#293）", async () => {
  const reacted: string[] = [];
  const { deps, jobs } = setup({
    getReplyFrequency: async () => 0,
    autoReact: async (context) => {
      reacted.push(context.note.id);
    },
  });
  assert.equal(await handleNote(note(), deps), "frequency-dropped");
  assert.equal(jobs.length, 0);
  assert.deepEqual(reacted, ["n1"]);
});

test("確率で返信を見送る投稿も、10分間隔の枠を使う", async () => {
  let claimed = 0;
  const { deps } = setup({
    getReplyFrequency: async () => 0,
    claimReplySlot: async () => {
      claimed += 1;
      return true;
    },
  });
  assert.equal(await handleNote(note(), deps), "frequency-dropped");
  assert.equal(claimed, 1);
});

test("10分間隔の制限に当たっていたら、返信頻度によらず絵文字も付けない", async () => {
  for (const frequency of [0, 100]) {
    const reacted: string[] = [];
    let frequencyRead = false;
    const { deps, jobs } = setup({
      claimReplySlot: async () => false,
      getReplyFrequency: async () => {
        frequencyRead = true;
        return frequency;
      },
      autoReact: async (context) => {
        reacted.push(context.note.id);
      },
    });
    assert.equal(await handleNote(note(), deps), "interval");
    assert.equal(jobs.length, 0);
    assert.deepEqual(reacted, []);
    assert.equal(frequencyRead, false);
  }
});

test("通常の流れ：確率が当たれば定型文を並べてから絵文字を付ける", async () => {
  const order: string[] = [];
  const { deps, jobs } = setup({
    enqueue: (job) => {
      order.push("reply");
      jobs.push(job);
    },
    autoReact: async () => {
      order.push("react");
    },
  });
  assert.equal(await handleNote(note(), deps), "replied");
  assert.deepEqual(order, ["reply", "react"]);
});

test("絵文字の失敗は、見送りの結果に影響させない", async () => {
  const { deps } = setup({
    getReplyFrequency: async () => 0,
    autoReact: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(await handleNote(note(), deps), "frequency-dropped");
});

test("返信頻度は確率で効く", async () => {
  const { deps } = setup({ getReplyFrequency: async () => 30, random: () => 0.5 });
  assert.equal(await handleNote(note(), deps), "frequency-dropped");
  const { deps: deps2 } = setup({ getReplyFrequency: async () => 30, random: () => 0.29 });
  assert.equal(await handleNote(note(), deps2), "replied");
});

test("返信頻度コマンドを保存して確認を返す", async () => {
  const { deps, frequencies, replies, jobs, intentInputs, flush } = setup({
    resolveIntents: async (input) => {
      intentInputs.push(input);
      return { detector: "llm", intents: new Set(["reply_frequency"]), replyFrequency: 30 };
    },
  });
  const outcome = await handleNote(note({ text: "@bot freq30", mentions: [BOT_ID] }), deps);
  assert.equal(outcome, "frequency-set");
  assert.deepEqual(frequencies, [["misskey.io:alice", 30]]);
  assert.equal(jobs[0]?.droppable, false);
  await flush();
  assert.match(replies[0]!.text, /30%/);
  // 意図判定には呼ばれたこと・許可する機能を渡す
  assert.deepEqual(intentInputs[0], {
    text: "@bot freq30",
    isReplyOrMentionToMe: true,
    isCommunityMember: false,
    allowedIntents: ["reply_frequency"],
  });
});

test("定期ポストの返答処理が無ければ botへの返信は扱わない", async () => {
  const { deps, jobs } = setup();
  const outcome = await handleNote(note({ replyId: "p1", reply: { userId: BOT_ID } }), deps);
  assert.equal(outcome, "ignored-reply");
  assert.equal(jobs.length, 0);
});

test("古いノートと対象外のノートは意図判定も呼ばない", async () => {
  const { deps, intentInputs } = setup({ now: () => new Date("2026-11-22T01:00:00.000Z") });
  assert.equal(await handleNote(note(), deps), "too-old");
  assert.equal(await handleNote(note({ cw: "ネタバレ" }), deps), "skipped");
  assert.equal(intentInputs.length, 0);
});

test("botへの返信は定期ポストの返答処理へ渡し、照合しなければ無視する", async () => {
  const inputs: unknown[] = [];
  const { deps } = setup({
    handleScheduledReply: async (input) => {
      inputs.push(input);
      return input.note.replyId === "q1" ? "answered-question" : "not-scheduled";
    },
  });
  const answer = note({ id: "a1", replyId: "q1", reply: { userId: BOT_ID }, text: "猫派！" });
  assert.equal(await handleNote(answer, deps), "answered-question");
  assert.deepEqual(inputs[0], {
    note: answer,
    userId: "misskey.io:alice",
    acct: "alice",
    text: "猫派！",
      displayName: "アリス",
  });
  const other = note({ id: "a2", replyId: "x", reply: { userId: BOT_ID } });
  assert.equal(await handleNote(other, deps), "ignored-reply");
});

test("親ノートが省略された返信は定期ポストの ID でだけ照合する", async () => {
  const { deps, intentInputs, jobs } = setup({
    handleScheduledReply: async ({ note }) =>
      note.replyId === "q1" ? "answered-question" : "not-scheduled",
  });

  assert.equal(await handleNote(note({ replyId: "q1" }), deps), "answered-question");
  assert.equal(await handleNote(note({ replyId: "other", reply: null, mentions: [BOT_ID] }), deps), "skipped");
  assert.equal(await handleNote(note({ replyId: "q1", reply: { userId: "bob" } }), deps), "skipped");
  assert.equal(await handleNote(note({ replyId: "q1", cw: "ネタバレ" }), deps), "skipped");
  assert.equal(intentInputs.length, 0);
  assert.equal(jobs.length, 0);
});

test("占いを頼まれたら占いへ渡し、間隔が空いていなければ定型文へ流す", async () => {
  const fortuneIntent: FeatureIntentResult = { detector: "llm", intents: new Set(["fortune"]) };
  const contexts: unknown[] = [];
  const { deps, intentInputs } = setup({
    resolveIntents: async (input) => {
      intentInputs.push(input);
      return fortuneIntent;
    },
    handleFortune: async (context) => {
      contexts.push(context);
      return "fortune";
    },
    handleAnalyze: async () => "analyze",
  });
  const called = note({ text: "@bot 占って", mentions: [BOT_ID] });
  assert.equal(await handleNote(called, deps), "fortune");
  assert.deepEqual((intentInputs[0] as any).allowedIntents, ["reply_frequency", "fortune", "analyze"]);
  assert.equal((contexts[0] as any).userId, "misskey.io:alice");

  const { deps: busy } = setup({
    resolveIntents: async () => fortuneIntent,
    handleFortune: async () => "unavailable",
  });
  assert.equal(await handleNote(called, busy), "replied");
});

test("性格分析を頼まれたら性格分析へ渡す", async () => {
  const { deps } = setup({
    resolveIntents: async () => ({ detector: "llm", intents: new Set(["analyze"]) }),
    handleAnalyze: async () => "analyze-too-few",
  });
  assert.equal(await handleNote(note({ text: "@bot 性格分析して", mentions: [BOT_ID] }), deps), "analyze-too-few");
});

test("全肯定は送り終えてから記録し、送信に失敗したら数えない", async () => {
  const recorded: string[] = [];
  const recordAffirmation = async (userId: string) => {
    recorded.push(userId);
  };
  const ok = setup({ recordAffirmation });
  await handleNote(note(), ok.deps);
  assert.deepEqual(recorded, [], "キューに積んだだけでは数えない");
  await ok.flush();
  assert.equal(recorded.length, 1);
  assert.match(recorded[0]!, /^misskey\.io:/);

  const failing = setup({
    recordAffirmation,
    createReply: async () => {
      throw new Error("send failed");
    },
  });
  await handleNote(note(), failing.deps);
  await assert.rejects(failing.flush());
  assert.equal(recorded.length, 1);
});

test("定型文リプライのあと、自動リアクションを呼ぶ。失敗しても返信は出る", async () => {
  const reacted: string[] = [];
  const ok = setup({
    autoReact: async (context) => {
      reacted.push(context.note.id);
    },
  });
  assert.equal(await handleNote(note(), ok.deps), "replied");
  assert.deepEqual(reacted, ["n1"]);
  // 返信が先に並んでいる
  assert.equal(ok.jobs[0]?.label, "reply n1");

  const broken = setup({
    autoReact: async () => {
      throw new Error("ollama down");
    },
  });
  assert.equal(await handleNote(note(), broken.deps), "replied");
  await broken.flush();
  assert.equal(broken.replies.length, 1);
});

test("定型文を返さなかったときは自動リアクションも付けない", async () => {
  const reacted: string[] = [];
  const { deps } = setup({
    claimReplySlot: async () => false,
    autoReact: async (context) => {
      reacted.push(context.note.id);
    },
  });
  assert.equal(await handleNote(note(), deps), "interval");
  assert.deepEqual(reacted, []);
});

test("ダイレクトの依頼も受けて機能へ渡す", async () => {
  const analyzeIntent: FeatureIntentResult = { detector: "llm", intents: new Set(["analyze"]) };
  const { deps, intentInputs } = setup({
    resolveIntents: async (input) => {
      intentInputs.push(input);
      return analyzeIntent;
    },
    handleAnalyze: async () => "analyze",
  });
  const direct = note({
    visibility: "specified",
    visibleUserIds: [BOT_ID],
    mentions: [BOT_ID],
    text: "@bottan 私の性格を分析してください",
  });
  assert.equal(await handleNote(direct, deps), "analyze");
  assert.equal((intentInputs[0] as { isReplyOrMentionToMe: boolean }).isReplyOrMentionToMe, true);
});

test("botたん宛てなのに返さないときだけ理由をログに出す", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.join(" ")));
  const { deps } = setup({ isFollower: (id) => id !== "stranger" });
  await handleNote(note({ mentions: [BOT_ID], cw: "注意" }), deps);
  await handleNote(note({ userId: "stranger", mentions: [BOT_ID] }), deps);
  await handleNote(note({ cw: "注意" }), deps);
  await handleNote(note({ userId: BOT_ID, user: { id: BOT_ID, username: "bottan", host: null, name: null }, replyId: "w1", reply: { userId: BOT_ID } }), deps);
  assert.deepEqual(logs, [
    "[INFO][FEDI][alice] note to bot skipped: cw (public)",
    "[INFO][FEDI][alice] note to bot skipped: not a follower",
  ]);
});
