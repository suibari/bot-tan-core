import type { FeatureIntent, FeatureIntentResult } from "@bsky-affirmative-bot/bot-brain/feature-intent";
import { acctOf, fediUserId } from "./config.js";
import { isAddressedToBot, isTooOld, routeNote } from "./filters.js";
import type { MisskeyNote } from "./misskey/types.js";
import type { ImageFeatureOutcome } from "./imageFeatures.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import { FEDI_LANGUAGE, type FediNoteContext } from "./noteContext.js";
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
    allowedIntents: readonly FeatureIntent[];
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
  /** 占い・性格分析（段階3）。未指定ならその機能は意図判定の候補にも出さない */
  handleFortune?: (context: FediNoteContext) => Promise<ImageFeatureOutcome>;
  handleAnalyze?: (context: FediNoteContext) => Promise<ImageFeatureOutcome>;
  /**
   * 絵文字リアクションを1つ付ける。未指定なら付けない。定型文リプライにあわせて付けるほか、
   * 返信確率で返信を見送った投稿にも付ける（10分間隔の枠が取れたときだけ）。
   * 失敗しても返信には影響させない。
   */
  autoReact?: (context: FediNoteContext) => Promise<unknown>;
  /** 全肯定（定型文の返信）を送り終えたら呼ぶ。ダッシュボードの回数・人数になる */
  recordAffirmation?: (userId: string) => Promise<void>;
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
  | ScheduledReplyOutcome
  | Exclude<ImageFeatureOutcome, "unavailable">;

/** 実装している機能だけを意図判定に出す（呼ばれていない投稿では LLM を呼ばない） */
function allowedIntentsOf(deps: NoteHandlerDeps): FeatureIntent[] {
  return [
    "reply_frequency",
    ...(deps.handleFortune ? (["fortune"] as const) : []),
    ...(deps.handleAnalyze ? (["analyze"] as const) : []),
  ];
}

const displayNameOf = (note: MisskeyNote) => note.user.name?.trim() || note.user.username;

export function frequencyConfirmation(displayName: string, frequency: number) {
  return `了解! ${displayName}さんへのリプライする頻度を${frequency}%にするね!`;
}

/**
 * フォロワーのノート1件を処理する。Bluesky の NormalReplyFeature / FrequencyFeature の
 * うち、定型文だけの経路を移したもの。投稿の本文は記憶にも教師データにも残さない
 * （docs/fedi-bot.md「記憶」）。
 */
export async function handleNote(note: MisskeyNote, deps: NoteHandlerDeps): Promise<NoteOutcome> {
  const route = routeNote(note, deps.botUserId);
  // botたん宛てなのに返さないときは理由を残す。ふだんのタイムラインの取捨は数が多いので書かない
  // （自分のノートは除く。定期ポストへのお返しは自分のノートへの返信なので毎回当たる）
  const addressed = note.userId !== deps.botUserId && isAddressedToBot(note, deps.botUserId);
  if (route.kind === "skip") {
    if (addressed) console.log(`[INFO][FEDI][${acctOf(note.user)}] note to bot skipped: ${route.reason} (${note.visibility})`);
    return "skipped";
  }
  if (!deps.isFollower(note.userId)) {
    if (addressed) console.log(`[INFO][FEDI][${acctOf(note.user)}] note to bot skipped: not a follower`);
    return "not-follower";
  }
  const now = (deps.now ?? (() => new Date()))();
  if (isTooOld(note, now, MAX_NOTE_AGE_MS)) return "too-old";

  const userId = fediUserId(deps.host, note.userId);
  const text = note.text!.trim();
  const displayName = displayNameOf(note);
  const context: FediNoteContext = {
    note,
    userId,
    acct: acctOf(note.user),
    text,
    displayName,
  };

  if (route.kind === "reply-without-parent") {
    const outcome = await deps.handleScheduledReply?.(context);
    return !outcome || outcome === "not-scheduled" ? "skipped" : outcome;
  }

  const intents = await deps.resolveIntents({
    text,
    isReplyOrMentionToMe: route.kind === "reply-to-bot" || route.calledBot,
    isCommunityMember: false,
    allowedIntents: allowedIntentsOf(deps),
  });
  if (intents.intents.has("reply_frequency") && intents.replyFrequency !== undefined) {
    const frequency = intents.replyFrequency;
    await deps.setReplyFrequency(userId, frequency);
    const reply = sanitizeMisskeyText(frequencyConfirmation(displayName, frequency));
    deps.enqueue({
      label: `frequency ${note.id}`,
      droppable: false,
      run: () => deps.createReply(note, reply),
    });
    console.log(`[INFO][FEDI][${userId}] reply frequency set to ${frequency}`);
    return "frequency-set";
  }

  // 占い・性格分析。間隔が空いていなければ（unavailable）次の処理へ流す（Bluesky と同じ）
  for (const [intent, handler] of [
    ["fortune", deps.handleFortune],
    ["analyze", deps.handleAnalyze],
  ] as const) {
    if (!handler || !intents.intents.has(intent)) continue;
    const outcome = await handler(context);
    if (outcome !== "unavailable") return outcome;
  }

  // botへの返信は定期ポストへの返答だけ扱う（会話機能は無い）
  if (route.kind === "reply-to-bot") {
    if (!deps.handleScheduledReply) return "ignored-reply";
    const outcome = await deps.handleScheduledReply(context);
    return outcome === "not-scheduled" ? "ignored-reply" : outcome;
  }

  // 10分間隔の枠は「1人10分に1回反応する」枠として、返信確率より先に取る。
  // 枠に当たっていたら、返信も絵文字も付けない（#293 オーナー決定）。確率で返信を見送る
  // 投稿も絵文字を付けるので枠を使う（絵文字選びは Ollama を1回使うので、枠で量を抑える）。
  if (!(await deps.claimReplySlot(userId, now))) return "interval";

  // 返信確率が制御するのは文章の返信だけ。外れても絵文字リアクションは付ける
  // （Bluesky / Nagi と同じ扱い。#293）。
  const frequency = (await deps.getReplyFrequency(userId)) ?? 100;
  if ((deps.random ?? Math.random)() * 100 >= frequency) {
    console.log(`[INFO][FEDI][${userId}] reply dropped by frequency (${frequency}%), reacting only`);
    await autoReact(deps, context);
    return "frequency-dropped";
  }

  const reply = sanitizeMisskeyText(
    await deps.createPredefinedReply({ text, languageName: FEDI_LANGUAGE, displayName }),
  );
  deps.enqueue({
    label: `reply ${note.id}`,
    droppable: true,
    run: async () => {
      await deps.createReply(note, reply);
      await deps.recordAffirmation?.(userId).catch((error) =>
        console.error(`[ERROR][FEDI][STATS] affirmation count failed:`, error),
      );
    },
  });
  console.log(`[INFO][FEDI][${userId}] predefined reply queued`);
  // 返信を先に並べてから選ぶ（選ぶのに Ollama を1回使うので、返信を待たせない）
  await autoReact(deps, context);
  return "replied";
}

/** 絵文字リアクションを1つ付ける。失敗しても返信には影響させない。 */
async function autoReact(deps: NoteHandlerDeps, context: FediNoteContext) {
  await deps.autoReact?.(context).catch((error) =>
    console.error(`[ERROR][FEDI][${context.userId}] auto reaction failed:`, error),
  );
}
