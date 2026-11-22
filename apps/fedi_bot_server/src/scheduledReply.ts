import type { ImageRef, LanguageName, UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { MisskeyRateLimitError } from "./misskey/api.js";
import type { MisskeyNote } from "./misskey/types.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import type { SendJob } from "./sendQueue.js";

export type ScheduledReplyKind = "question" | "whimsical";
export type ScheduledReplyColumn = "question_note_id" | "last_whimsical_note_id";

const COLUMN_BY_KIND: Record<ScheduledReplyKind, ScheduledReplyColumn> = {
  question: "question_note_id",
  whimsical: "last_whimsical_note_id",
};

export interface ScheduledReplyDeps {
  getQuestionState: () => Promise<{ noteId: string; theme: string } | undefined>;
  getScheduledPostContext: () => Promise<{ noteId: string; text: string; linkTitle?: string } | undefined>;
  claim: (userId: string, column: ScheduledReplyColumn, noteId: string) => Promise<boolean>;
  release: (userId: string, column: ScheduledReplyColumn, noteId: string) => Promise<void>;
  /** Gemini の日次上限。Bluesky と共有する */
  checkRPD: () => Promise<boolean>;
  /** 朝の質問への返答。使える本文が作れなければ undefined */
  answerQuestion: (userinfo: UserInfoGemini, theme: string) => Promise<string | undefined>;
  /** 気まぐれ・おやすみへの返答。使える本文が作れなければ undefined */
  replyToScheduledPost: (
    userinfo: UserInfoGemini,
    botPost: { text: string; linkTitle?: string },
  ) => Promise<string | undefined>;
  enqueue: (job: SendJob) => void;
  createReply: (note: MisskeyNote, text: string) => Promise<unknown>;
}

export interface ScheduledReplyInput {
  note: MisskeyNote;
  userId: string;
  acct: string;
  text: string;
  languageName: LanguageName;
  displayName: string;
}

export type ScheduledReplyOutcome =
  | "answered-question"
  | "answered-whimsical"
  | "not-scheduled"
  | "already-answered"
  | "rpd"
  | "unusable";

/** 返答の材料に渡す画像。CW 相当の isSensitive は渡さない */
export function noteImages(note: MisskeyNote): ImageRef[] {
  return (note.files ?? [])
    .filter((file) => file.type.startsWith("image/") && !file.isSensitive)
    .slice(0, 4)
    .map((file) => ({ image_url: file.url, mimeType: file.type, origin: "direct" as const }));
}

/**
 * botたんの定期ポストへの直接の返信に答える（Bluesky の ConversationFeature の
 * postReplyOfAnswer / doWhimsicalPostReply に相当）。
 *
 * - 照合はノートへの**直接の返信**だけ。Misskey のノートにはスレッドの根が載らないので、
 *   Bluesky のように孫返信までは追わない。
 * - 1人1回。枠を先に取り、生成や投稿に失敗したら戻す（同じ返信が続けて届いても1回）。
 * - 返答は記憶にも会話履歴にも残さず、朝の質問の答えの要約（おやすみポストで Bluesky に
 *   出る）にも入れない（docs/fedi-bot.md「記憶」）。
 */
export async function handleScheduledReply(
  input: ScheduledReplyInput,
  deps: ScheduledReplyDeps,
): Promise<ScheduledReplyOutcome> {
  const replyId = input.note.replyId;
  if (!replyId) return "not-scheduled";

  const question = await deps.getQuestionState();
  const scheduled = question?.noteId === replyId ? undefined : await deps.getScheduledPostContext();
  const kind: ScheduledReplyKind | undefined =
    question?.noteId === replyId ? "question" : scheduled?.noteId === replyId ? "whimsical" : undefined;
  if (!kind) return "not-scheduled";

  const column = COLUMN_BY_KIND[kind];
  if (!(await deps.claim(input.userId, column, replyId))) return "already-answered";

  let queued = false;
  try {
    if (!(await deps.checkRPD())) return "rpd";

    const userinfo: UserInfoGemini = {
      // Bluesky の ProfileView 互換。生成側が読むのは表示名とハンドルだけ
      follower: {
        did: input.userId,
        handle: input.acct,
        displayName: input.displayName,
      } as UserInfoGemini["follower"],
      langStr: input.languageName,
      posts: [input.text],
      image: noteImages(input.note),
    };
    const reply =
      kind === "question"
        ? await deps.answerQuestion(userinfo, question!.theme)
        : await deps.replyToScheduledPost(userinfo, {
            text: scheduled!.text,
            ...(scheduled!.linkTitle ? { linkTitle: scheduled!.linkTitle } : {}),
          });
    if (!reply?.trim()) return "unusable";

    const text = sanitizeMisskeyText(reply);
    deps.enqueue({
      label: `${kind} answer ${input.note.id}`,
      droppable: false,
      run: async () => {
        try {
          await deps.createReply(input.note, text);
        } catch (error) {
          // 送れなかったら、次の返信で答え直せるように枠を戻す。
          // 429 はキューが後で送り直すので戻さない（戻すと二重に答えうる）
          if (!(error instanceof MisskeyRateLimitError)) {
            await deps.release(input.userId, column, replyId).catch(() => undefined);
          }
          throw error;
        }
      },
    });
    queued = true;
    console.log(`[INFO][FEDI][${input.userId}] ${kind} answer queued`);
    return kind === "question" ? "answered-question" : "answered-whimsical";
  } finally {
    if (!queued) await deps.release(input.userId, column, replyId).catch(() => undefined);
  }
}
