import { createHash } from "node:crypto";

/**
 * 返信確率（followers.reply_freq）を 0〜100 の数に直す。
 * 未設定（行なし・null）や数でない値は従来どおり 100%（常に返す）として扱う。
 */
export function normalizeReplyFreq(value: unknown): number {
  if (value === null || value === undefined || value === "") return 100;
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  return Math.min(100, Math.max(0, n));
}

/**
 * 確率判定。Bluesky の NormalReplyFeature と同じ `roll * 100 < probability`。
 * 0 なら常に見送り、100 なら常に返す。roll は [0, 1) の一様乱数。
 */
export function isJudgeByFreq(probability: number, roll: number = Math.random()): boolean {
  if (probability < 0 || probability > 100) {
    throw new Error("Probability must be between 0 and 100.");
  }
  return roll * 100 < probability;
}

/**
 * 投稿 URI から決まる [0, 1) の疑似乱数。
 *
 * Nagi の返信ジョブは nagi_bot_server と AppView の2か所が積む。Math.random() で
 * 別々に振ると「片方が外れても、もう片方が当たれば積まれる」ので、50% の設定でも
 * 約75% に返信してしまう。同じ投稿なら同じ値になるよう URI から作る。
 */
export function replyFreqRoll(sourceUri: string): number {
  const digest = createHash("sha256").update(sourceUri).digest();
  return digest.readUInt32BE(0) / 2 ** 32;
}
