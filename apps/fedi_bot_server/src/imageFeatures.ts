import type { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { MisskeyRateLimitError } from "./misskey/api.js";
import type { MisskeyNote } from "./misskey/types.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import { toUserInfo, type FediNoteContext } from "./noteContext.js";
import type { SendJob } from "./sendQueue.js";

/** Bluesky と同じ間隔（FortuneFeature / AnalyzeFeature） */
export const FORTUNE_INTERVAL_MS = 8 * 60 * 60 * 1000;
export const ANALYZE_INTERVAL_MS = 6 * 24 * 60 * 60 * 1000;
/** 性格分析に要るノートの最低数（docs/fedi-bot.md「ノートが少ないときの扱い」） */
export const MIN_ANALYZE_NOTES = 20;

export type TimedColumn = "last_fortune_at" | "last_analyze_at";

export interface ImageReply {
  text: string;
  image: { data: Buffer; mimeType: string; name: string; alt: string };
}

export interface ImageFeatureDeps {
  claim: (userId: string, column: TimedColumn, now: Date) => Promise<boolean>;
  release: (userId: string, column: TimedColumn, claimedAt: Date) => Promise<void>;
  checkRPD: () => Promise<boolean>;
  enqueue: (job: SendJob) => void;
  /** 画像を上げて、それを付けた返信を出す。ドライランならどちらも送らない */
  replyWithImage: (note: MisskeyNote, reply: ImageReply) => Promise<unknown>;
  replyText: (note: MisskeyNote, text: string) => Promise<unknown>;
  now?: () => Date;
}

export interface FortuneDeps extends ImageFeatureDeps {
  /** 占い結果を作って画像にする（bot-brain の generateFortuneResult + composeFortuneImage） */
  createFortune: (userinfo: UserInfoGemini) => Promise<{ text: string; data: Buffer; mimeType: string }>;
}

export interface AnalyzeDeps extends ImageFeatureDeps {
  /** 本人のノート。botたんから見えるものだけ */
  fetchNotes: (misskeyUserId: string) => Promise<MisskeyNote[]>;
  /** 分析して画像にする（bot-brain の generateAnalyzeResult + textToImageBufferWithBackground） */
  createAnalysis: (
    userinfo: UserInfoGemini,
  ) => Promise<{ analysis: string; titleJa: string; titleEn: string; data: Buffer; mimeType: string }>;
  /** 称号を本文に載せてよいか（材料に無い URL などを弾く） */
  isTitleUsable: (title: string, userinfo: UserInfoGemini) => boolean;
}

/**
 * - `unavailable`: 間隔が空いていない。呼び出し側は次の処理（定型文など）へ流す（Bluesky と同じ）
 * - `rpd`: 日次上限。返信しない
 */
export type ImageFeatureOutcome = "fortune" | "analyze" | "analyze-too-few" | "unavailable" | "rpd";

const isJapanese = (context: FediNoteContext) => context.languageName === "日本語";

export function fortuneIntro(context: FediNoteContext) {
  return isJapanese(context)
    ? `${context.displayName}さんを占ったよ！ 画像を貼るので見てみてね。占いは1日に1回までしかできないので、明日またやってみてね！`
    : `${context.displayName}, I did a fortune reading for you! Check the image. You can only do fortune reading once a day, so try again tomorrow!`;
}

export function analyzeIntro(context: FediNoteContext, title: string | undefined) {
  const intro = isJapanese(context)
    ? `${context.displayName}さんのノートから、あなたの性格を分析したよ！ 画像を貼るので見てみてね。性格分析は1週間に1回までしかできないので、時間がたったらまたやってみてね！`
    : `${context.displayName}, I analyzed your personality from your notes! Check the image. You can only do personality analysis once a week, so try again after some time!`;
  if (!title) return intro;
  // Bluesky はラベラーの称号バッジを付けるが、Fediverse には無いので本文で伝える
  return isJapanese(context)
    ? `${intro}\n\n🎉 あなたの称号は「${title}」だよ！`
    : `${intro}\n\n🎉 Your title is "${title}"!`;
}

export function tooFewNotesMessage(context: FediNoteContext) {
  return isJapanese(context)
    ? `${context.displayName}さんのノートがまだ少ないみたい。もう少しノートが溜まってからまた呼んでね！`
    : `${context.displayName}, I don't have enough of your notes yet. Please call me again after you've posted a bit more!`;
}

/**
 * 性格分析の材料にするノート。公開範囲が public / home で、CW が無く連合できるものだけ。
 * 分析結果を載せる返信の連合可否は、分析を依頼したノートに従う。
 */
export function analyzableTexts(notes: MisskeyNote[]): string[] {
  return notes
    .filter((note) => note.visibility === "public" || note.visibility === "home")
    .filter((note) => note.localOnly === false)
    .filter((note) => note.cw === null || note.cw === undefined)
    .map((note) => note.text?.trim() ?? "")
    .filter((text) => text.length > 0);
}

/**
 * 枠を取って処理を回し、返信を並べるところまでで失敗したら枠を戻す。送信で失敗したときも
 * 戻す（429 はキューが送り直すので戻さない）。
 */
async function withTimedSlot<T extends ImageFeatureOutcome>(
  context: FediNoteContext,
  column: TimedColumn,
  deps: ImageFeatureDeps,
  body: (keep: () => void, release: () => Promise<void>) => Promise<T>,
): Promise<T | "unavailable" | "rpd"> {
  const claimedAt = (deps.now ?? (() => new Date()))();
  if (!(await deps.claim(context.userId, column, claimedAt))) return "unavailable";
  let kept = false;
  const release = () => deps.release(context.userId, column, claimedAt).catch(() => undefined);
  try {
    if (!(await deps.checkRPD())) return "rpd";
    return await body(() => {
      kept = true;
    }, release);
  } finally {
    if (!kept) await release();
  }
}

function enqueueReleasingOnFailure(
  deps: ImageFeatureDeps,
  label: string,
  run: () => Promise<unknown>,
  release: () => Promise<void>,
) {
  deps.enqueue({
    label,
    droppable: false,
    run: async () => {
      try {
        await run();
      } catch (error) {
        if (!(error instanceof MisskeyRateLimitError)) await release();
        throw error;
      }
    },
  });
}

/** 占い（Bluesky の FortuneFeature）。ラッキーバッジは付けない */
export async function handleFortune(context: FediNoteContext, deps: FortuneDeps): Promise<ImageFeatureOutcome> {
  return withTimedSlot(context, "last_fortune_at", deps, async (keep, release) => {
    const fortune = await deps.createFortune(toUserInfo(context));
    const reply: ImageReply = {
      text: sanitizeMisskeyText(fortuneIntro(context)),
      image: {
        data: fortune.data,
        mimeType: fortune.mimeType,
        name: "fortune.png",
        alt: fortune.text,
      },
    };
    enqueueReleasingOnFailure(deps, `fortune ${context.note.id}`, () => deps.replyWithImage(context.note, reply), release);
    keep();
    console.log(`[INFO][FEDI][${context.userId}] fortune queued`);
    return "fortune";
  });
}

/** 性格分析（Bluesky の AnalyzeFeature）。いいねは使わず、本人のノートだけを読む */
export async function handleAnalyze(context: FediNoteContext, deps: AnalyzeDeps): Promise<ImageFeatureOutcome> {
  return withTimedSlot(context, "last_analyze_at", deps, async (keep, release) => {
    const posts = analyzableTexts(await deps.fetchNotes(context.note.userId));
    if (posts.length < MIN_ANALYZE_NOTES) {
      // 枠は戻す（withTimedSlot の finally）。溜まったらすぐ呼べるように
      const text = sanitizeMisskeyText(tooFewNotesMessage(context));
      deps.enqueue({
        label: `analyze too few ${context.note.id}`,
        droppable: false,
        run: () => deps.replyText(context.note, text),
      });
      console.log(`[INFO][FEDI][${context.userId}] analyze skipped: ${posts.length} notes`);
      return "analyze-too-few";
    }

    const userinfo = toUserInfo(context, { posts });
    const result = await deps.createAnalysis(userinfo);
    const title = isJapanese(context) ? result.titleJa : result.titleEn;
    const usableTitle = title?.trim() && deps.isTitleUsable(title, userinfo) ? title.trim() : undefined;
    const reply: ImageReply = {
      text: sanitizeMisskeyText(analyzeIntro(context, usableTitle)),
      image: {
        data: result.data,
        mimeType: result.mimeType,
        name: "analysis.png",
        alt: result.analysis,
      },
    };
    enqueueReleasingOnFailure(deps, `analyze ${context.note.id}`, () => deps.replyWithImage(context.note, reply), release);
    keep();
    console.log(`[INFO][FEDI][${context.userId}] analyze queued (${posts.length} notes)`);
    return "analyze";
  });
}
