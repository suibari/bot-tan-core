import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyRateLimitError } from "../src/misskey/api.js";
import type { MisskeyReactionNotification } from "../src/misskey/types.js";
import { handleScheduledReaction, type ScheduledReactionDeps } from "../src/scheduledReaction.js";
import { handleScheduledReply, type ScheduledReplyDeps } from "../src/scheduledReply.js";
import type { SendJob } from "../src/sendQueue.js";
import { BOT_ID, note } from "./helpers.js";

function setup(overrides: Partial<ScheduledReactionDeps> = {}) {
  const claimed = new Map<string, string>();
  const jobs: SendJob[] = [];
  const replies: { noteId: string; text: string }[] = [];
  const generated: any[] = [];
  const deps: ScheduledReactionDeps = {
    host: "misskey.io",
    botUserId: BOT_ID,
    isFollower: (id) => id !== "stranger",
    getQuestionState: async () => ({ noteId: "q1", theme: "犬派？猫派？" }),
    getScheduledPostContext: async () => ({ noteId: "w1", text: "今日はいい天気", linkTitle: "ニュース" }),
    claim: async (userId, column, noteId) => {
      const key = `${userId}:${column}`;
      if (claimed.get(key) === noteId) return false;
      claimed.set(key, noteId);
      return true;
    },
    release: async (userId, column, noteId) => {
      const key = `${userId}:${column}`;
      if (claimed.get(key) === noteId) claimed.delete(key);
    },
    checkRPD: async () => true,
    describeReaction: async (reaction) => ({ emoji: reaction }),
    generate: async (userinfo, options) => {
      generated.push({ userinfo, ...options });
      return "わーい、晴れの日に🎉ありがと！ @carol #タグ";
    },
    enqueue: (job) => jobs.push(job),
    createReply: async (target, text) => {
      replies.push({ noteId: target.id, text });
    },
    ...overrides,
  };
  const reaction = (
    noteId: string,
    user: Partial<MisskeyReactionNotification["user"]> = {},
  ): MisskeyReactionNotification => ({
    id: `n-${noteId}`,
    type: "reaction",
    createdAt: "2026-12-01T00:00:00.000Z",
    userId: user.id ?? "alice",
    user: { id: "alice", username: "alice", host: null, name: "アリス", isBot: false, ...user },
    note: note({ id: noteId, userId: BOT_ID }),
    reaction: "🎉",
  });
  const flush = async () => {
    for (const job of jobs.splice(0)) await job.run();
  };
  return { deps, claimed, jobs, replies, generated, reaction, flush };
}

test("気まぐれへのリアクションに1回だけ、メンション付きで定期ポストへ返す", async () => {
  const { deps, replies, generated, reaction, flush } = setup();
  assert.equal(await handleScheduledReaction(reaction("w1"), deps), "answered-whimsical");
  assert.equal(await handleScheduledReaction(reaction("w1"), deps), "already-answered");
  await flush();
  assert.deepEqual(replies, [{ noteId: "w1", text: "@alice わーい、晴れの日に🎉ありがと！ ＠carol ＃タグ" }]);
  assert.equal(generated[0].userinfo.follower.did, "misskey.io:alice");
  assert.equal(generated[0].userinfo.follower.displayName, "アリス");
  assert.deepEqual(generated[0].botPost, { text: "今日はいい天気", linkTitle: "ニュース" });
  assert.deepEqual(generated[0].reaction, { emoji: "🎉" });
});

test("他サーバの人には acct 全体でメンションする。朝の質問はテーマを渡す", async () => {
  const { deps, replies, generated, reaction, flush } = setup();
  assert.equal(
    await handleScheduledReaction(reaction("q1", { id: "bob", username: "bob", host: "mstdn.jp" }), deps),
    "answered-question",
  );
  await flush();
  assert.match(replies[0]!.text, /^@bob@mstdn\.jp /);
  assert.deepEqual(generated[0].botPost, { text: "今日の質問: 犬派？猫派？" });
});

test("定期ポスト以外・フォロワー以外・bot・自分のリアクションには返さない", async () => {
  const { deps, jobs, reaction, claimed } = setup();
  assert.equal(await handleScheduledReaction(reaction("other"), deps), "not-scheduled");
  assert.equal(await handleScheduledReaction(reaction("w1", { id: "stranger" }), deps), "not-follower");
  assert.equal(await handleScheduledReaction(reaction("w1", { id: "b", isBot: true }), deps), "bot-author");
  assert.equal(await handleScheduledReaction(reaction("w1", { id: BOT_ID }), deps), "own");
  assert.equal(jobs.length, 0);
  assert.equal(claimed.size, 0);
});

test("日次上限・使えない本文・送信失敗のときは枠を戻す。429 では戻さない", async () => {
  const rpd = setup({ checkRPD: async () => false });
  assert.equal(await handleScheduledReaction(rpd.reaction("w1"), rpd.deps), "rpd");
  assert.equal(rpd.claimed.size, 0);

  const empty = setup({ generate: async () => undefined });
  assert.equal(await handleScheduledReaction(empty.reaction("w1"), empty.deps), "unusable");
  assert.equal(empty.claimed.size, 0);

  const fail = setup({ createReply: async () => { throw new Error("500"); } });
  await handleScheduledReaction(fail.reaction("w1"), fail.deps);
  await assert.rejects(fail.flush());
  assert.equal(fail.claimed.size, 0);

  const limited = setup({ createReply: async () => { throw new MisskeyRateLimitError("notes/create", 1000); } });
  await handleScheduledReaction(limited.reaction("w1"), limited.deps);
  await assert.rejects(limited.flush());
  assert.equal(limited.claimed.size, 1);
});

test("返信とリアクションは同じ枠。早いほうにだけ返す", async () => {
  const { deps, reaction, claimed } = setup();
  const replyDeps: ScheduledReplyDeps = {
    getQuestionState: deps.getQuestionState,
    getScheduledPostContext: deps.getScheduledPostContext,
    claim: deps.claim,
    release: deps.release,
    checkRPD: deps.checkRPD,
    answerQuestion: async () => "答え",
    replyToScheduledPost: async () => "返事",
    enqueue: () => {},
    createReply: async () => {},
  };
  const reply = {
    note: note({ id: "r1", replyId: "w1", reply: { userId: BOT_ID }, text: "いい天気！" }),
    userId: "misskey.io:alice",
    acct: "alice",
    text: "いい天気！",
    displayName: "アリス",
  };
  assert.equal(await handleScheduledReply(reply, replyDeps), "answered-whimsical");
  assert.equal(await handleScheduledReaction(reaction("w1"), deps), "already-answered");
  assert.equal(claimed.size, 1);
});
