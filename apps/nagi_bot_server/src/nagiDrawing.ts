import { eq } from "drizzle-orm";
import {
  claimDailyDrawing,
  db,
  drawingServiceDailyLimit,
  hasDailyDrawingGift,
  isBotFeatureEnabled,
  nagiActors,
  nagiPreferredNames,
  nagiProfiles,
  releaseDailyDrawing,
  type DrawingClaimResult,
} from "@bsky-affirmative-bot/database";
import {
  generateImage,
  isImageGenerationAvailable,
  judgeDrawingGift,
  judgeDrawingRequest,
  writableWords,
  type DrawingGiftJudgement,
  type DrawingGiftMood,
  type DrawingRequestJudgement,
  type GeneratedImage,
  type ImageWriting,
} from "@bsky-affirmative-bot/bot-brain";
import { hasDrawingHint } from "@bsky-affirmative-bot/shared-configs";
import {
  blobImagesToImageRefs,
  didFromAtUri,
  mentionsDid,
  resolvePdsUrl,
  type PostRecordLike,
} from "@bsky-affirmative-bot/bot-runtime";
import type { ImageRef } from "@bsky-affirmative-bot/shared-configs";
import { NAGI, nagiPostMedia, type StrongRef } from "@bsky-affirmative-bot/nagi-lexicon";
import { publishNagiPost } from "./nagiPost.js";
import { uploadScheduledImage } from "./ScheduledPostFeature.js";
import { nagiPostModerationState, type NagiModerationState } from "./nagiModerationState.js";

/**
 * Nagi のお絵描き。全ユーザーが対象で、2つの入口がある。
 *
 *  - 依頼: Bluesky と同じく「botたん、猫の絵描いて」と頼まれて描く（prepareNagiDrawingRequest）。
 *    botたんへのメンションか、botたんへの返信のときだけ（isNagiDrawingRequestAddressed）
 *  - 贈り物: botたんの判断で描く。投稿者がとても喜んでいる / ひどく落ち込んでいるときだけ
 *    （enqueueNagiDrawingGift）
 *
 * 本人からの依頼に日次上限はない。自動プレゼントは1人1日1枚のままで、
 * 依頼と贈り物はどちらも運用上限に数える（枠は面をまたいで全体で1本）。
 * 絵はどちらも、きっかけになったユーザー投稿への直接リプライとして置く。
 * 受付・通常返信へぶら下げると直接の返信先が botたん自身になり、完成時の通知が
 * ユーザーへ届かないため。
 *
 * ## 絵の中の文字
 * 贈り物は、相手の名前を宛名にした言葉（「〇〇さんへ」）を絵に入れる（giftWriting）。何に書くか
 * （手紙、カード、看板、ケーキのプレートなど）は場面に合わせて gemma が決める。
 * 依頼は、依頼文が頼んだ言葉だけを書く。どちらでもない文字は書かせない（謎の文字になる）。
 *
 * ## 本人が贈り物を止めたら（#405）
 * 設定の「プレゼントお絵描き」を OFF にした人には贈らない。確かめるのは、積む前
 * （enqueueNagiDrawingGift）・判定の前・投稿の直前の3か所（giftEnabled）。待ち行列にいる間や
 * 描いている間に OFF にされても、判定の LLM を回さず、描き上がった絵も投稿しない。
 * 依頼のお絵描きは本人が頼んだものなので、この設定では止めない。
 *
 * ## 依頼には AI の返信を返さない
 * 返信ワーカーは依頼に気付くと、AI の返信の代わりに「描いてみるね」を返す（NagiReplyWorker）。
 * AI に任せると「絵は描けないよ」のように、この後に届く絵と食い違う返事を書くことがある。
 *
 * ## なぜ Postgres のリースキューではなくプロセス内のキューか
 * 描画は数十秒〜数分かかり、同時実行1のサイドカーを待つ。返信ワーカーの中で描くと、その間
 * 全員の返信が止まる。贈り物は飾りで、再起動で積み残しが消えても実害は無い一方、永続化すると
 * 「昨日の喜びに今日の絵が届く」遅配を作りうる。贈り物は上限付きで、溢れたら捨てる。
 * 依頼は枠を取ってから積むので、捨てない（上限はサービス枠が決める）。
 */

/** Nagi の blob 上限 1,000,000 バイトに対する余裕。おやすみポストの絵と同じ値。 */
const IMAGE_MAX_BYTES = 950_000;

/**
 * 贈り物の絵を投稿する直前、元の投稿のモデレーションが判定待ちだったときの再確認。
 * 確認は最初の1回を含めてこの回数まで。間隔はその間に挟む待ち時間。
 * 判定は取り込みから数秒で付くのがふつうで、描画（数十秒〜数分）の間にほぼ済んでいる。
 * キューは直列なので、待つ間は後ろの依頼も止まる。長くしすぎないこと（最悪30秒）。
 */
export const NAGI_GIFT_MODERATION_CHECKS = 4;
export const NAGI_GIFT_MODERATION_RETRY_MS = 10_000;

/** 贈り物の待ち行列の上限。依頼はこの上限に数えない。 */
export const NAGI_DRAWING_GIFT_QUEUE_LIMIT = 20;

export type DrawingLang = "ja" | "en";

/** 投稿の言語が日本語なら日本語、それ以外は英語（createNagiReply の言語解決と同じ既定）。 */
export function nagiDrawingLang(langs: unknown): DrawingLang {
  const primary = Array.isArray(langs) ? String(langs[0] ?? "") : "";
  return primary.toLowerCase().startsWith("ja") ? "ja" : "en";
}

export type NagiDrawingRequestTextKind =
  | "accepted"
  | "declined"
  | "user_limit"
  | "service_limit"
  | "drawn"
  | "failed";

/**
 * 依頼への返事と、描いた絵に添える本文。定型文にしている（絵が主役で、本文の生成に Ollama を
 * 待たせる理由が無い）。名前は呼ばない。呼び名の解決を増やすと、呼称ドリフトの入口ができる。
 */
export function nagiDrawingRequestText(
  kind: NagiDrawingRequestTextKind,
  lang: DrawingLang,
  subject: string,
): string {
  if (lang === "ja") {
    switch (kind) {
      case "accepted":
        return `リクエストありがとう！「${subject}」、いまから描いてみるね。できあがったらここに貼るから、ちょっと待っててね！`;
      case "declined":
        return "リクエストありがとう！ でもごめんね、その絵はわたしには描けないんだ…。ほかのものなら描いてみるから、また頼んでね！";
      case "user_limit":
        return "リクエストありがとう！ でもごめんね、今はお絵描きできないみたい…。少ししたらまた頼んでね！";
      case "service_limit":
        return "リクエストありがとう！ でもごめんね、今日はたくさん描いて手がくたくたになっちゃった…。また明日頼んでくれるとうれしいな！";
      case "drawn":
        return `できたよ！「${subject}」を描いてみたよ。受け取ってくれたらうれしいな。`;
      case "failed":
        return "ごめんね、うまく描けなかったみたい…。今日の1回は使っていないから、少ししたらまた頼んでね！";
    }
  }
  switch (kind) {
    case "accepted":
      return `Thanks for asking! I'll start drawing "${subject}" now. I'll post it here when it's ready, so please wait a little!`;
    case "declined":
      return "Thanks for asking! I'm sorry, but that's not something I can draw... Ask me for something else and I'll give it a try!";
    case "user_limit":
      return "Thanks for asking! I'm sorry, I can't draw that right now... Try asking me again in a little while!";
    case "service_limit":
      return "Thanks for asking! I'm sorry, I drew so much today that my hands are worn out... Please ask me again tomorrow!";
    case "drawn":
      return `Here it is! I drew "${subject}" for you. I hope you like it.`;
    case "failed":
      return "I'm sorry, the drawing didn't turn out... This didn't use up today's drawing, so try asking me again in a little while!";
  }
}

/**
 * 贈り物の本文。
 *
 * **喜びの側で「おめでとう」と言わない。** 判定の very_happy は達成とは限らず、
 * 未完了のことを祝う事故（AGENTS.md「プロンプトの並び順」の実例）をここで再現しない。
 */
export function nagiDrawingGiftText(mood: DrawingGiftMood, lang: DrawingLang): string {
  if (lang === "ja") {
    return mood === "very_happy"
      ? "うれしい気持ちが伝わってきて、わたしまでうれしくなっちゃったから、絵にしてみたよ！ 受け取ってくれたらうれしいな。"
      : "今日のあなたに、絵を描いてみたよ。無理しないで、ゆっくりしてね。";
  }
  return mood === "very_happy"
    ? "Your happiness made me happy too, so I drew you a picture! I hope you like it."
    : "I drew a picture for you today. Please don't push yourself, and take it easy.";
}

/** 宛名に使う名前の上限。長い名前は絵の中で崩れる。 */
const MAX_GIFT_NAME_LENGTH = 12;

/**
 * 贈り物の絵に入れる宛名。名前が使えない（空、長すぎる、絵文字だけ）ときは文字を入れない。
 * 日本語は「〜さんへ」。呼び名に敬称が付いていれば重ねない。
 *
 * sentence は、gemma が場面のどこにも宛名を書かなかったときの代わり（手紙を持たせる）。
 */
export function giftWriting(name: string | null, lang: DrawingLang): ImageWriting | undefined {
  const clean = writableWords(name ?? "");
  if (!clean || clean.length > MAX_GIFT_NAME_LENGTH) return undefined;
  const words =
    lang === "ja" ? `${clean}${/(さん|ちゃん|くん|君|様|さま)$/.test(clean) ? "" : "さん"}へ` : `To ${clean}`;
  return {
    words,
    sentence: `Bot-tan holds out a handwritten letter with both hands, and the letter clearly reads "${words}".`,
  };
}

/**
 * 贈り物の場面の材料。宛名があれば、何に書くかを場面に合わせて選ばせる
 * （シーン変換の text と、それを書いた小物の文になる。buildImagePrompt.ts の PROSE_RULES）。
 */
export function giftSourceText(scene: string, writing: ImageWriting | undefined): string {
  const source = `### botたんが贈る絵の場面\n${scene}`;
  if (typeof writing !== "object") return source;
  return (
    `${source}\n### 絵に書く言葉\n「${writing.words}」。この言葉をそのまま、場面の中にある物に書く。` +
    "手紙やカードに限らず、場面にいちばん合う物を選ぶ（ケーキならチョコのプレート、ゴールなら横断幕、" +
    "教室なら黒板、マグカップ、旗、看板など）。\n" +
    "文字があるのはその1つだけ。ほかの物には文字を書かず、画面・本・カード・ポスターなど文字の出やすい物は描かない。"
  );
}

export type NagiDrawingThread = {
  sourceUri: string;
  authorDid: string;
  lang: DrawingLang;
  root: StrongRef;
  /** お絵描きの起点になったユーザー投稿。完成した絵はここへ直接返信する。 */
  parent: StrongRef;
};

/**
 * 2段階目のお絵描き投稿のスレッド参照。
 *
 * root は元の会話を維持しつつ、parent は受付・通常返信ではなく起点のユーザー投稿にする。
 * これにより、AppView の通常の直接返信通知だけで完成を依頼者へ知らせられる。
 */
export function nagiDrawingReplyThread(source: StrongRef, root: StrongRef) {
  return { root, parent: source };
}

export type NagiDrawingJob =
  | (NagiDrawingThread & { kind: "gift"; text: string; images?: ImageRef[] })
  | (NagiDrawingThread & { kind: "request"; subject: string; scene?: string; day: string });

export type NagiDrawingOutcome =
  | "empty"
  | "already_drawn"
  | "not_moved"
  | "limited"
  | "failed"
  /** 元の投稿がモデレーション・削除で落とされていたので贈らなかった。 */
  | "removed"
  /** 元の投稿のモデレーションが再確認の上限まで判定待ちだったので贈らなかった。 */
  | "unmoderated"
  /** 本人がプレゼントお絵描きを止めていたので贈らなかった（#405）。 */
  | "disabled"
  | "drawn";

export type NagiDrawingContent = { text: string; image?: GeneratedImage; alt?: string };

export type NagiDrawingDeps = {
  /** 本人がプレゼントお絵描きを止めていないか（#405）。贈り物だけが見る。 */
  giftEnabled(did: string): Promise<boolean>;
  hasDrawnToday(did: string): Promise<boolean>;
  judgeGift(text: string, images?: readonly ImageRef[]): Promise<DrawingGiftJudgement>;
  claim(did: string, sourceUri: string): Promise<DrawingClaimResult>;
  release(sourceUri: string, day: string): Promise<void>;
  /** 贈り物の手紙の宛名。覚えている呼び名、Nagi の表示名、ハンドルの順（ラジオと同じ）。 */
  recipientName(did: string): Promise<string | null>;
  /** sourceText はシーン変換（planImageScene）の材料。見出し付きで渡す。 */
  draw(sourceText: string, writing?: ImageWriting): Promise<GeneratedImage | null>;
  publish(thread: NagiDrawingThread, content: NagiDrawingContent): Promise<void>;
  /** 元の投稿の AppView から見たモデレーション状態（nagiModerationState.ts）。 */
  moderationState(uri: string): Promise<NagiModerationState>;
  /** 判定待ちの再確認の間に挟む待ち。 */
  sleep(ms: number): Promise<void>;
};

/**
 * 贈り物の絵を投稿してよいか、投稿の直前に確かめる（#286）。
 *
 * 贈り物の入口（返信ワーカー・返信確率で見送った投稿）はどちらも AppView のモデレーション
 * 判定より先に動きうるので、判定はこの描画キューの中、公開の直前に置く。判定待ちなら短い間隔で
 * 数回まで確かめ直し、それでも決まらなければ贈らない（贈り物はベストエフォート）。
 */
async function confirmGiftVisible(
  job: NagiDrawingJob,
  deps: NagiDrawingDeps,
): Promise<"visible" | "removed" | "unmoderated"> {
  for (let check = 1; check <= NAGI_GIFT_MODERATION_CHECKS; check++) {
    if (check > 1) await deps.sleep(NAGI_GIFT_MODERATION_RETRY_MS);
    const state = await deps.moderationState(job.sourceUri);
    if (state === "visible") return "visible";
    if (state === "removed") {
      console.log(`[INFO][NAGI][DRAWING] gift skipped: source post was removed by moderation ${job.sourceUri}`);
      return "removed";
    }
  }
  console.log(
    `[INFO][NAGI][DRAWING] gift skipped: source post still awaiting moderation after ${NAGI_GIFT_MODERATION_CHECKS} checks ${job.sourceUri}`,
  );
  return "unmoderated";
}

async function releaseClaim(job: NagiDrawingJob, day: string, deps: NagiDrawingDeps) {
  await deps.release(job.sourceUri, day).catch((error) => {
    console.error("[ERROR][NAGI][DRAWING] Failed to release claim:", error);
  });
}

/**
 * 描いて投稿する。描けなかった・投稿できなかったときは枠を返す。
 * failedText があれば（依頼のとき）描けなかったことを伝える。贈り物は頼まれていないので黙る。
 */
async function drawAndPublish(
  job: NagiDrawingJob,
  day: string,
  deps: NagiDrawingDeps,
  content: { sourceText: string; writing?: ImageWriting; text: string; alt: string; failedText?: string },
): Promise<NagiDrawingOutcome> {
  try {
    const image = await deps.draw(content.sourceText, content.writing);
    if (image) {
      if (job.kind === "gift") {
        const visibility = await confirmGiftVisible(job, deps);
        if (visibility !== "visible") {
          // 贈らなかったので、今日の枠は返す（別の投稿で贈れるように）。
          await releaseClaim(job, day, deps);
          return visibility;
        }
        // 描いている間に止められていたら、描き上がった絵も投稿しない。
        if (!(await deps.giftEnabled(job.authorDid))) {
          console.log(`[INFO][NAGI][DRAWING] gift skipped: turned off while drawing ${job.sourceUri}`);
          await releaseClaim(job, day, deps);
          return "disabled";
        }
      }
      await deps.publish(job, { text: content.text, image, alt: content.alt });
      return "drawn";
    }
  } catch (error) {
    console.error(`[ERROR][NAGI][DRAWING] ${job.sourceUri} failed:`, error);
  }

  await releaseClaim(job, day, deps);
  if (content.failedText) {
    await deps.publish(job, { text: content.failedText }).catch((error) => {
      console.error(`[ERROR][NAGI][DRAWING] ${job.sourceUri} failed to report the failure:`, error);
    });
  }
  return "failed";
}

/**
 * 1件を処理する。贈り物は安い順に、今日すでに贈ったか（DB）、
 * 気持ちが動いているか（LLM）、サービス枠（DB）を見てから描く（GPU）。
 * 依頼は返信ワーカーの中で判定と枠取りを済ませているので、描くだけ。
 */
export async function processNagiDrawingJob(
  job: NagiDrawingJob,
  deps: NagiDrawingDeps,
): Promise<NagiDrawingOutcome> {
  if (job.kind === "request") {
    return drawAndPublish(job, job.day, deps, {
      // 見出しを付けて渡す。シーン変換は材料に書かれたものを描くので、何の記述かを明示しておく。
      sourceText: `### 描いてほしいと頼まれた絵\n${job.scene ?? job.subject}`,
      writing: "requested",
      text: nagiDrawingRequestText("drawn", job.lang, job.subject),
      alt: job.lang === "ja" ? `全肯定botたんが描いた絵: ${job.subject}` : `A picture drawn by Bot-tan: ${job.subject}`,
      failedText: nagiDrawingRequestText("failed", job.lang, job.subject),
    });
  }

  if (!job.text.trim()) return "empty";
  // 待ち行列にいる間に止められていたら、判定の LLM も回さない。
  if (!(await deps.giftEnabled(job.authorDid))) return "disabled";
  if (await deps.hasDrawnToday(job.authorDid)) return "already_drawn";
  // 既に落とされた投稿には、判定の LLM も GPU も使わない。判定待ちはここでは待たず、
  // 描き終えた後の confirmGiftVisible で確かめる（描画の間に判定が付くことが多い）。
  if ((await deps.moderationState(job.sourceUri)) === "removed") {
    console.log(`[INFO][NAGI][DRAWING] gift skipped: source post was removed by moderation ${job.sourceUri}`);
    return "removed";
  }

  const judgement = await deps.judgeGift(job.text, job.images);
  if (!judgement.gift) return "not_moved";

  const claim = await deps.claim(job.authorDid, job.sourceUri);
  if (claim.status !== "claimed") return "limited";

  const writing = giftWriting(await deps.recipientName(job.authorDid).catch(() => null), job.lang);
  return drawAndPublish(job, claim.day, deps, {
    // 材料は判定が書いた「贈る絵の場面」で、投稿本文ではない（judgeDrawing.ts の DRAWING_GIFT_SYSTEM）。
    sourceText: giftSourceText(judgement.scene, writing),
    writing,
    text: nagiDrawingGiftText(judgement.mood, job.lang),
    // 場面の記述は落ち込んだ投稿から作ったものなので、代替テキストへは出さない。
    alt: job.lang === "ja" ? "全肯定botたんが描いた絵" : "A picture drawn by Bot-tan",
  });
}

/**
 * 直列キュー。GPU のサイドカーは同時実行1なので、並べても速くならない。
 *
 * 贈り物は、同じ人の贈り物がすでに待っていたら、遅れて古い投稿へ届けないよう
 * 新しい投稿で置き換える。上限を超えた贈り物は捨てる。
 */
export function createNagiDrawingQueue(
  deps: NagiDrawingDeps,
  giftLimit = NAGI_DRAWING_GIFT_QUEUE_LIMIT,
) {
  const pending: NagiDrawingJob[] = [];
  let running: Promise<void> | undefined;

  const drain = async () => {
    while (pending.length > 0) {
      const job = pending.shift()!;
      try {
        const outcome = await processNagiDrawingJob(job, deps);
        console.log(`[INFO][NAGI][DRAWING] ${job.kind} ${job.sourceUri} ${outcome}`);
      } catch (error) {
        // 判定・枠取りの DB/LLM 障害。1件の失敗でキュー全体を止めない。
        console.error(`[ERROR][NAGI][DRAWING] ${job.kind} ${job.sourceUri} failed:`, error);
      }
    }
  };

  return {
    enqueue(job: NagiDrawingJob): boolean {
      if (job.kind === "gift") {
        const index = pending.findIndex(
          (item) => item.kind === "gift" && item.authorDid === job.authorDid,
        );
        if (index >= 0) {
          pending[index] = job;
        } else if (pending.filter((item) => item.kind === "gift").length >= giftLimit) {
          console.warn(`[WARN][NAGI][DRAWING] gift queue is full, dropped ${job.sourceUri}`);
          return false;
        } else {
          pending.push(job);
        }
      } else {
        pending.push(job);
      }
      running ??= drain().finally(() => {
        running = undefined;
      });
      return true;
    },
    /** キューが空になるまで待つ（テスト用）。 */
    idle(): Promise<void> {
      return running ?? Promise.resolve();
    },
    size(): number {
      return pending.length;
    },
  };
}

export type PreparedNagiDrawingRequest = {
  /** 返信ワーカーが AI の返信の代わりに投稿する本文。 */
  comment: string;
  /** 返事を投稿できたら呼ぶ。描く依頼のときだけある（断り・枠切れのときは描かない）。 */
  onReplyPosted?: (thread: { root: StrongRef; parent: StrongRef }) => void;
};

export type NagiDrawingRequestDeps = {
  available(): boolean;
  judgeRequest(text: string, images?: readonly ImageRef[]): Promise<DrawingRequestJudgement>;
  claim(did: string, sourceUri: string): Promise<DrawingClaimResult>;
  enqueue(job: NagiDrawingJob): boolean;
};

/**
 * 返信ワーカーから、返信を作る前に呼ぶ。お絵描きの依頼でなければ undefined。
 *
 * 枠はここで取る（返事の本文が枠の有無で変わるため）。返信ジョブがリトライしても、
 * 同じ投稿での枠取りは claimed として返る（claimDailyDrawing）。
 */
export async function prepareNagiDrawingRequest(
  input: { sourceUri: string; authorDid: string; text: string; langs?: unknown; images?: ImageRef[] },
  deps: NagiDrawingRequestDeps = defaultRequestDeps,
): Promise<PreparedNagiDrawingRequest | undefined> {
  if (!hasDrawingHint(input.text) || !deps.available()) return undefined;

  const judgement = await deps.judgeRequest(input.text, input.images);
  if (judgement.intent === "unavailable") {
    return { comment: nagiDrawingReferenceUnavailable(nagiDrawingLang(input.langs)) };
  }
  if (judgement.intent !== "request") return undefined;

  const lang = nagiDrawingLang(input.langs);
  const reply = (kind: NagiDrawingRequestTextKind) =>
    nagiDrawingRequestText(kind, lang, judgement.subject);

  if (!judgement.allowed) {
    console.log(
      `[INFO][NAGI][DRAWING] request declined concern=${judgement.concern ?? "unknown"} ${input.sourceUri}`,
    );
    return { comment: reply("declined") };
  }

  const claim = await deps.claim(input.authorDid, input.sourceUri);
  if (claim.status === "disabled") return undefined;
  if (claim.status !== "claimed") return { comment: reply(claim.status) };

  return {
    comment: reply("accepted"),
    onReplyPosted: (thread) => {
      deps.enqueue({
        kind: "request",
        sourceUri: input.sourceUri,
        authorDid: input.authorDid,
        lang,
        subject: judgement.subject,
        ...(judgement.scene ? { scene: judgement.scene } : {}),
        day: claim.day,
        ...thread,
      });
    },
  };
}

const giftEnabled = (did: string) => isBotFeatureEnabled(did, "drawingGift");

const defaultDeps: NagiDrawingDeps = {
  giftEnabled,
  hasDrawnToday: (did) => hasDailyDrawingGift({ did }),
  judgeGift: (text, images) => judgeDrawingGift(text, images),
  claim: (did, sourceUri) => claimDailyDrawing({ surface: "nagi", did, sourceUri, kind: "gift" }),
  release: (sourceUri, day) => releaseDailyDrawing({ surface: "nagi", sourceUri, day }),
  async recipientName(did) {
    const [preferred, profile, actor] = await Promise.all([
      db.select({ name: nagiPreferredNames.name }).from(nagiPreferredNames).where(eq(nagiPreferredNames.did, did)).limit(1),
      db.select({ displayName: nagiProfiles.displayName }).from(nagiProfiles).where(eq(nagiProfiles.did, did)).limit(1),
      db.select({ handle: nagiActors.handle }).from(nagiActors).where(eq(nagiActors.did, did)).limit(1),
    ]);
    // ハンドルは最初の区切りまで（suibari.bsky.social → suibari）。
    return preferred[0]?.name || profile[0]?.displayName || actor[0]?.handle?.split(".")[0] || null;
  },
  draw: (sourceText, writing) => generateImage(sourceText, IMAGE_MAX_BYTES, { purpose: "picture", writing }),
  async publish(thread, content) {
    const uploaded = content.image
      ? await uploadScheduledImage({
          dataBase64: content.image.data.toString("base64"),
          mimeType: content.image.mimeType,
          width: content.image.width,
          height: content.image.height,
          alt: content.alt ?? "",
        })
      : null;
    if (content.image && !uploaded) throw new Error("failed to upload the drawing to Nagi");

    const sourceRkey = thread.sourceUri.split("/").at(-1)!;
    await publishNagiPost({
      text: content.text,
      label: "NAGI_DRAWING",
      // 返信（rkey = 投稿の rkey）と衝突させず、再実行でも二重に置かない決め打ちの rkey。
      // 描けなかった知らせも同じ rkey なので、絵の投稿が途中で落ちても1件にまとまる。
      rkey: `${sourceRkey}-drawing`,
      langs: [thread.lang],
      reply: { root: thread.root, parent: thread.parent },
      ...(uploaded ? { embed: { $type: `${NAGI.post}#images` as const, images: [uploaded] } } : {}),
    });
  },
  moderationState: nagiPostModerationState,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

let defaultQueue: ReturnType<typeof createNagiDrawingQueue> | undefined;
const queue = () => (defaultQueue ??= createNagiDrawingQueue(defaultDeps));

/** 描ける状態か。描けないときは依頼も贈り物も拾わない（判定の LLM も回さない）。 */
const drawingAvailable = () => isImageGenerationAvailable() && drawingServiceDailyLimit() > 0;

const defaultRequestDeps: NagiDrawingRequestDeps = {
  available: drawingAvailable,
  judgeRequest: (text, images) => judgeDrawingRequest(text, images),
  claim: (did, sourceUri) => claimDailyDrawing({ surface: "nagi", did, sourceUri }),
  enqueue: (job) => queue().enqueue(job),
};

/**
 * 贈り物の入口。判定はキューの中で行う。
 * 返信ワーカー（AI 返信を投稿した後）と、返信確率でジョブを作らなかった投稿
 * （onNagiPost）から呼ぶ。贈り物は返信とは別の機能なので、返信確率には絡めない。
 */
export async function enqueueNagiDrawingGift(
  input: {
    sourceUri: string;
    authorDid: string;
    text: string;
    images?: ImageRef[];
    langs?: unknown;
    root: StrongRef;
    parent: StrongRef;
  },
  deps: { available: () => boolean; giftEnabled: (did: string) => Promise<boolean>; enqueue: (job: NagiDrawingJob) => boolean } = {
    available: drawingAvailable,
    giftEnabled,
    enqueue: (job) => queue().enqueue(job),
  },
): Promise<boolean> {
  if (!deps.available()) return false;
  // 止めている人の投稿は積まない（#405）。
  if (!(await deps.giftEnabled(input.authorDid))) return false;
  return deps.enqueue({
    kind: "gift",
    sourceUri: input.sourceUri,
    authorDid: input.authorDid,
    text: input.text,
    images: input.images,
    lang: nagiDrawingLang(input.langs),
    root: input.root,
    parent: input.parent,
  });
}

/**
 * お絵描きの依頼として扱える投稿か。botたんへのメンションか、botたんへの返信のときだけ。
 *
 * メンションの無いトップレベル投稿は「〜描いた」のような報告・披露が多く、LLM の判定に
 * 回すと依頼と取り違える余地がある。宛先で先に絞って、構造的に起きないようにする。
 * これで依頼は返信確率（トップレベル投稿だけに効く）とも絡まなくなる。
 */
export function isNagiDrawingRequestAddressed(record: PostRecordLike, botDid: string): boolean {
  return didFromAtUri(record?.reply?.parent?.uri) === botDid || mentionsDid(record, botDid);
}

type GiftInput = Parameters<typeof enqueueNagiDrawingGift>[0];

/**
 * 返信確率でジョブを作らなかった新規投稿にも、贈り物の判定機会を残す（onNagiPost から呼ぶ）。
 *
 * 贈り物の入口はふだん返信ワーカーの AI 返信の後にあるので、そのままだと確率で落ちた投稿は
 * 贈り物まで失い、確率が間接的に絡む。贈り物の制限（キュー・気分判定・1日枠）はキュー側の
 * まま。こっそりは Jetstream を通らないので、ここへは来ない（今までどおり対象外）。
 */
export async function offerNagiDrawingGiftWithoutReply(
  post: { uri: string; cid: string; authorDid: string; record: any },
  deps: {
    enqueue: (input: GiftInput) => boolean | Promise<boolean>;
    imageRefs: (authorDid: string, record: any) => Promise<ImageRef[]>;
  } = { enqueue: enqueueNagiDrawingGift, imageRefs: defaultGiftImageRefs },
): Promise<boolean> {
  const { record } = post;
  if (record?.reply || typeof record?.text !== "string") return false;
  const images = await deps.imageRefs(post.authorDid, record).catch((error) => {
    console.warn(`[WARN][NAGI][DRAWING] gift images unavailable for ${post.uri}:`, error);
    return [];
  });
  const source = { uri: post.uri, cid: post.cid };
  return deps.enqueue({
    sourceUri: post.uri,
    authorDid: post.authorDid,
    text: record.text,
    images,
    langs: record.langs,
    ...nagiDrawingReplyThread(source, source),
  });
}

async function defaultGiftImageRefs(authorDid: string, record: any): Promise<ImageRef[]> {
  const attachments = nagiPostMedia(record.embed).images;
  if (!attachments.length) return [];
  return blobImagesToImageRefs(authorDid, await resolvePdsUrl(authorDid), attachments);
}

/** 参考画像を読めなかった場合は枠を取らず、再送をお願いする。 */
export function nagiDrawingReferenceUnavailable(lang: DrawingLang): string {
  return lang === "ja"
    ? "ごめんね、参考画像をうまく読み取れなかったよ。画像を添えてもう一度頼んでくれる？"
    : "Sorry, I couldn't read the reference image. Could you send the image and request again?";
}
