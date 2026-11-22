import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyRateLimitError } from "../src/misskey/api.js";
import { handleScheduledReply, noteImages, type ScheduledReplyDeps } from "../src/scheduledReply.js";
import type { SendJob } from "../src/sendQueue.js";
import { BOT_ID, note } from "./helpers.js";

function setup(overrides: Partial<ScheduledReplyDeps> = {}) {
  const claimed = new Map<string, string>();
  const jobs: SendJob[] = [];
  const replies: string[] = [];
  const userinfos: any[] = [];
  const deps: ScheduledReplyDeps = {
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
    answerQuestion: async (userinfo, theme) => {
      userinfos.push(userinfo);
      return `${theme} の答え、すてき！ @carol #タグ`;
    },
    replyToScheduledPost: async (userinfo, botPost) => {
      userinfos.push({ ...userinfo, botPost });
      return "リプありがとう！";
    },
    enqueue: (job) => jobs.push(job),
    createReply: async (_note, text) => {
      replies.push(text);
    },
    ...overrides,
  };
  const input = (replyId: string, extra: Partial<ReturnType<typeof note>> = {}) => ({
    note: note({ id: `r-${replyId}`, replyId, reply: { userId: BOT_ID }, text: "猫派です", ...extra }),
    userId: "misskey.io:alice",
    acct: "alice",
    text: "猫派です",
    languageName: "日本語" as const,
    displayName: "アリス",
  });
  const flush = async () => {
    for (const job of jobs.splice(0)) await job.run();
  };
  return { deps, claimed, jobs, replies, userinfos, input, flush };
}

test("朝の質問への直接の返信に1回だけ答え、本文は無害化する", async () => {
  const { deps, replies, userinfos, input, flush } = setup();
  assert.equal(await handleScheduledReply(input("q1"), deps), "answered-question");
  assert.equal(await handleScheduledReply(input("q1"), deps), "already-answered");
  await flush();
  assert.deepEqual(replies, ["犬派？猫派？ の答え、すてき！ ＠carol ＃タグ"]);
  assert.equal(userinfos[0].follower.did, "misskey.io:alice");
  assert.equal(userinfos[0].follower.displayName, "アリス");
  assert.deepEqual(userinfos[0].posts, ["猫派です"]);
});

test("気まぐれ・おやすみへの返信には、自分の投稿を渡して答える", async () => {
  const { deps, replies, userinfos, input, flush } = setup();
  assert.equal(await handleScheduledReply(input("w1"), deps), "answered-whimsical");
  await flush();
  assert.deepEqual(replies, ["リプありがとう！"]);
  assert.deepEqual(userinfos[0].botPost, { text: "今日はいい天気", linkTitle: "ニュース" });
});

test("定期ポスト以外への返信は扱わない", async () => {
  const { deps, jobs, input } = setup();
  assert.equal(await handleScheduledReply(input("other"), deps), "not-scheduled");
  assert.equal(jobs.length, 0);
});

test("日次上限・使えない本文のときは枠を戻す", async () => {
  const rpd = setup({ checkRPD: async () => false });
  assert.equal(await handleScheduledReply(rpd.input("q1"), rpd.deps), "rpd");
  assert.equal(rpd.claimed.size, 0);

  const unusable = setup({ replyToScheduledPost: async () => undefined });
  assert.equal(await handleScheduledReply(unusable.input("w1"), unusable.deps), "unusable");
  assert.equal(unusable.claimed.size, 0);

  const thrown = setup({
    answerQuestion: async () => {
      throw new Error("gemini down");
    },
  });
  await assert.rejects(handleScheduledReply(thrown.input("q1"), thrown.deps), /gemini down/);
  assert.equal(thrown.claimed.size, 0);
});

test("投稿に失敗したら枠を戻すが、429 では戻さない（キューが送り直す）", async () => {
  const failed = setup({ createReply: async () => { throw new Error("500"); } });
  await handleScheduledReply(failed.input("q1"), failed.deps);
  await assert.rejects(failed.flush(), /500/);
  assert.equal(failed.claimed.size, 0);

  const limited = setup({ createReply: async () => { throw new MisskeyRateLimitError("notes/create", 1000); } });
  await handleScheduledReply(limited.input("q1"), limited.deps);
  await assert.rejects(limited.flush(), MisskeyRateLimitError);
  assert.equal(limited.claimed.size, 1);
});

test("画像は閲覧注意でないものだけ、4枚まで渡す", () => {
  const files = [
    { url: "https://f/1.png", type: "image/png", isSensitive: false },
    { url: "https://f/2.png", type: "image/png", isSensitive: true },
    { url: "https://f/3.mp4", type: "video/mp4", isSensitive: false },
    ...[4, 5, 6, 7].map((i) => ({ url: `https://f/${i}.jpg`, type: "image/jpeg", isSensitive: false })),
  ];
  const images = noteImages(note({ files }));
  assert.deepEqual(images.map((image) => image.image_url), ["https://f/1.png", "https://f/4.jpg", "https://f/5.jpg", "https://f/6.jpg"]);
  assert.equal(images[0]!.origin, "direct");
});
