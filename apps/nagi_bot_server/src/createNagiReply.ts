import {
  conversation,
  generateAffirmativeWord,
  createPredefinedReply,
  assertUsableReply,
  limitReplyLength,
  type GeminiUsage,
  type ReplyLength,
} from "@bsky-affirmative-bot/bot-brain";
import {
  botBiothythmManager,
  loadPreferredName,
  MemoryService,
} from "@bsky-affirmative-bot/clients";
import { getRecentMemoryDigests } from "@bsky-affirmative-bot/database";
import {
  configureBotContext,
  getBotContext,
} from "@bsky-affirmative-bot/bot-runtime";
import {
  NAGI,
  NAGI_LANGUAGES,
  TRILINES,
  isAppviewOwnedUri,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  buildNagiConversationHistory,
  type ConversationTurn,
} from "./nagiConversationHistory.js";
import { createKossoriReply } from "./appviewInternal.js";
import { isKossoriReplyToBot, isReplyToBot } from "./NagiReplyFeature.js";
import {
  buildNagiReplyContext,
  loadNagiReplyAuthor,
  type NagiReplyContext,
} from "./nagiReplyContext.js";
import { publishNagiPost } from "./nagiPost.js";
import { resolveNagiBluemojiFacets } from "./nagiBluemojiFacets.js";
import type { NagiReplyMode } from "./nagiAiQuota.js";
import { nagiAiRouteForAttempt } from "./nagiReplyRetry.js";
import { appendNagiWelcome, createNagiWelcomeLine } from "./nagiWelcome.js";
import type { NagiAiRouteDetails } from "./nagiReplyRetry.js";
import { loadNagiReplyLength } from "./nagiReplyLength.js";

configureBotContext({
  surface: "nagi",
  getStatus: () => botBiothythmManager.getContext(),
  getRecentActivities: async () => {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await MemoryService.getBiorhythmHistorySince(since);
    return rows.map((row) => ({
      at: new Date(row.created_at).toISOString(),
      activity: row.mood,
      activityEn: row.mood_en || row.mood,
    }));
  },
  // 短期記憶。ベクトル検索を通さず、直近の出来事をそのまま載せる。
  // 記憶基盤が落ちても返信そのものは止めない。
  getRecentDigests: async () => {
    try {
      const digests = await getRecentMemoryDigests(7);
      return digests.map((digest) => ({
        date: digest.digestDate,
        summary: digest.summaryJa,
      }));
    } catch (error) {
      console.warn("[WARN][BOT_CONTEXT] 短期記憶の取得に失敗", error);
      return [];
    }
  },
});

/**
 * 生成1回ぶんの usage をログへ出す。
 *
 * onUsage は前からあったのに返信経路では誰も出していなかったため、
 * 「返信が壊れた」ときに Ollama の journal を漁るしか調べる手が無かった。
 * promptTokens と contextLimit の比が 1 に近づいていたら、それが事故の前触れ。
 */
function logReplyUsage(
  did: string,
  mode: "conversation" | "affirmative",
  usage: GeminiUsage,
  extra: { historyTurns?: number } = {},
) {
  console.log(
    `[INFO][NAGI][${did}] ${mode} usage: model=${usage.model} tier=${usage.serviceTier ?? "-"}` +
      ` in=${usage.promptTokens}/${usage.contextLimit ?? "-"}` +
      ` out=${usage.outputTokens}/${usage.outputLimit ?? "-"}` +
      ` truncated=${usage.truncated ?? false} trimmedTurns=${usage.trimmedTurns ?? 0}` +
      (extra.historyTurns === undefined ? "" : ` historyTurns=${extra.historyTurns}`) +
      ` ms=${usage.latencyMs}`,
  );
}

/** ハイブリッドで Gemini へ回すときだけ、provider と待ち時間の上限を生成へ渡す。 */
function routeProviderOptions(aiRoute: NagiAiRouteDetails) {
  return {
    ...(aiRoute.provider ? { provider: aiRoute.provider } : {}),
    ...(aiRoute.timeoutMs ? { timeoutMs: aiRoute.timeoutMs } : {}),
  };
}

/**
 * Gemini ハイブリッド（nagiAiHybrid.ts）で、この返信を Gemini で書くときに渡す。
 * Gemini が失敗したら再試行せず、fallback（ローカルのルート）ですぐ作り直す。
 */
export type NagiHybridGeneration = {
  fallback: NagiAiRouteDetails;
  onSuccess: () => void;
  onFailure: (error: unknown) => Promise<void>;
};

/**
 * aiRoute が Gemini（ハイブリッド）なら Gemini で書き、失敗したら再試行せず、
 * すぐ fallback（ローカル）で作り直す。それ以外は aiRoute で1回書くだけ。
 * ローカルでの作り直しが落ちたら、そのまま投げる（従来どおりジョブの再試行へ回る）。
 */
export async function generateWithHybridFallback<T>(
  aiRoute: NagiAiRouteDetails,
  hybrid: NagiHybridGeneration | undefined,
  generate: (route: NagiAiRouteDetails) => Promise<T>,
  label = "",
): Promise<T> {
  if (aiRoute.provider !== "gemini" || !hybrid) return generate(aiRoute);
  let generated: T;
  try {
    generated = await generate(aiRoute);
  } catch (error) {
    console.warn(`[WARN][NAGI][AI_HYBRID] Gemini で書けなかったのでローカルで作り直す: ${label}`);
    await hybrid.onFailure(error);
    return generate(hybrid.fallback);
  }
  hybrid.onSuccess();
  return generated;
}

function replyLanguage(langs: unknown) {
  const value = Array.isArray(langs) ? String(langs[0] ?? "") : "";
  const code = value.split("-")[0]?.toLowerCase();
  return (
    NAGI_LANGUAGES.find((language) => language.code === code) ?? {
      code: "en",
      name: "English",
    }
  );
}

/**
 * 会話モード。Bluesky の ConversationFeature と同じく conv_history を記憶として
 * 引き回し、生成後に更新する。スコアは付けない（肯定ポストとして扱わない）。
 */
async function generateConversationReply(
  job: any,
  context: NagiReplyContext,
  langStr: string,
  beforeRequest: (() => Promise<void>) | undefined,
  aiRoute: NagiAiRouteDetails,
  replyLength: ReplyLength,
) {
  const did = job.authorDid;
  const userText = context.posts[0] ?? "";
  const history = await buildNagiConversationHistory(job);

  let truncated = false;
  const result = await conversation(
    {
      follower: context.follower,
      preferredName: context.preferredName,
      posts: [userText],
      image: context.image,
      embed: context.embed,
      receivedNagiReaction: context.receivedNagiReaction,
      history,
      isSubscriber: true,
      urlContextEnabled: context.urlContextEnabled,
      // botMemoryResearchWorker が先に調べておいた事実。同期パスでは検索しないので、
      // 鮮度が要る話題の根拠になるのはここに載っている分だけ。
      researchMemory: context.researchMemory,
      // 触れてよいかは検索側が判断済み。無ければプロンプトに行ごと出ない。
      notableMemory: context.notableMemory,
      followUp: context.followUp,
      botContext: await getBotContext(),
      langStr,
      replyLength,
    } as any,
    // 肯定返信と同じく、再試行ラダーが選んだモデル/tierを明示する。
    // 渡さないと BSKY_CONVERSATION のルートに落ち、ワーカーのログと実態がずれる。
    {
      beforeRequest,
      model: aiRoute.model,
      serviceTier: aiRoute.serviceTier,
      ...routeProviderOptions(aiRoute),
      onUsage: (usage) => {
        truncated = usage.truncated === true;
        logReplyUsage(did, "conversation", usage, { historyTurns: history.length });
      },
    },
  );
  const generatedComment = result.text_bot ?? "";
  const newHistory: ConversationTurn[] = result.new_history ?? [];
  assertUsableReply(generatedComment, context.preferredName || context.follower.displayName, {
    truncated,
  });
  // 会話の記憶にも、実際に送った（切った後の）本文を残す。
  const comment = limitReplyLength(generatedComment, replyLength);
  if (comment !== generatedComment) {
    for (let i = newHistory.length - 1; i >= 0; i--) {
      if (newHistory[i].role !== "model") continue;
      newHistory[i] = { role: "model", parts: [{ text: comment }] };
      break;
    }
  }

  // 最後の user ターンをプロンプト全文から純粋な入力テキストのみに置換する。
  for (let i = newHistory.length - 1; i >= 0; i--) {
    if (newHistory[i].role !== "user") continue;
    newHistory[i] = { role: "user", parts: [{ text: userText }] };
    break;
  }

  // 会話記録に inlineData（画像）が含まれると巨大すぎるので削除しておく。
  for (const content of newHistory) {
    if (!content.parts) continue;
    content.parts = content.parts.filter(
      (part: any) => !("inlineData" in part),
    );
  }

  // Nagi 限定ユーザには followers 行が無いことがある。ensureFollower は
  // 新規行で follow 統計を加算してしまうため、素の upsert を使う。
  await MemoryService.upsertFollowerInteraction(did);
  await MemoryService.updateFollower(did, "conv_history", newHistory);
  await MemoryService.updateFollower(did, "last_conv_at", new Date());
  await MemoryService.logUsage("conversation", did);
  console.log(`[INFO][NAGI][${did}] send conversation-result`);

  return { comment, score: undefined };
}

/**
 * 3行日記（AppView / Jetstream が投稿形へ射影したもの）の各行。日記でなければ undefined。
 * 通常の投稿レコードに trilines を書き込まれても日記扱いしないよう、URI のコレクションで確かめる。
 */
export function trilinesDiaryLines(sourceUri: string, record: any): string[] | undefined {
  if (sourceUri.split("/")[3] !== TRILINES.diary) return undefined;
  const lines = record?.trilines?.lines;
  if (!Array.isArray(lines)) return undefined;
  const texts = lines.flatMap((line: any) =>
    typeof line?.text === "string" && line.text.trim() ? [line.text] : [],
  );
  return texts.length ? texts : undefined;
}

export async function createNagiReply(
  job: any,
  options: {
    mode: NagiReplyMode;
    beforeGeminiRequest?: () => Promise<void>;
    aiRoute?: NagiAiRouteDetails;
    /**
     * 生成せず、この本文で返信する。お絵描きの依頼（nagiDrawing.ts）に使う。
     * 依頼に AI の返信を返すと「絵は描けないよ」のように、この後に届く絵と食い違うことがある。
     */
    presetComment?: string;
    /** Nagi への初投稿（nagiWelcome.ts）。返信のあとへお礼のひと言を足す。 */
    welcome?: boolean;
    /**
     * 先に組み立て始めた AI 返信のコンテキスト。ワーカーがリアクションの完了を待つ間に
     * buildNagiReplyContext を走らせておき、ここで受け取る（NagiReplyWorker）。
     * 省けばここで組み立てる。mode が "ai" のときしか使わない。
     */
    context?: Promise<NagiReplyContext>;
    /** aiRoute が Gemini（ハイブリッド）のときのローカルへの戻し方。 */
    hybrid?: NagiHybridGeneration;
  },
) {
  const record: any = job.recordJson;
  const language = replyLanguage(record.langs);
  // こっそりは URI から書き手を辿れないので、親の did を DB で引く版を使う。
  const conversationMode = isAppviewOwnedUri(job.sourceUri)
    ? await isKossoriReplyToBot(record, process.env.NAGI_BOT_DID!)
    : isReplyToBot(record, process.env.NAGI_BOT_DID!);
  let generated: { comment: string; score?: number };
  let replyAuthorHandle: string | undefined;
  /** 返信で呼びかけた名前。ようこそのひと言でも同じ名前で呼ぶ。 */
  let replyName: string | undefined;

  if (options.presetComment !== undefined) {
    generated = { comment: options.presetComment };
  } else if (options.mode === "template") {
    const [author, preferredName] = await Promise.all([
      loadNagiReplyAuthor(job.authorDid),
      loadPreferredName(job.authorDid),
    ]);
    replyAuthorHandle = author.view.handle;
    replyName = preferredName || author.view.displayName;
    generated = {
      comment: await createPredefinedReply(
        {
          text: typeof record.text === "string" ? record.text : "",
          languageName: language.name,
          // 定型文は ${name} を機械置換するだけなので、AI 生成側と同じ呼び名を渡せば揃う。
          displayName: preferredName || author.view.displayName,
        },
        { surface: "nagi" },
      ),
    };
  } else {
    const context = await (options.context ?? buildNagiReplyContext(job));
    replyAuthorHandle = context.follower.handle;
    replyName = context.preferredName || context.follower.displayName;
    const aiRoute = options.aiRoute ?? nagiAiRouteForAttempt(1);
    const diaryLines = trilinesDiaryLines(job.sourceUri, record);
    // 日記の返事は各行に触れる形が決まっているので、長さの設定を効かせない（PROFILE-02）。
    const replyLength = diaryLines ? undefined : await loadNagiReplyLength(job.authorDid);
    console.log("[INFO][NAGI] Gemini reply context:", {
      ...context.diagnostics,
      mode: conversationMode ? "conversation" : "affirmative",
    });
    const generateWith = async (
      route: NagiAiRouteDetails,
    ): Promise<{ comment: string; score?: number }> => {
      if (conversationMode) {
        return generateConversationReply(
          job,
          context,
          language.name,
          options.beforeGeminiRequest,
          route,
          replyLength ?? "normal",
        );
      }
      let affirmativeTruncated = false;
      const affirmative = await generateAffirmativeWord(
        {
          follower: context.follower,
          preferredName: context.preferredName,
          posts: context.posts,
          image: context.image,
          embed: context.embed,
          receivedNagiReaction: context.receivedNagiReaction,
          followersFriend: context.followersFriend,
          isSubscriber: context.isSubscriber,
          urlContextEnabled: context.urlContextEnabled,
          researchMemory: context.researchMemory,
          researchCards: context.researchCards,
          persistLiveResearch: context.persistLiveResearch,
          // 触れてよいかは検索側が判断済み。無ければプロンプトに節ごと出ない。
          notableMemory: context.notableMemory,
          followUp: context.followUp,
          // 3行日記なら、日記を書いたこと自体と各行の両方を肯定させる。
          trilinesDiary: diaryLines,
          replyLength,
          botContext: await getBotContext(),
          langStr: language.name,
        } as any,
        {
          beforeRequest: options.beforeGeminiRequest,
          model: route.model,
          serviceTier: route.serviceTier,
          ...routeProviderOptions(route),
          onUsage: (usage) => {
            affirmativeTruncated = usage.truncated === true;
            logReplyUsage(job.authorDid, "affirmative", usage);
          },
        },
      );
      // 検査も生成の一部として扱う。Gemini の出力が使えなければ、ローカルで作り直す側へ回る。
      assertUsableReply(
        affirmative.comment,
        context.preferredName || context.follower.displayName,
        { truncated: affirmativeTruncated },
      );
      return { ...affirmative, comment: limitReplyLength(affirmative.comment, replyLength) };
    };

    generated = await generateWithHybridFallback(aiRoute, options.hybrid, generateWith, job.sourceUri);
  }

  // 生成文の検査（assertUsableReply）は済ませてから足す。会話履歴には足す前の本文が残る。
  if (options.welcome) {
    if (replyName === undefined) {
      // お絵描き依頼の返事など、名前を引かずに本文が決まった経路。
      const [author, preferredName] = await Promise.all([
        loadNagiReplyAuthor(job.authorDid),
        loadPreferredName(job.authorDid),
      ]);
      replyAuthorHandle ??= author.view.handle;
      replyName = preferredName || author.view.displayName;
    }
    const line = await createNagiWelcomeLine({
      // 表示名が無い相手は handle で呼ぶ（返信本文と同じ）。
      name: replyName || replyAuthorHandle || "",
      langCode: language.code,
      langName: language.name,
      reply: generated.comment,
    });
    generated = { ...generated, comment: appendNagiWelcome(generated.comment, line) };
  }

  const sourceRkey = job.sourceUri.split("/").at(-1)!;
  const root = record.reply?.root ?? {
    uri: job.sourceUri,
    cid: job.sourceCid,
  };

  const replyRef = {
    root,
    parent: {
      uri: job.sourceUri,
      cid: job.sourceCid,
    },
  };

  // こっそりスレッドの返信だけは PDS へ書かない。書くと返信本文が botたんの公開
  // リポジトリから誰でも読めてしまい、親のこっそり投稿を隠した意味が無くなる。
  // rkey は PDS 側の putRecord と同じくソース由来で決め打ちし、ジョブのリトライで
  // 二重投稿にならないようにする（親と同じ authority なので接尾辞で衝突を避ける）。
  if (isAppviewOwnedUri(job.sourceUri)) {
    const facets = await resolveNagiBluemojiFacets(
      generated.comment,
      Array.isArray(record.facets) ? record.facets : undefined,
    );
    const created = await createKossoriReply({
      text: generated.comment,
      ...(facets.length ? { facets } : {}),
      langs: [language.code],
      reply: replyRef,
      rkey: `${sourceRkey}-bot`,
    });
    return {
      uri: created.uri,
      score:
        generated.score === undefined
          ? undefined
          : Math.max(0, Math.min(100, Math.round(generated.score))),
    };
  }

  const response = await publishNagiPost({
    text: generated.comment,
    sourceFacets: Array.isArray(record.facets) ? record.facets : undefined,
    // displayName が未設定の相手は handle で呼ぶが、ドメイン風の文字列として
    // RichText が外部URLへ自動変換しないよう、返信相手のhandleだけを保護する。
    autoLinkExclusions: replyAuthorHandle ? [replyAuthorHandle] : [],
    label: "NAGI_REPLY",
    rkey: sourceRkey,
    langs: [language.code],
    // 所属チャンネルもこっそりと同じくスレッドルートだけが所有する。返信レコードへは
    // 複製せず、AppView が reply.root から channel_uri を解決して CH TL に並べる
    // （複製すると、返信単位で所属や公開範囲を持てるように見えてしまう）。
    reply: replyRef,
  });

  return {
    uri: response.uri,
    // お絵描きの贈り物をこの返信にぶら下げるために使う（こっそりには贈らないので上の経路は持たない）。
    cid: response.cid,
    // 会話ターンはスコアを持たない = 肯定ポストとして扱わない。
    score:
      generated.score === undefined
        ? undefined
        : Math.max(0, Math.min(100, Math.round(generated.score))),
  };
}
