import assert from "node:assert/strict";
import test from "node:test";
import { parseReaction, ReactionEmojiDescriber, type ReactionEmojiDeps } from "../src/reactionEmoji.js";

test("リアクション文字列を Unicode・ローカル・他サーバに分ける", () => {
  assert.deepEqual(parseReaction("👍"), { kind: "unicode", emoji: "👍" });
  assert.deepEqual(parseReaction(":igyo@.:"), { kind: "custom", name: "igyo", host: null });
  assert.deepEqual(parseReaction(":igyo:"), { kind: "custom", name: "igyo", host: null });
  assert.deepEqual(parseReaction(":blob_cat@mstdn.example:"), { kind: "custom", name: "blob_cat", host: "mstdn.example" });
});

function deps(overrides: Partial<ReactionEmojiDeps> = {}) {
  const calls = { lookup: [] as string[], fetch: [] as string[], caption: 0 };
  const value: ReactionEmojiDeps = {
    lookupLocalEmoji: async (name) => {
      calls.lookup.push(name);
      return { name, aliases: ["いぎょう", " 偉業 ", ""], url: `https://io.example/${name}.png` };
    },
    fetchImage: async (url) => {
      calls.fetch.push(url);
      return { buffer: Buffer.from("png"), mimeType: "image/png" };
    },
    caption: async () => {
      calls.caption += 1;
      return { text: "偉業", description: "光る文字", keywords: ["すごい", "達成"] };
    },
    ...overrides,
  };
  return { value, calls };
}

test("Unicode の絵文字はそのまま渡す", async () => {
  const { value, calls } = deps();
  assert.deepEqual(await new ReactionEmojiDescriber(value).describe("🎉", {}), { emoji: "🎉" });
  assert.equal(calls.caption, 0);
});

test("ローカルのカスタム絵文字はタグと画像の読み取りを添え、同じ絵文字は読み直さない", async () => {
  const { value, calls } = deps();
  const describer = new ReactionEmojiDescriber(value);
  const expected = {
    customEmoji: {
      name: "igyo",
      aliases: ["いぎょう", "偉業"],
      imageText: "偉業",
      picture: "光る文字",
      keywords: ["すごい", "達成"],
    },
  };
  assert.deepEqual(await describer.describe(":igyo@.:", {}), expected);
  assert.deepEqual(await describer.describe(":igyo@.:", {}), expected);
  assert.deepEqual(calls.lookup, ["igyo"]);
  assert.equal(calls.caption, 1);
});

test("他サーバの絵文字はノートの reactionEmojis から画像を引く", async () => {
  const { value, calls } = deps();
  await new ReactionEmojiDescriber(value).describe(":cat@mstdn.example:", {
    reactionEmojis: { "cat@mstdn.example": "https://proxy.example/cat.webp" },
  });
  assert.deepEqual(calls.lookup, []);
  assert.deepEqual(calls.fetch, ["https://proxy.example/cat.webp"]);
});

test("センシティブな絵文字の画像は読まず、読み取りに失敗しても名前で返す", async () => {
  const { value, calls } = deps({
    lookupLocalEmoji: async (name) => ({ name, aliases: [], url: "https://io.example/x.png", isSensitive: true }),
    caption: async () => {
      throw new Error("ollama down");
    },
  });
  const describer = new ReactionEmojiDescriber(value);
  assert.deepEqual(await describer.describe(":x:", {}), { customEmoji: { name: "x" } });
  assert.deepEqual(calls.fetch, []);
});

test("自動リアクションの候補づくりから、引いた絵文字をそのまま説明にできる", async () => {
  const { value, calls } = deps();
  const describer = new ReactionEmojiDescriber(value);
  const described = await describer.describeLocal({ name: "otsu", aliases: ["おつかれ"], url: "https://io.example/otsu.png" });
  assert.equal(described.customEmoji?.name, "otsu");
  assert.deepEqual(described.customEmoji?.aliases, ["おつかれ"]);
  assert.deepEqual(calls.lookup, []);
  // 同じ絵文字のリアクションが来ても読み直さない
  await describer.describe(":otsu@.:", {});
  assert.equal(calls.caption, 1);
});
