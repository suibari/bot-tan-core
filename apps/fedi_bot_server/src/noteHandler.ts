import type { FeatureIntentResult } from "@bsky-affirmative-bot/bot-brain/feature-intent";
import { acctOf, fediUserId } from "./config.js";
import { detectLanguageName, isTooOld, routeNote } from "./filters.js";
import type { MisskeyNote } from "./misskey/types.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import type { ScheduledReplyInput, ScheduledReplyOutcome } from "./scheduledReply.js";
import type { SendJob } from "./sendQueue.js";

/** Bluesky の非サブスクと同じ（NormalReplyFeature の MINUTES_THRD_RESPONSE） */
export const REPLY_INTERVAL_MS = 10 * 60 * 1000;
/** これより古いノートには返さない（再接続で拾った分を遅れて返さない） */
export const MAX_NOTE_AGE_MS = 10 * 60 * 1000;

export interface NoteHandlerDeps {
  host: string;
  botUserId: string;
  isFollower: (misskeyUserId: string) => boolean;
  getReplyFrequency: (userId: string) => Promise<number | undefined>;
  setReplyFrequency: (userId: string, frequency: number) => Promise<void>;
  claimReplySlot: (userId: string, now: Date) => Promise<boolean>;
  resolveIntents: (input: {
    text: string;
    isReplyOrMentionToMe: boolean;
    isCommunityMember: boolean;
    allowedIntents: readonly ["reply_frequency"];
  }) => Promise<FeatureIntentResult>;
  createPredefinedReply: (input: {
    text: string;
    languageName: string;
    displayName: string;
  }) => Promise<string>;
  enqueue: (job: SendJob) => void;
  createReply: (note: MisskeyNote, text: string) => Promise<unknown>;
  /** botの定期ポストへの返信に答える（段階2）。未指定なら botへの返信は扱わない */
  handleScheduledReply?: (input: ScheduledReplyInput) => Promise<ScheduledReplyOutcome>;
  now?: () => Date;
  random?: () => number;
}

export type NoteOutcome =
  | "skipped"
  | "not-follower"
  | "too-old"
  | "frequency-set"
  | "frequency-dropped"
  | "interval"
  | "replied"
  | "ignored-reply"
  | ScheduledReplyOutcome;

const ALLOWED_INTENTS = ["reply_frequency"] as const;

const displayNameOf = (note: MisskeyNote) => note.user.name?.trim() || note.user.username;

export function frequencyConfirmation(displayName: string, frequency: number, languageName: string) {
  return languageName === "日本語"
    ? `了解! ${displayName}さんへのリプライする頻度を${frequency}%にするね!`
    : `Got it! I'll reply to ${displayName} ${frequency}% of the time!`;
}

/**
 * フォロワーのノート1件を処理する。Bluesky の NormalReplyFeature / FrequencyFeature の
 * うち、定型文だけの経路を移したもの。投稿の本文は記憶にも教師データにも残さない
 * （docs/fedi-bot.md「記憶」）。
 */
export async function handleNote(note: MisskeyNote, deps: NoteHandlerDeps): Promise<NoteOutcome> {
  const route = routeNote(note, deps.botUserId);
  if (route.kind === "skip") return "skipped";
  if (!deps.isFollower(note.userId)) return "not-follower";
  const now = (deps.now ?? (() => new Date()))();
  if (isTooOld(note, now, MAX_NOTE_AGE_MS)) return "too-old";

  const userId = fediUserId(deps.host, note.userId);
  const text = note.text!.trim();
  const languageName = detectLanguageName(text);
  const displayName = displayNameOf(note);
  const called = route.kind === "reply-to-bot" || route.calledBot;

  const intents = await deps.resolveIntents({
    text,
    isReplyOrMentionToMe: called,
    isCommunityMember: false,
    allowedIntents: ALLOWED_INTENTS,
  });
  if (intents.intents.has("reply_frequency") && intents.replyFrequency !== undefined) {
    const frequency = intents.replyFrequency;
    await deps.setReplyFrequency(userId, frequency);
    const reply = sanitizeMisskeyText(frequencyConfirmation(displayName, frequency, languageName));
    deps.enqueue({
      label: `frequency ${note.id}`,
      droppable: false,
      run: () => deps.createReply(note, reply),
    });
    console.log(`[INFO][FEDI][${userId}] reply frequency set to ${frequency}`);
    return "frequency-set";
  }

  // botへの返信は定期ポストへの返答だけ扱う（会話機能は無い）
  if (route.kind === "reply-to-bot") {
    if (!deps.handleScheduledReply) return "ignored-reply";
    const outcome = await deps.handleScheduledReply({
      note,
      userId,
      acct: acctOf(note.user),
      text,
      languageName,
      displayName,
    });
    return outcome === "not-scheduled" ? "ignored-reply" : outcome;
  }

  const frequency = (await deps.getReplyFrequency(userId)) ?? 100;
  if ((deps.random ?? Math.random)() * 100 >= frequency) return "frequency-dropped";

  if (!(await deps.claimReplySlot(userId, now))) return "interval";

  const reply = sanitizeMisskeyText(
    await deps.createPredefinedReply({ text, languageName, displayName }),
  );
  deps.enqueue({
    label: `reply ${note.id}`,
    droppable: true,
    run: () => deps.createReply(note, reply),
  });
  console.log(`[INFO][FEDI][${userId}] predefined reply queued`);
  return "replied";
}
