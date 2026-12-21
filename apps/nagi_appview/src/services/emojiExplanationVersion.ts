import { createHash } from "node:crypto";
import type { EmojiExplanationVersions } from "@bsky-affirmative-bot/nagi-lexicon";

/** 解説の文のハッシュ。Discord の通知に載せた文と、いまの文が同じかを確かめる（emojiExplanationActions.ts）。 */
export const explanationVersion = ({ short, long }: EmojiExplanationVersions): string =>
  createHash("sha256")
    .update(JSON.stringify([short.ja, short.en, long.ja, long.en]))
    .digest("hex")
    .slice(0, 16);

/** 解説なしの通知には文が無いので、いつの失敗かで見分ける。作り直してまた失敗すれば変わる。 */
export const explanationFailureVersion = ({ cid, heldAt }: { cid: string; heldAt: string }): string =>
  createHash("sha256").update(JSON.stringify(["failed", cid, heldAt])).digest("hex").slice(0, 16);
