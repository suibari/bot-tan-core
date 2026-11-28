import { hasNGWord } from "@bsky-affirmative-bot/shared-configs";
import type { MisskeyNote, MisskeyUserDetailed } from "./misskey/types.js";

/**
 * Fediverse の慣習: プロフィールに #nobot / #nobots を書いた人には bot から絡まない。
 * フォローされても返さず、返信もしない。
 */
const NO_BOT_TAG = /(^|[^\p{L}\p{N}_])#nobots?(?![\p{L}\p{N}_])/iu;

export function hasNoBotTag(description: string | null | undefined): boolean {
  return Boolean(description && NO_BOT_TAG.test(description));
}

export type FollowBackDecision =
  | { followBack: true }
  | { followBack: false; reason: "bot" | "nobot" | "suspended" };

export function decideFollowBack(user: MisskeyUserDetailed): FollowBackDecision {
  // bot 同士で返信し合わないように（Bluesky の「handle に bot を含む人」除外の置き換え）
  if (user.isBot) return { followBack: false, reason: "bot" };
  if (user.isSuspended) return { followBack: false, reason: "suspended" };
  if (hasNoBotTag(user.description)) return { followBack: false, reason: "nobot" };
  return { followBack: true };
}

export type NoteRoute =
  /** 返信でない普通の投稿。定型文リプライの対象 */
  | { kind: "top-level"; calledBot: boolean }
  /** botのノートへの返信。段階1ではコマンドだけ受け付ける */
  | { kind: "reply-to-bot" }
  | { kind: "skip"; reason: NoteSkipReason };

export type NoteSkipReason =
  | "own-note"
  | "renote"
  | "visibility"
  | "cw"
  | "bot-author"
  | "empty"
  | "ng-word"
  | "reply-to-other"
  | "mentions-other";

/**
 * フォロワーのノートをどう扱うかを決める。フォロワーかどうかは呼び出し側で確かめる。
 *
 * - followers / specified の投稿には返さない。botたんはフォローを返すので読めてしまうが、
 *   返信やデータ利用で外へ漏らさない（docs/fedi-bot.md）。
 * - CW 付きは Bluesky のラベル付き投稿の除外に相当。
 * - 他人への返信・他人だけへのメンションには割り込まない。
 */
export function routeNote(note: MisskeyNote, botUserId: string): NoteRoute {
  if (note.userId === botUserId) return { kind: "skip", reason: "own-note" };
  if (note.renoteId && !note.text) return { kind: "skip", reason: "renote" };
  if (note.visibility !== "public" && note.visibility !== "home") {
    return { kind: "skip", reason: "visibility" };
  }
  if (note.cw !== null && note.cw !== undefined) return { kind: "skip", reason: "cw" };
  if (note.user.isBot) return { kind: "skip", reason: "bot-author" };
  const text = note.text?.trim();
  if (!text) return { kind: "skip", reason: "empty" };
  if (hasNGWord(text)) return { kind: "skip", reason: "ng-word" };

  if (note.replyId) {
    return note.reply?.userId === botUserId
      ? { kind: "reply-to-bot" }
      : { kind: "skip", reason: "reply-to-other" };
  }

  const mentions = note.mentions ?? [];
  const calledBot = mentions.includes(botUserId);
  if (mentions.length > 0 && !calledBot) return { kind: "skip", reason: "mentions-other" };
  return { kind: "top-level", calledBot };
}

/** 投稿が古すぎるなら返さない（再接続で拾った分を遅れて返さない） */
export function isTooOld(note: MisskeyNote, now: Date, maxAgeMs: number): boolean {
  const created = Date.parse(note.createdAt);
  return !Number.isFinite(created) || now.getTime() - created > maxAgeMs;
}

/**
 * Misskey のノートには言語の情報が無いので、かなと漢字の有無で決める。
 * 定型文は日本語と英語しか持たないので（他言語は翻訳になる）、この2値で足りる。
 */
export function detectLanguageName(text: string): "日本語" | "English" {
  return /[぀-ヿ㐀-鿿]/u.test(text) ? "日本語" : "English";
}
