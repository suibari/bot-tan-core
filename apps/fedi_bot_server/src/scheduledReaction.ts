import type { ScheduledPostReaction, WhimsicalReplyBotPost } from "@bsky-affirmative-bot/bot-brain";
import type { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { acctOf, fediUserId } from "./config.js";
import { MisskeyRateLimitError } from "./misskey/api.js";
import type { MisskeyNote, MisskeyReactionNotification } from "./misskey/types.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import { FEDI_LANGUAGE } from "./noteContext.js";
import { COLUMN_BY_KIND, type ScheduledReplyDeps, type ScheduledReplyKind } from "./scheduledReply.js";
import type { SendJob } from "./sendQueue.js";

export interface ScheduledReactionDeps
  extends Pick<ScheduledReplyDeps, "getQuestionState" | "getScheduledPostContext" | "claim" | "release" | "checkRPD"> {
  host: string;
  botUserId: string;
  isFollower: (misskeyUserId: string) => boolean;
  describeReaction: (reaction: string, note: MisskeyNote) => Promise<ScheduledPostReaction>;
  /** 使える本文が作れなければ undefined */
  generate: (
    userinfo: UserInfoGemini,
    options: { botPost: WhimsicalReplyBotPost; reaction: ScheduledPostReaction },
  ) => Promise<string | undefined>;
  enqueue: (job: SendJob) => void;
  /** botたんの定期ポストへの返信として出す */
  createReply: (note: MisskeyNote, text: string) => Promise<unknown>;
}

export type ScheduledReactionOutcome =
  | "answered-question"
  | "answered-whimsical"
  | "not-scheduled"
  | "own"
  | "bot-author"
  | "not-follower"
  | "already-answered"
  | "rpd"
  | "unusable";

/**
 * botたんの定期ポストに付いたリアクションへ、本人宛てのリプライで返す。
 *
 * - 対象は今の朝の質問・気まぐれ（おやすみ含む）だけ。返信と同じく古い定期ポストは見ない。
 * - 1人1回。返信と同じ枠（COLUMN_BY_KIND）を使うので、返信とリアクションの早いほうにだけ返す。
 * - リアクションは本文を持たないので、返信は定期ポストへぶら下げ、本文の頭のメンションで
 *   本人に届ける。生成文の中のメンションは sanitizeMisskeyText で無効にする。
 * - 返答は記憶にも会話履歴にも残さない（docs/fedi-bot.md「記憶」）。
 */
export async function handleScheduledReaction(
  notification: MisskeyReactionNotification,
  deps: ScheduledReactionDeps,
): Promise<ScheduledReactionOutcome> {
  const { user, note } = notification;
  if (!user || !note) return "not-scheduled";
  if (user.id === deps.botUserId) return "own";
  if (user.isBot) return "bot-author";

  const question = await deps.getQuestionState();
  const scheduled = question?.noteId === note.id ? undefined : await deps.getScheduledPostContext();
  const kind: ScheduledReplyKind | undefined =
    question?.noteId === note.id ? "question" : scheduled?.noteId === note.id ? "whimsical" : undefined;
  if (!kind) return "not-scheduled";
  if (!deps.isFollower(user.id)) return "not-follower";

  const userId = fediUserId(deps.host, user.id);
  const column = COLUMN_BY_KIND[kind];
  if (!(await deps.claim(userId, column, note.id))) return "already-answered";

  let queued = false;
  try {
    if (!(await deps.checkRPD())) return "rpd";

    const acct = acctOf(user);
    const userinfo: UserInfoGemini = {
      follower: {
        did: userId,
        handle: acct,
        displayName: user.name?.trim() || user.username,
      } as UserInfoGemini["follower"],
      langStr: FEDI_LANGUAGE,
    };
    const botPost: WhimsicalReplyBotPost =
      kind === "question"
        ? { text: `今日の質問: ${question!.theme}` }
        : { text: scheduled!.text, ...(scheduled!.linkTitle ? { linkTitle: scheduled!.linkTitle } : {}) };
    const reaction = await deps.describeReaction(notification.reaction, note);
    const reply = await deps.generate(userinfo, { botPost, reaction });
    if (!reply?.trim()) return "unusable";

    const text = `@${acct} ${sanitizeMisskeyText(reply.trim())}`;
    deps.enqueue({
      label: `${kind} reaction ${notification.id}`,
      droppable: false,
      run: async () => {
        try {
          await deps.createReply(note, text);
        } catch (error) {
          // 送れなかったら、返信やリアクションで答え直せるように枠を戻す。429 はキューが送り直すので戻さない
          if (!(error instanceof MisskeyRateLimitError)) {
            await deps.release(userId, column, note.id).catch(() => undefined);
          }
          throw error;
        }
      },
    });
    queued = true;
    console.log(`[INFO][FEDI][${userId}] ${kind} reaction reply queued`);
    return kind === "question" ? "answered-question" : "answered-whimsical";
  } finally {
    if (!queued) await deps.release(userId, column, note.id).catch(() => undefined);
  }
}
