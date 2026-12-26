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
  /** botのノートへの返信 */
  | { kind: "reply-to-bot" }
  /** 親の投稿者が不明なので、定期ポストの ID でだけ照合する */
  | { kind: "reply-without-parent" }
  | { kind: "skip"; reason: NoteSkipReason };

export type NoteSkipReason =
  | "own-note"
  | "renote"
  | "cw"
  | "bot-author"
  | "empty"
  | "ng-word"
  | "reply-to-other"
  | "mentions-other";

/**
 * フォロワーのノートをどう扱うかを決める。フォロワーかどうかは呼び出し側で確かめる。
 *
 * - 公開範囲では除外しない。返信の公開範囲は replyVisibilityFor が決める（パブリックには広げない）。
 * - CW 付きは Bluesky のラベル付き投稿の除外に相当。
 * - 他人への返信・他人だけへのメンションには割り込まない。
 */
export function routeNote(note: MisskeyNote, botUserId: string): NoteRoute {
  if (note.userId === botUserId) return { kind: "skip", reason: "own-note" };
  if (note.renoteId && !note.text) return { kind: "skip", reason: "renote" };
  if (note.cw !== null && note.cw !== undefined) return { kind: "skip", reason: "cw" };
  if (note.user.isBot) return { kind: "skip", reason: "bot-author" };
  const text = note.text?.trim();
  if (!text) return { kind: "skip", reason: "empty" };
  if (hasNGWord(text)) return { kind: "skip", reason: "ng-word" };

  if (note.replyId) {
    if (!note.reply) return { kind: "reply-without-parent" };
    return note.reply.userId === botUserId
      ? { kind: "reply-to-bot" }
      : { kind: "skip", reason: "reply-to-other" };
  }

  const mentions = note.mentions ?? [];
  const calledBot = mentions.includes(botUserId);
  if (mentions.length > 0 && !calledBot) return { kind: "skip", reason: "mentions-other" };
  return { kind: "top-level", calledBot };
}

/** botたんに向けたノートか（メンション・botたんへの返信・ダイレクトの宛先） */
export function isAddressedToBot(
  note: Pick<MisskeyNote, "mentions" | "reply" | "visibleUserIds">,
  botUserId: string,
): boolean {
  return Boolean(
    note.mentions?.includes(botUserId) ||
      note.reply?.userId === botUserId ||
      note.visibleUserIds?.includes(botUserId),
  );
}

/**
 * 返信の公開範囲。「ダイレクトにはダイレクト、それ以外は home」（docs/fedi-bot.md）。
 *
 * - パブリック・ホーム → home。パブリックで返さないのは io の規約「連続した投稿をパブリックで行わない」のため。
 * - フォロワー限定 → home。Misskey のフォロワー限定は「知らない人に見せたくない日常」の用途が主で、
 *   ダイレクトで返すと個別に話しかけられた形になる（利用者からの要望、2026-12-14 オーナー決定）。
 *   元の投稿は返信を見た人にも見えないまま、返信だけが botたんのフォロワーのタイムラインに載る。
 * - ダイレクト → 本人だけのダイレクト。本人がダイレクトで話しかけてきたときだけ、そのまま返す。
 */
export function replyVisibilityFor(
  target: Pick<MisskeyNote, "visibility" | "userId">,
): { visibility: "home" } | { visibility: "specified"; visibleUserIds: string[] } {
  return target.visibility === "specified"
    ? { visibility: "specified", visibleUserIds: [target.userId] }
    : { visibility: "home" };
}

/** 投稿が古すぎるなら返さない（再接続で拾った分を遅れて返さない） */
export function isTooOld(note: MisskeyNote, now: Date, maxAgeMs: number): boolean {
  const created = Date.parse(note.createdAt);
  return !Number.isFinite(created) || now.getTime() - created > maxAgeMs;
}
