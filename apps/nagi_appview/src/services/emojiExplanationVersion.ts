import { createHash } from "node:crypto";
import type { EmojiExplanationVersions } from "@bsky-affirmative-bot/nagi-lexicon";

/** 解説の文のハッシュ。Discord の通知に載せた文と、いまの文が同じかを確かめる（emojiExplanationActions.ts）。 */
export const explanationVersion = ({ short, long }: EmojiExplanationVersions): string =>
  createHash("sha256")
    .update(JSON.stringify([short.ja, short.en, long.ja, long.en]))
    .digest("hex")
    .slice(0, 16);
