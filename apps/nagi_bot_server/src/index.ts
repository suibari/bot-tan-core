import { startBotJetstream } from "@bsky-affirmative-bot/bot-runtime";
import {
  initializeDatabases,
  reportHealthFailure,
  reportHeartbeat,
} from "@bsky-affirmative-bot/clients";
import { isActivityAnalysisPaused } from "@bsky-affirmative-bot/database";
import { NAGI, STANDARD_SITE_DOCUMENT, TRILINES } from "@bsky-affirmative-bot/nagi-lexicon";
import { initAgent } from "./agent.js";
import {
  assertNagiBotIdentity,
  syncNagiBotProfile,
} from "./NagiBotProfileFeature.js";
import { onNagiPost } from "./NagiReplyFeature.js";
import { startNagiReplyWorker } from "./NagiReplyWorker.js";
import { startNagiAnalysisWorker } from "./NagiAnalysisWorker.js";
import { startNagiCardCommentWorker } from "./NagiCardCommentWorker.js";
import { processNagiZenkatsuJob, startNagiZenkatsuWorker } from "./NagiZenkatsuWorker.js";
import { startNagiZenkatsuAwardWorker } from "./NagiZenkatsuAwardWorker.js";
import { startNagiAdventWorker } from "./NagiAdventWorker.js";
import { startNagiChronicleWorker } from "./NagiChronicleWorker.js";
import { processOmikujiComment, startNagiOmikujiWorker, startNagiWrappedWorker } from "./NagiSeasonalWorker.js";
import { startNagiPostMoodWorker } from "./NagiPostMoodWorker.js";
import { processChronicleMonth, processChronicleWeek } from "./NagiChronicleFeature.js";
import { chronicleWeekStart, isChronicleDate } from "./chronicleWeek.js";
import { notifyChronicleUpdated } from "./appviewInternal.js";
import { startNagiThemeWorker } from "./NagiThemeWorker.js";
import { startNewsInterestWorker } from "./NewsInterestWorker.js";
import { enqueueAnalysis, runNagiAnalysis } from "./NagiAnalysisFeature.js";
import express from "express";
import {
  SCHEDULED_POST_BODY_LIMIT_BYTES,
  type ScheduledPostRequest,
} from "@bsky-affirmative-bot/clients";
import { publishScheduledPost } from "./ScheduledPostFeature.js";
import {
  processNagiDiary,
  purgeNagiDiaries,
  scheduleAllNagiDiaries,
} from "./NagiDiaryFeature.js";
import { publishNews } from "./NagiNewsFeature.js";
import { schedulePositiveNewsUpdates } from "./positiveNewsUpdater.js";
import { scheduleUserNewsReviews } from "./userNewsReviewWorker.js";
import { logAiRouteTable } from "@bsky-affirmative-bot/shared-configs";
import { startGuestAffirmationWorker } from "./GuestAffirmationWorker.js";
import { startNagiRadioWorker } from "./NagiRadioWorker.js";
import { guestOmikujiComments, parseGuestOmikujiRequest } from "./guestOmikuji.js";
import { WrappedPreviewClosedError, requestWrappedPreview } from "./wrappedPreviewCache.js";

/**
 * 開発環境かどうか。DEV 系のフラグを増やさないための単一の判定。
 * 未設定・未知の値はすべて「開発ではない」に倒す（nagi_appview の config.dev と同じ規則）。
 */
const isDev = process.env.NODE_ENV === "development";

async function start() {
  // どの機能がどのモデル/tierで動いているかを起動時に1回だけ出す。
  logAiRouteTable({ prefixes: ["COMMON_", "NAGI_", "NEWS_", "OLLAMA_"] });
  await initializeDatabases();
  await initAgent();

  assertNagiBotIdentity();
  await syncNagiBotProfile().catch((error) => {
    console.error("[ERROR][NAGI] Failed to sync Bot profile:", error);
  });

  startBotJetstream({
    endpoint: process.env.URL_JETSTREAM,
    // 3行日記も AppView の取り込みと同じく返信ジョブの対象（判定は decideNagiReplyJob）。
    wantedCollections: [NAGI.post, STANDARD_SITE_DOCUMENT, TRILINES.diary],
    onCreate: {
      [NAGI.post]: onNagiPost,
      [STANDARD_SITE_DOCUMENT]: onNagiPost,
      [TRILINES.diary]: onNagiPost,
    },
    onHealth: (event) => {
      const report = event.ok
        ? reportHeartbeat("jetstream-nagi", event.detail)
        : reportHealthFailure("jetstream-nagi", event.error);
      report.catch((e) =>
        console.error("[ERROR][NAGI] Failed to report Jetstream health:", e),
      );
    },
  });
  // このプロセス自体の死活。bot-tan.com のダッシュボードが「botたんサーバー」
  // タイルの内訳として読む。
  const nagiBotHeartbeat = setInterval(() => {
    reportHeartbeat("nagi-bot").catch((e) =>
      console.error("[ERROR][NAGI] Failed to report heartbeat:", e),
    );
  }, 30_000);
  nagiBotHeartbeat.unref();
  reportHeartbeat("nagi-bot").catch(() => {});

  startNagiReplyWorker();
  startNagiRadioWorker();
  // DIDを持たない初回利用者向け。公開投稿は作らず、期限付きジョブから返信文だけを返す。
  startGuestAffirmationWorker();
  // 自動分析（プロフィールの「botたんのひとこと」）ワーカー。エンキューは AppView ingest が担う。
  startNagiAnalysisWorker();
  // 全肯定カードを引いたときの吹き出しコメント。エンキューは AppView の drawCard が担う。
  startNagiCardCommentWorker();
  // ゼンカツ！の総評。エンキューは AppView が提出レコードを索引した時点で行う。
  startNagiZenkatsuWorker();
  // 前日ぶんのトロフィー確定。JST 4:00 で日付が変わったぶんから順に処理する。
  startNagiZenkatsuAwardWorker();
  startNagiChronicleWorker();
  // アドベントカレンダー（12/1〜25）。公開（JST 0:00）の1時間前に、その日のカードを選ぶ。
  startNagiAdventWorker();
  // ふりかえりの集計と総評、初凪のおみくじの解説。
  startNagiWrappedWorker();
  startNagiOmikujiWorker();
  // 日記の感情グラフ。投稿ごとの気分を採点する（過去分のバックフィルも兼ねる）。
  startNagiPostMoodWorker();
  // 動的枠の「おすすめの理由」を先に計算しておく（リクエスト経路でLLMを呼ばないため）。
  startNagiThemeWorker();

  // ニュースフィードの取得・公開とユーザー追加ニュースの審査は、
  // Nagiへの投稿を所有するこのサーバーで完結させる。
  // 取得クエリを寄せる関心ジャンルは、bot_memory の印象語から日次で作り直す。
  startNewsInterestWorker();
  schedulePositiveNewsUpdates();
  scheduleUserNewsReviews();

  scheduleAllNagiDiaries().catch((error) => {
    console.error("[ERROR][NAGI] Failed to schedule diaries:", error);
  });

  const app = express();
  app.post(
    "/posts/scheduled",
    express.json({ limit: SCHEDULED_POST_BODY_LIMIT_BYTES }),
    async (req, res) => {
      try {
        const request = req.body as ScheduledPostRequest;
        if (!(["morning", "whimsical", "good-night", "monologue"] as const).includes(request?.kind) || typeof request.text !== "string" || !request.text.trim()) {
          res.status(400).json({ error: "kind and text are required" });
          return;
        }
        // 対訳は付いていれば使う程度のものなので、壊れた要素は落として投稿自体は通す。
        const translations = Array.isArray(request.translations)
          ? request.translations.filter(
              (entry): entry is { lang: string; text: string } =>
                typeof entry?.lang === "string" &&
                typeof entry?.text === "string" &&
                entry.text.trim().length > 0,
            )
          : [];
        res.status(200).json(await publishScheduledPost({
          ...request,
          ...(translations.length ? { translations } : {}),
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(500).json({ error: message });
      }
    },
  );
  // 画像を受け取る予約投稿以外は、Express 既定の小さい上限を維持する。
  app.use(express.json());
  // AppView が索引をコミットした直後に呼ぶ。生成完了をHTTP応答で待たせない。
  app.post("/zenkatsu/run", (req, res) => {
    const uri = req.body?.submissionUri;
    if (typeof uri !== "string" || !/^at:\/\/did:[^/]+\/com\.suibari\.nagi\.zenkatsu\/[^/]+$/.test(uri)) {
      res.status(400).json({ error: "submissionUri is required" });
      return;
    }
    void processNagiZenkatsuJob(uri).catch(console.error);
    res.status(202).json({ ok: true });
  });
  // AppView がおみくじを引いた直後に呼ぶ。生成完了を HTTP 応答で待たせない。
  app.post("/omikuji/run", (req, res) => {
    const did = req.body?.did;
    const year = req.body?.year;
    if (typeof did !== "string" || !did.startsWith("did:") || !Number.isInteger(year)) {
      res.status(400).json({ error: "did and year are required" });
      return;
    }
    void processOmikujiComment({ did, year }).catch(console.error);
    res.status(202).json({ ok: true });
  });
  // ゲストのおみくじの解説。状態を返すだけで、生成は待たせない。結果はメモリにだけ置く（guestOmikuji.ts）。
  app.post("/omikuji/guest", (req, res) => {
    const request = parseGuestOmikujiRequest(req.body);
    if (!request) {
      res.status(400).json({ error: "key, title and items are required" });
      return;
    }
    res.status(200).json(guestOmikujiComments.request(request.key, request.input, request.mayStart));
  });
  // 運営者のふりかえりの公開前プレビュー（docs/seasonal-preview.md）。運営者の判定は AppView が済ませてから呼ぶ。
  // 生成は待たずに状態を返す。結果はこのプロセスのメモリにだけ置き、何も書かない（wrappedPreviewCache.ts）。
  app.post("/wrapped/preview", async (req, res) => {
    const did = req.body?.did;
    const year = req.body?.year;
    if (typeof did !== "string" || !did.startsWith("did:") || !Number.isInteger(year)) {
      res.status(400).json({ error: "did and year are required" });
      return;
    }
    try {
      res.status(200).json(await requestWrappedPreview({ did, year, refresh: req.body?.refresh === true }));
    } catch (error) {
      if (error instanceof WrappedPreviewClosedError) {
        res.status(409).json({ error: error.reason });
        return;
      }
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.post("/news", async (req, res) => {
    try {
      const value = req.body;
      if (typeof value?.articleId !== "string" || typeof value?.url !== "string" || typeof value?.titleJa !== "string") {
        res.status(400).json({ error: "articleId, url and titleJa are required" });
        return;
      }
      res.status(200).json(await publishNews({
        articleId: value.articleId, url: value.url, titleJa: value.titleJa,
        sourceName: typeof value.sourceName === "string" ? value.sourceName : undefined,
        sourceUrl: typeof value.sourceUrl === "string" ? value.sourceUrl : undefined,
        publishedAt: typeof value.publishedAt === "string" ? value.publishedAt : undefined,
        langs: ["ja"], createdAt: typeof value.createdAt === "string" ? value.createdAt : new Date().toISOString(),
      }));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // 22時を待たずに日記を書かせる（動作確認・手動リカバリ用）。
  app.post("/diaries/run", async (req, res) => {
    try {
      const did = String(req.body?.did ?? "");
      if (!did.startsWith("did:")) {
        res.status(400).json({ error: "did is required" });
        return;
      }
      await processNagiDiary(did);
      res.status(200).json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // 月／週が閉じるのを待たずに年表を作る（動作確認・手動リカバリ・バックフィルの検証用）。
  // {did, month: "YYYY-MM"} は月次、{did, week: "YYYY-MM-DD"（月曜）} は週次。
  // 週次は新しい節目が載れば本人に通知も出す（ワーカーと同じ）。
  // **in-flight ガードは付けない。** 呼ぶのは人の手だけなので並列は暴れないし、
  // ここで弾くと待っている本人の結果が次の tick まで遅れる（AGENTS.md）。
  app.post("/chronicle/run", async (req, res) => {
    try {
      const did = String(req.body?.did ?? "");
      const month = String(req.body?.month ?? "");
      const week = String(req.body?.week ?? "");
      if (!did.startsWith("did:")) {
        res.status(400).json({ error: "did is required" });
        return;
      }
      if (await isActivityAnalysisPaused(did)) {
        res.status(409).json({ error: "activity analysis is paused" });
        return;
      }
      if (week) {
        if (!isChronicleDate(week) || chronicleWeekStart(week) !== week) {
          res.status(400).json({ error: "week must be a Monday YYYY-MM-DD" });
          return;
        }
        const result = await processChronicleWeek(did, week);
        if (result.written > 0 && result.changed) {
          await notifyChronicleUpdated(did, week);
        }
        res.status(200).json(result);
        return;
      }
      if (!/^\d{4}-\d{2}$/.test(month)) {
        res.status(400).json({ error: "month must be YYYY-MM" });
        return;
      }
      res.status(200).json(await processChronicleMonth(did, month));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // 100投稿・初回登録を待たずに分析をキューする（動作確認・手動リカバリ用）。
  //
  // force / sync は名刺デザインを詰めるための開発用で、NODE_ENV=development の
  // ときだけ受け付ける（専用の環境変数は増やさない）。フラグ無しの素の呼び出しは
  // 従来どおり本番でも手動リカバリに使える。
  app.post("/analysis/run", async (req, res) => {
    try {
      const did = String(req.body?.did ?? "");
      const source = String(req.body?.source ?? "");
      if (!did.startsWith("did:")) {
        res.status(400).json({ error: "did is required" });
        return;
      }
      if (source !== "bluesky" && source !== "nagi") {
        res.status(400).json({ error: "source must be 'bluesky' or 'nagi'" });
        return;
      }
      const postCountAt =
        typeof req.body?.postCountAt === "number"
          ? req.body.postCountAt
          : undefined;
      const force = req.body?.force === true;
      const sync = req.body?.sync === true;
      if ((force || sync) && !isDev) {
        res.status(403).json({
          error: "force and sync require NODE_ENV=development",
        });
        return;
      }
      if (sync) {
        // キューを介さず直接実行し、生成物をそのまま返す。ワーカーの10秒待ちが無く、
        // 投稿0件のスキップも呼び出し側から見えるようになる。
        const result = await runNagiAnalysis({
          did,
          source,
          postCountAt: postCountAt ?? null,
        });
        res.status(200).json(result);
        return;
      }
      await enqueueAnalysis({ did, source, postCountAt, force });
      res.status(200).json({ ok: true });
    } catch (error) {
      res
        .status(500)
        .json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  // データ削除時に bot リポジトリから当該ユーザーの日記を消す。
  app.post("/diaries/purge", async (req, res) => {
    try {
      const did = String(req.body?.did ?? "");
      if (!did.startsWith("did:")) {
        res.status(400).json({ error: "did is required" });
        return;
      }
      res.status(200).json({ deleted: await purgeNagiDiaries(did) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  const port = Number(process.env.NAGI_BOT_SERVER_PORT || 3003);
  // サービス間通信専用のエンドポイントのため、他ホストから到達できないよう
  // loopback にバインドする。
  app.listen(port, "127.0.0.1", () =>
    console.log(`[INFO][NAGI] HTTP server listening on 127.0.0.1:${port}.`),
  );

  console.log("[INFO][NAGI] Nagi Bot Server started.");
}

start().catch((error) => {
  console.error("[CRITICAL][NAGI] Bot startup failed:", error);
  process.exit(1);
});
