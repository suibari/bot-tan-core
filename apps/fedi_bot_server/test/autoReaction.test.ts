import assert from "node:assert/strict";
import test from "node:test";
import {
  autoReactionSubject,
  emojiPoolDescription,
  FediAutoReaction,
  FediEmojiPool,
  isUsableEmoji,
  tallyLocalEmojis,
  type AutoReactionDeps,
  type EmojiPoolDeps,
} from "../src/autoReaction.js";
import type { MisskeyEmojiDetailed } from "../src/misskey/types.js";
import type { FediNoteContext } from "../src/noteContext.js";
import type { SendJob } from "../src/sendQueue.js";
import { note } from "./helpers.js";

test("ローカルのカスタム絵文字だけを件数の多い順に数える", () => {
  assert.deepEqual(
    tallyLocalEmojis([
      { reactions: { ":igyo@.:": 5, "👍": 50, ":cat@other.example:": 30 } },
      { reactions: { ":otsu@.:": 4, ":igyo@.:": 1 } },
      { reactions: { ":otsu@.:": 2 } },
      {},
    ]),
    ["igyo", "otsu"],
  );
});

test("センシティブ・ロール限定の絵文字は使わない", () => {
  const base = { name: "a", aliases: [], url: "u" };
  assert.equal(isUsableEmoji(base), true);
  assert.equal(isUsableEmoji({ ...base, isSensitive: true }), false);
  assert.equal(isUsableEmoji({ ...base, roleIdsThatCanBeUsedThisEmojiAsReaction: ["r"] }), false);
  assert.equal(isUsableEmoji({ ...base, roleIdsThatCanBeUsedThisEmojiAsReaction: [] }), true);
});

test("説明はタグ・描かれた文字・絵柄・連想語を並べ、何も無ければ作らない", () => {
  assert.equal(
    emojiPoolDescription({
      customEmoji: { name: "igyo", aliases: ["偉業"], imageText: "偉業", picture: "光る文字", keywords: ["すごい", "達成"] },
    }),
    "偉業 / 「偉業」 / 光る文字 / すごい、達成",
  );
  assert.equal(emojiPoolDescription({ customEmoji: { name: "x" } }), undefined);
  assert.equal(emojiPoolDescription({ emoji: "👍" }), undefined);
});

function poolDeps(emojis: Record<string, Partial<MisskeyEmojiDetailed>>, overrides: Partial<EmojiPoolDeps> = {}) {
  const serialized: string[] = [];
  const deps: EmojiPoolDeps = {
    fetchNotes: async () => [
      note({ reactions: Object.fromEntries(Object.keys(emojis).map((name, i) => [`:${name}@.:`, 100 - i])) }),
    ],
    lookupLocalEmoji: async (name) =>
      emojis[name] ? { name, aliases: [`${name}のタグ`], url: `https://io.example/${name}.png`, ...emojis[name] } : undefined,
    describe: async (emoji) => ({ customEmoji: { name: emoji.name, aliases: emoji.aliases } }),
    serialize: (task) => {
      serialized.push("task");
      return task();
    },
    ...overrides,
  };
  return { deps, serialized };
}

test("候補は使える絵文字だけ、上限まで。読み取りは直列の列へ並べる", async () => {
  const { deps, serialized } = poolDeps({ a: {}, bad: { isSensitive: true }, b: { localOnly: true }, c: {} }, { size: 2 });
  const pool = new FediEmojiPool(deps);
  await pool.refresh();
  assert.equal(pool.size, 2);
  assert.equal(serialized.length, 2);
  assert.deepEqual(pool.candidatesFor(note()), [
    { key: ":a:", description: "aのタグ" },
    { key: ":b:", description: "bのタグ" },
  ]);
  // リモートのノートには連合しない絵文字を出さない。直近に付けた絵文字も外す
  assert.deepEqual(
    pool.candidatesFor(note({ user: { id: "x", username: "x", host: "mstdn.jp", name: null } }), ["a"]),
    [],
  );
});

test("作り直しで何も取れなければ前の候補を使い続ける", async () => {
  const first = poolDeps({ a: {} });
  const pool = new FediEmojiPool({ ...first.deps, fetchNotes: first.deps.fetchNotes });
  await pool.refresh();
  assert.equal(pool.size, 1);
  (pool as any).deps = { ...first.deps, fetchNotes: async () => [] };
  await pool.refresh();
  assert.equal(pool.size, 1);
});

test("ノートの要約は本文と、画像・動画の有無", () => {
  assert.equal(
    autoReactionSubject({
      text: " ケーキ焼いた ",
      files: [
        { url: "u", type: "image/png", isSensitive: false },
        { url: "u", type: "video/mp4", isSensitive: false },
      ],
    }),
    "ケーキ焼いた\n（画像1枚付き。画像の中身は見えない）\n（動画付き。動画の中身は見えない）",
  );
});

function reactionSetup(overrides: Partial<AutoReactionDeps> = {}) {
  const jobs: SendJob[] = [];
  const reactions: [string, string][] = [];
  const seenRecent: string[][] = [];
  const deps: AutoReactionDeps = {
    candidatesFor: (_note, recent) => {
      seenRecent.push([...recent]);
      return [{ key: ":igyo:", description: "偉業" }, { key: ":otsu:", description: "おつかれ" }];
    },
    choose: async () => ({ key: ":igyo:", sensitive: false }),
    enqueue: (job) => jobs.push(job),
    createReaction: async (noteId, reaction) => {
      reactions.push([noteId, reaction]);
    },
    ...overrides,
  };
  const context: FediNoteContext = {
    note: note({ id: "n9", text: "資格に受かった！" }),
    userId: "misskey.io:alice",
    acct: "alice",
    text: "資格に受かった！",
    displayName: "アリス",
  };
  return { deps, jobs, reactions, seenRecent, context };
}

test("選んだ絵文字を、捨ててよいジョブとして付ける。同じ人へ続けて同じ絵文字を出さない", async () => {
  const { deps, jobs, reactions, seenRecent, context } = reactionSetup();
  const reaction = new FediAutoReaction(deps);
  assert.equal(await reaction.react(context), "reacted");
  assert.equal(jobs[0]?.droppable, true);
  await jobs[0]!.run();
  assert.deepEqual(reactions, [["n9", ":igyo:"]]);
  await reaction.react(context);
  assert.deepEqual(seenRecent, [[], ["igyo"]]);
});

test("候補が無い・選べないときは付けない", async () => {
  const empty = reactionSetup({ candidatesFor: () => [] });
  assert.equal(await new FediAutoReaction(empty.deps).react(empty.context), "no-candidates");
  const none = reactionSetup({ choose: async () => null });
  assert.equal(await new FediAutoReaction(none.deps).react(none.context), "no-choice");
  assert.equal(empty.jobs.length + none.jobs.length, 0);
});
