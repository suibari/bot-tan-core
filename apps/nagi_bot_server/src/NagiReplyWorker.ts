import { and, asc, eq, lte, or } from "drizzle-orm";
import { isAppviewOwnedUri, nagiPostMedia } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  db,
  nagiBotReplyJobs,
  nagiPostScores,
  nagiPosts,
  shouldRememberAffirmedPost,
  tryUpsertBotMemoryDocument,
} from "@bsky-affirmative-bot/database";
import {
  SUPER_POSITIVE_SCORE_THRESHOLD,
  awardSuperPositiveLevel,
} from "@bsky-affirmative-bot/clients";
import { blobImagesToImageRefs, resolvePdsUrl } from "@bsky-affirmative-bot/bot-runtime";
import { hasDrawingHint } from "@bsky-affirmative-bot/shared-configs";
import { createNagiReply } from "./createNagiReply.js";
import { buildNagiReplyContext } from "./nagiReplyContext.js";
import {
  enqueueNagiDrawingGift,
  isNagiDrawingRequestAddressed,
  nagiDrawingReferenceUnavailable,
  nagiDrawingLang,
  nagiDrawingReplyThread,
  prepareNagiDrawingRequest,
  type PreparedNagiDrawingRequest,
} from "./nagiDrawing.js";
import {
  decideNagiReplyMode,
  NagiAiQuotaExceededError,
  reserveNagiAiRequest,
  switchNagiReplyToTemplate,
} from "./nagiAiQuota.js";
import {
  classifyNagiReplyError,
  formatNagiReplyError,
  isDegenerateGenerationError,
  nagiAiRouteForAttempt,
  nextNagiReplyAttemptAt,
} from "./nagiReplyRetry.js";
import { planNagiHybridReply, type NagiHybridGeminiPlan } from "./nagiAiHybrid.js";
import { reactAfterBotPost } from "./nagiAutoReaction.js";
import { reactionGate } from "./reactionGate.js";
import { runOneNagiReactionWithoutReply } from "./nagiReactionWithoutReply.js";
import { detectNagiWelcome } from "./nagiWelcome.js";
import { startWorkerLoop } from "./workerLoop.js";

const LEASE_DURATION_MS = 15 * 60_000;
const WORKER_INTERVAL_MS = 2_000;

/**
 * この試行のあとに再試行の余地が無いか（＝24時間の期限切れ、または段の打ち止め）。
 * 判定はラダー本体と同じ関数で行うので、遅延表と条件が二重管理にならない。
 */
function isFinalAttempt(job: { createdAt: Date }, attempt: number): boolean {
  return (
    nextNagiReplyAttemptAt({
      attempt,
      category: "transient",
      createdAt: job.createdAt,
      now: new Date(),
    }) === undefined
  );
}

let running = false;

export function startNagiReplyWorker() {
  if (running) {
    return;
  }

  if (!/^did:(plc|web):/.test(process.env.NAGI_BOT_DID ?? "")) {
    throw new Error("NAGI_BOT_DID must be an AT Protocol DID");
  }

  running = true;

  const run = async () => {
    const now = new Date();
    const jobs = await db
      .select()
      .from(nagiBotReplyJobs)
      .where(
        and(
          or(
            eq(nagiBotReplyJobs.state, "pending"),
            eq(nagiBotReplyJobs.state, "processing"),
          ),
          lte(nagiBotReplyJobs.nextAttemptAt, now),
          or(
            eq(nagiBotReplyJobs.state, "pending"),
            lte(nagiBotReplyJobs.leaseExpiresAt, now),
          ),
        ),
      )
      .orderBy(asc(nagiBotReplyJobs.nextAttemptAt))
      .limit(1);

    const job = jobs[0];
    if (!job) {
      // 返信の空き時間に、返信確率で見送った新規投稿の絵文字を1件だけ付ける（#293）。
      // Ollama を返信と同じ直列に乗せるため、別のループでは回さない。
      await runOneNagiReactionWithoutReply();
      return;
    }

    const attempt = job.attempts + 1;
    // このワーカーへ入る返信付き投稿は bot 宛会話だけなので、会話は初回から
    // createNagiReply の実態どおり flash/Standard として扱う。
    const conversationMode = Boolean((job.recordJson as any)?.reply);
    const aiRoute = nagiAiRouteForAttempt(conversationMode ? 5 : attempt);
    await db
      .update(nagiBotReplyJobs)
      .set({
        state: "processing",
        leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS),
        attempts: attempt,
        updatedAt: now,
      })
      .where(eq(nagiBotReplyJobs.sourceUri, job.sourceUri));

    // Nagi への初投稿なら、ようこそ系の絵文字と返信へのお礼のひと言を足す（nagiWelcome.ts）。
    // 再試行でも同じ判定になる（作成時刻で比べるので、後から届いた投稿に左右されない）。
    const welcome = await detectNagiWelcome(job);

    // 短いリアクションを先に返す。投稿の順番（リアクション → 返信）は守り、返信の
    // 生成と投稿は reaction.pass() の後に置く。待つ間に、Ollama を使わない返信の準備
    // （記憶検索・DB・画像の参照）を進める。埋め込みは CPU 側の別 Ollama なので、
    // リアクションの生成と GPU を取り合わない。
    // 失敗はリアクション側で吸収され、返信の成否・再試行とは独立する。
    // ようこそは初投稿が botたんへの返信でも付ける。
    const replyStartedAt = performance.now();
    const reaction = reactionGate(
      welcome || !(job.recordJson as any)?.reply
        ? () => reactAfterBotPost("post", job.sourceUri, { welcome })
        : undefined,
      (error) => console.warn(`[WARN][NAGI] auto reaction failed for ${job.sourceUri}:`, error),
    );

    let generationMode: "ai" | "template" | undefined;
    /** Gemini ハイブリッドで、この返信を Gemini で書くと決めたとき（#334）。 */
    let hybridPlan: NagiHybridGeminiPlan | undefined;
    try {
      // bot宛返信はAI/定型/最終的な生成成否を問わず「受けた入力」として残す。
      // AppViewの公開判定が確定した行だけを採用する。こっそりも覚えるが、
      // visibility="kossori" を付けて「本人がこっそりで話しているときだけ」引けるようにする。
      const incomingRecord = job.recordJson as any;
      if (incomingRecord?.reply && typeof incomingRecord.text === "string") {
        const [receivedPost] = await db
          .select({
            kossori: nagiPosts.kossori,
            deletedAt: nagiPosts.deletedAt,
          })
          .from(nagiPosts)
          .where(eq(nagiPosts.uri, job.sourceUri))
          .limit(1);
        if (receivedPost && !receivedPost.deletedAt) {
          await tryUpsertBotMemoryDocument({
            sourceType: "nagi_received_reply",
            sourceId: job.sourceUri,
            sourceUri: job.sourceUri,
            authorId: job.authorDid,
            content: incomingRecord.text,
            occurredAt: new Date(incomingRecord.createdAt ?? job.createdAt),
            visibility: receivedPost.kossori ? "kossori" : "public",
            metadata: { receivedByBot: true },
          });
        }
      }

      // お絵描きの依頼なら、AI の返信の代わりに依頼への返事を返す（nagiDrawing.ts）。
      // 依頼として扱うのは botたんへのメンションか返信のときだけ（isNagiDrawingRequestAddressed）。
      // こっそりは返信が PDS に無く、絵をぶら下げる先の cid が取れないので対象外。
      let drawingRequest: PreparedNagiDrawingRequest | undefined;
      if (
        !isAppviewOwnedUri(job.sourceUri) &&
        typeof incomingRecord?.text === "string" &&
        isNagiDrawingRequestAddressed(incomingRecord, process.env.NAGI_BOT_DID!)
      ) {
        const attachments = nagiPostMedia(incomingRecord.embed).images;
        let imageRefs;
        if (attachments.length && hasDrawingHint(incomingRecord.text)) {
          try {
            imageRefs = blobImagesToImageRefs(job.authorDid, await resolvePdsUrl(job.authorDid), attachments);
            if (imageRefs.length !== attachments.length) throw new Error("Invalid drawing reference");
          } catch (error) {
            console.warn("[WARN][NAGI][DRAWING] Reference images unavailable:", error);
            drawingRequest = { comment: nagiDrawingReferenceUnavailable(nagiDrawingLang(incomingRecord.langs)) };
          }
        }
        drawingRequest ??= await prepareNagiDrawingRequest({
          sourceUri: job.sourceUri,
          authorDid: job.authorDid,
          text: incomingRecord.text,
          images: imageRefs,
          langs: incomingRecord.langs,
        });
      }

      let result;
      if (drawingRequest) {
        await reaction.pass();
        result = await createNagiReply(job, {
          mode: "template",
          presetComment: drawingRequest.comment,
          welcome,
        });
      } else {
        const decision = await decideNagiReplyMode(job.sourceUri, job.authorDid);
        generationMode = decision.mode;
        // 組み立ては AI 返信になると決まってから始める。takeDueFollowUp が予定に
        // 「聞いた」印を付けるので、使わないかもしれない段階で組み立てると聞きそびれる。
        const context =
          decision.mode === "ai" ? buildNagiReplyContext(job) : undefined;
        // リアクションを待つ間に落ちても unhandled rejection にしない。
        // 失敗は createNagiReply の await で投げ直り、これまでどおり再試行へ回る。
        context?.catch(() => undefined);
        // 混雑の判定は待ちを測るので、リアクションを待つ前（処理を始めた時点）で行う。
        // 判定そのものが落ちてもローカルで続ける（planNagiHybridReply が握る）。
        hybridPlan =
          decision.mode === "ai" ? await planNagiHybridReply(job, undefined, now) : undefined;
        await reaction.pass();
        try {
          result = await createNagiReply(job, {
            mode: decision.mode,
            // ハイブリッドの Gemini は 1日の上限を nagiAiHybrid.ts が持つ。従来の Gemini 用の
            // 予約（上限で定型文へ落とす）は通さない。上限でもローカルで続けるため。
            beforeGeminiRequest:
              decision.mode === "ai" && !hybridPlan ? reserveNagiAiRequest : undefined,
            aiRoute: hybridPlan?.route ?? aiRoute,
            ...(hybridPlan
              ? {
                  hybrid: {
                    fallback: aiRoute,
                    onSuccess: hybridPlan.onSuccess,
                    onFailure: hybridPlan.onFailure,
                  },
                }
              : {}),
            welcome,
            context,
          });
        } catch (error) {
          if (error instanceof NagiAiQuotaExceededError) {
            await switchNagiReplyToTemplate(job.sourceUri, error.reason);
            generationMode = "template";
            result = await createNagiReply(job, { mode: "template", welcome });
          } else if (isDegenerateGenerationError(error) && isFinalAttempt(job, attempt)) {
            // 生成物が壊れたままラダーを使い切った。無言で消えるより定型文で返す。
            console.warn(
              `[WARN][NAGI] ${job.sourceUri} falling back to a predefined reply after a degenerate generation:`,
              formatNagiReplyError(error),
            );
            generationMode = "template";
            result = await createNagiReply(job, { mode: "template", welcome });
          } else {
            throw error;
          }
        }
      }

      await db.transaction(async (tx) => {
        // 会話モードの返信はスコアを持たないので post_scores には積まない。
        // botReply の紐付けは bot_reply_jobs.reply_uri 側で維持される。
        if (result.score !== undefined) {
          await tx
            .insert(nagiPostScores)
            .values({
              postUri: job.sourceUri,
              score: result.score,
              botReplyUri: result.uri,
            })
            .onConflictDoUpdate({
              target: nagiPostScores.postUri,
              set: {
                score: result.score,
                botReplyUri: result.uri,
                updatedAt: new Date(),
              },
            });
        }

        await tx
          .update(nagiBotReplyJobs)
          .set({
            state: "posted",
            replyUri: result.uri,
            score: result.score ?? null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(nagiBotReplyJobs.sourceUri, job.sourceUri));
      });

      console.info(JSON.stringify({
        event: "nagi_reply_posted",
        sourceUri: job.sourceUri,
        attempt,
        generationMode: generationMode ?? "template",
        ...(hybridPlan ? { hybrid: "gemini" } : {}),
        // リアクションと並べて準備するので、リアクションの開始から数える。
        elapsedMs: Math.round(performance.now() - replyStartedAt),
        // 準備が終わってからリアクションを待った時間。0 に近ければ準備の方が長い。
        reactionWaitMs: reaction.waitedMs,
      }));

      // AppView が確定した可視範囲を正とする。行がまだ無い場合は、こっそりを誤って
      // public として覚えるより安全なので次回のバックフィルへ任せる。
      const [sourcePost] = await db
        .select({
          kossori: nagiPosts.kossori,
          deletedAt: nagiPosts.deletedAt,
          embedImages: nagiPosts.embedImages,
        })
        .from(nagiPosts)
        .where(eq(nagiPosts.uri, job.sourceUri))
        .limit(1);
      const record = job.recordJson as any;

      if (sourcePost && typeof record?.text === "string" && shouldRememberAffirmedPost({
        surface: "nagi",
        aiReplyPosted: generationMode === "ai",
        isTopLevel: !record.reply,
        sourceAlive: !sourcePost.deletedAt,
      })) {
        await tryUpsertBotMemoryDocument({
          sourceType: "nagi_affirmed_post",
          sourceId: job.sourceUri,
          sourceUri: job.sourceUri,
          authorId: job.authorDid,
          content: record.text,
          botResponse: null,
          occurredAt: new Date(record.createdAt ?? job.createdAt),
          visibility: sourcePost.kossori ? "kossori" : "public",
          affirmationScore: result.score ?? null,
          metadata: { replyUri: result.uri, generationMode: "ai" },
        });
      }

      // お絵描き（nagiDrawing.ts）。絵は起点のユーザー投稿へ直接リプライし、完成時にも
      // 通常の返信通知が届くようにする。描画は別の直列キューで回し、返信ワーカーは待たせない。
      //  - 依頼: 上で返事を返したものを描く
      //  - 贈り物: 公開のトップレベル投稿へ AI で返信できたとき、気持ちが大きく動いていれば贈る
      // ジョブは既に posted なので、ここで投げると catch が pending に戻して返信を上書きする。
      if ("cid" in result && typeof result.cid === "string") {
        const source = { uri: job.sourceUri, cid: job.sourceCid };
        const thread = nagiDrawingReplyThread(source, record?.reply?.root ?? source);
        try {
          if (drawingRequest) {
            drawingRequest.onReplyPosted?.(thread);
          } else if (
            generationMode === "ai" &&
            sourcePost &&
            !sourcePost.deletedAt &&
            !sourcePost.kossori &&
            !record?.reply &&
            typeof record?.text === "string"
          ) {
            const imageRefs = sourcePost.embedImages
              ? blobImagesToImageRefs(
                  job.authorDid,
                  await resolvePdsUrl(job.authorDid).catch(() => ""),
                  sourcePost.embedImages as any,
                )
              : [];
            enqueueNagiDrawingGift({
              sourceUri: job.sourceUri,
              authorDid: job.authorDid,
              text: record.text,
              images: imageRefs,
              langs: record.langs,
              ...thread,
            });
          }
        } catch (error) {
          console.error(`[ERROR][NAGI][DRAWING] Failed to enqueue ${job.sourceUri}:`, error);
        }
      }

      // 超ポジティブLvはBlueskyと共通のカウンタ（followers.positivity_level）。
      // ジョブは既に posted なので、ここでの失敗はログのみ（リトライで二重加算させない）。
      if (
        result.score !== undefined &&
        result.score >= SUPER_POSITIVE_SCORE_THRESHOLD
      ) {
        try {
          await awardSuperPositiveLevel(job.authorDid);
        } catch (error) {
          console.error(
            `[ERROR][BADGE] Failed to award positivity level for ${job.authorDid}:`,
            error,
          );
        }
      }
    } catch (error) {
      // 準備で落ちても、リアクションが終わるまでは tick を返さない。返すと次のジョブの
      // リアクションと重なり、startWorkerLoop の「1件ずつ」が崩れる。
      await reaction.settled();
      const failedAt = new Date();
      const classification = classifyNagiReplyError(error);
      const nextAttemptAt = nextNagiReplyAttemptAt({
        attempt,
        category: classification.category,
        createdAt: job.createdAt,
        now: failedAt,
      });
      const lastError = formatNagiReplyError(error);

      console.warn(
        JSON.stringify({
          level: "warn",
          event: "nagi_reply_failed",
          elapsedMs: Math.round(performance.now() - replyStartedAt),
          sourceUri: job.sourceUri,
          attempt,
          generationMode: generationMode ?? "undecided",
          ...(generationMode === "ai"
            ? {
                model: aiRoute.model,
                serviceTier: aiRoute.serviceTier,
                ...(hybridPlan ? { hybrid: "gemini" } : {}),
              }
            : {}),
          category: classification.category,
          ...(classification.status !== undefined
            ? { status: classification.status }
            : {}),
          ...(classification.code ? { code: classification.code } : {}),
          ...(nextAttemptAt
            ? { state: "pending", nextAttemptAt: nextAttemptAt.toISOString() }
            : { state: "failed" }),
          error: lastError,
        }),
      );

      await db
        .update(nagiBotReplyJobs)
        .set({
          state: nextAttemptAt ? "pending" : "failed",
          lastError,
          leaseExpiresAt: null,
          nextAttemptAt: nextAttemptAt ?? failedAt,
          updatedAt: failedAt,
        })
        .where(eq(nagiBotReplyJobs.sourceUri, job.sourceUri));
    }
  };

  startWorkerLoop({
    name: "NAGI_REPLY",
    intervalMs: WORKER_INTERVAL_MS,
    tick: run,
  });
}
