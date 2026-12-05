import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyRateLimitError } from "../src/misskey/api.js";
import {
  analyzableTexts,
  fortunePostAction,
  handleAnalyze,
  handleFortune,
  MIN_ANALYZE_NOTES,
  type AnalyzeDeps,
  type FortuneDeps,
  type ImageReply,
} from "../src/imageFeatures.js";
import type { FediNoteContext } from "../src/noteContext.js";
import type { SendJob } from "../src/sendQueue.js";
import { note } from "./helpers.js";

const NOW = new Date("2026-11-22T00:00:00.000Z");

const context = (overrides: Partial<FediNoteContext> = {}): FediNoteContext => ({
  note: note({ id: "c1", text: "占って！" }),
  userId: "misskey.io:alice",
  acct: "alice",
  text: "占って！",
  displayName: "アリス @someone",
  ...overrides,
});

function base() {
  const slots = new Map<string, Date>();
  const jobs: SendJob[] = [];
  const imageReplies: ImageReply[] = [];
  const textReplies: string[] = [];
  const deps = {
    claim: async (userId: string, column: string, now: Date) => {
      const key = `${userId}:${column}`;
      if (slots.has(key)) return false;
      slots.set(key, now);
      return true;
    },
    release: async (userId: string, column: string, claimedAt: Date) => {
      const key = `${userId}:${column}`;
      if (slots.get(key)?.getTime() === claimedAt.getTime()) slots.delete(key);
    },
    checkRPD: async () => true,
    enqueue: (job: SendJob) => jobs.push(job),
    replyWithImage: async (_note: unknown, reply: ImageReply) => {
      imageReplies.push(reply);
    },
    replyText: async (_note: unknown, text: string) => {
      textReplies.push(text);
    },
    now: () => NOW,
  };
  const flush = async () => {
    for (const job of jobs.splice(0)) await job.run();
  };
  return { slots, jobs, imageReplies, textReplies, deps, flush };
}

test("占い: 画像付きで返し、本文は無害化、代替テキストに占い本文を入れる", async () => {
  const { deps, imageReplies, slots, flush } = base();
  const fortuneDeps: FortuneDeps = {
    ...deps,
    createFortune: async () => ({ text: "【今日の運勢】笑顔の日", data: Buffer.from("png"), mimeType: "image/png" }),
  };
  assert.equal(await handleFortune(context(), fortuneDeps), "fortune");
  await flush();
  assert.match(imageReplies[0]!.text, /^アリス ＠someoneさんを占ったよ！/);
  assert.doesNotMatch(imageReplies[0]!.text, /labeler|バッジ/);
  assert.equal(imageReplies[0]!.image.alt, "【今日の運勢】笑顔の日");
  assert.equal(slots.size, 1);
  // 8時間以内の2回目は unavailable（呼び出し側が定型文へ流す）
  assert.equal(await handleFortune(context(), fortuneDeps), "unavailable");
});

test("占い・分析は送り終えたときだけ回数を記録し、送信失敗では数えない", async () => {
  const sent: string[] = [];
  const ok = base();
  const recordSent = async (feature: string) => {
    sent.push(feature);
  };
  await handleFortune(context(), {
    ...ok.deps,
    recordSent,
    createFortune: async () => ({ text: "運勢", data: Buffer.from("png"), mimeType: "image/png" }),
  });
  assert.deepEqual(sent, [], "キューに積んだだけでは数えない");
  await ok.flush();
  assert.deepEqual(sent, ["fortune"]);

  const failing = base();
  await handleFortune(context(), {
    ...failing.deps,
    recordSent,
    replyWithImage: async () => {
      throw new Error("upload failed");
    },
    createFortune: async () => ({ text: "運勢", data: Buffer.from("png"), mimeType: "image/png" }),
  });
  await assert.rejects(failing.flush());
  assert.deepEqual(sent, ["fortune"]);

  // 記録の失敗は返信済みの送信を失敗扱いにしない（枠も戻さない）
  const broken = base();
  await handleFortune(context(), {
    ...broken.deps,
    recordSent: async () => {
      throw new Error("db down");
    },
    createFortune: async () => ({ text: "運勢", data: Buffer.from("png"), mimeType: "image/png" }),
  });
  await broken.flush();
  assert.equal(broken.slots.size, 1);
});

test("占い: 日次上限・生成失敗・送信失敗では枠を戻し、429 では戻さない", async () => {
  const rpd = base();
  assert.equal(
    await handleFortune(context(), { ...rpd.deps, checkRPD: async () => false, createFortune: async () => { throw new Error("x"); } }),
    "rpd",
  );
  assert.equal(rpd.slots.size, 0);

  const broken = base();
  await assert.rejects(
    handleFortune(context(), { ...broken.deps, createFortune: async () => { throw new Error("gemini down"); } }),
    /gemini down/,
  );
  assert.equal(broken.slots.size, 0);

  const sendFail = base();
  const ok = async () => ({ text: "t", data: Buffer.from("png"), mimeType: "image/png" });
  await handleFortune(context(), { ...sendFail.deps, createFortune: ok, replyWithImage: async () => { throw new Error("500"); } });
  await assert.rejects(sendFail.flush(), /500/);
  assert.equal(sendFail.slots.size, 0);

  const limited = base();
  await handleFortune(context(), {
    ...limited.deps,
    createFortune: ok,
    replyWithImage: async () => { throw new MisskeyRateLimitError("drive/files/create", 1000); },
  });
  await assert.rejects(limited.flush(), MisskeyRateLimitError);
  assert.equal(limited.slots.size, 1);
});

const manyNotes = (count: number) =>
  Array.from({ length: count }, (_, i) => note({ id: `n${i}`, text: `ノート${i}` }));

function analyzeDeps(b: ReturnType<typeof base>, overrides: Partial<AnalyzeDeps> = {}): AnalyzeDeps {
  return {
    ...b.deps,
    fetchNotes: async () => manyNotes(MIN_ANALYZE_NOTES),
    createAnalysis: async () => ({
      analysis: "やさしい人",
      titleJa: "癒やしの哲学者",
      data: Buffer.from("png"),
      mimeType: "image/png",
    }),
    isTitleUsable: () => true,
    ...overrides,
  };
}

test("性格分析: ノートだけを渡し、称号は本文で伝える", async () => {
  const b = base();
  let posts: string[] = [];
  const outcome = await handleAnalyze(
    context({ text: "性格分析して" }),
    analyzeDeps(b, {
      createAnalysis: async (userinfo) => {
        posts = userinfo.posts ?? [];
        assert.equal(userinfo.likedByFollower, undefined);
        return { analysis: "やさしい人", titleJa: "癒やしの哲学者", data: Buffer.from("png"), mimeType: "image/png" };
      },
    }),
  );
  assert.equal(outcome, "analyze");
  assert.equal(posts.length, MIN_ANALYZE_NOTES);
  await b.flush();
  assert.match(b.imageReplies[0]!.text, /称号は「癒やしの哲学者」/);
  assert.equal(b.imageReplies[0]!.image.alt, "やさしい人");
});

test("性格分析: 使えない称号は載せない", async () => {
  const b = base();
  await handleAnalyze(context(), analyzeDeps(b, { isTitleUsable: () => false }));
  await b.flush();
  assert.doesNotMatch(b.imageReplies[0]!.text, /称号/);
});

test("性格分析: ノートが20件に満たなければ分析せず、枠を戻して知らせる", async () => {
  const b = base();
  let analyzed = false;
  const outcome = await handleAnalyze(
    context(),
    analyzeDeps(b, {
      fetchNotes: async () => [
        ...manyNotes(MIN_ANALYZE_NOTES - 1),
        note({ id: "local", text: "ローカル限定", localOnly: true }),
      ],
      createAnalysis: async () => {
        analyzed = true;
        throw new Error("never");
      },
    }),
  );
  assert.equal(outcome, "analyze-too-few");
  assert.equal(analyzed, false);
  assert.equal(b.slots.size, 0);
  await b.flush();
  assert.match(b.textReplies[0]!, /もう少しノートが溜まってから/);
});

test("性格分析の材料はフォロワー限定・ダイレクト・ローカル限定・CW・空のノートを除く", () => {
  const texts = analyzableTexts([
    note({ id: "1", text: "公開", visibility: "public" }),
    note({ id: "2", text: "ホーム", visibility: "home" }),
    note({ id: "3", text: "フォロワー限定", visibility: "followers" }),
    note({ id: "4", text: "ダイレクト", visibility: "specified" }),
    note({ id: "5", text: "ネタバレ", cw: "注意" }),
    note({ id: "6", text: "  " }),
    note({ id: "7", text: null }),
    note({ id: "8", text: "ローカル公開", visibility: "public", localOnly: true }),
    note({ id: "9", text: "ローカルのホーム", visibility: "home", localOnly: true }),
  ]);
  assert.deepEqual(texts, ["公開", "ホーム"]);
});

test("占い: 投稿の言い方を相手のサーバのソフトに合わせる", () => {
  assert.equal(fortunePostAction({ host: null }), "Misskeyにノートする");
  assert.equal(fortunePostAction({ host: "misskey.example", instance: { softwareName: "Sharkey" } }), "Misskeyにノートする");
  assert.equal(fortunePostAction({ host: "mstdn.jp", instance: { softwareName: "mastodon" } }), "Mastodonに投稿する");
  assert.equal(fortunePostAction({ host: "gts.example", instance: { softwareName: "gotosocial" } }), "SNSに投稿する");
  assert.equal(fortunePostAction({ host: "unknown.example" }), "SNSに投稿する");
});

test("占い: 生成側へ投稿の言い方を渡す", async () => {
  const { deps } = base();
  const seen: string[] = [];
  await handleFortune(
    context({ note: note({ id: "c9", text: "占って！", user: { id: "u", username: "bob", host: "mstdn.jp", name: null, instance: { softwareName: "mastodon" } } }) }),
    {
      ...deps,
      createFortune: async (_userinfo, options) => {
        seen.push(options.postAction);
        return { text: "運勢", data: Buffer.from("png"), mimeType: "image/png" };
      },
    } satisfies FortuneDeps,
  );
  assert.deepEqual(seen, ["Mastodonに投稿する"]);
});
