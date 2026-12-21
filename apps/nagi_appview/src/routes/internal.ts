import { Router } from "express";
import { cidForCbor } from "@atproto/common";
import { db, nagiNotifications } from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_NAME_RE,
  NAGI,
  NAGI_INGEST_COLLECTIONS,
  appviewRecordUri,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { isAdventCardDay } from "@bsky-affirmative-bot/shared-configs";
import { config } from "../config.js";
import { applyMutation } from "../ingest/applyMutation.js";
import { botWriteWatch } from "../ingest/botWriteWatch.js";
import {
  ensurePdsRecord,
  isReconcilableCollection,
} from "../ingest/reconcileRepo.js";
import { parseRecordUri } from "../ingest/recordUri.js";
import { createKossoriPost } from "../queries/kossoriPosts.js";
import { overrideModerationDecision } from "../services/moderation/override.js";
import {
  parseOperatorActionInput,
  recordOperatorAction,
  revertOperatorAction,
} from "../queries/reportActions.js";
import { countEmojisByAuthor } from "../services/emoji.js";
import {
  applyExplanationAction,
  parseExplanationActionInput,
} from "../services/emojiExplanationActions.js";
import { previousDescription } from "../services/emojiExplanationReview.js";
import { dispatchPush } from "../services/pushDispatch.js";
import { resolveEmojiAliases } from "../services/emoji.js";
import {
  isNagiPostUri,
  normalizeSeedEntries,
  seedAuthoredTranslations,
} from "../services/translation.js";

/**
 * サービス間通信専用のルーター。ユーザー向け XRPC とは違い service auth を持たない。
 *
 * 認可は「127.0.0.1 にしか束縛しない」ことだけで担保する（index.ts で公開ポートとは
 * 別のリスナーに載せる）。nagi_bot_server の内部 HTTP と同じやり方で、共有シークレットを
 * 環境変数で配るより OS に閉じてもらうほうが確実だし、覚える設定も増えない。
 *
 * ⚠ このルーターを公開リスナー側に mount してはいけない。認可が消える。
 */
export const internal = Router();

/** botたんの生成文に含まれる Bluemoji エイリアスを投稿前に一括解決する。 */
internal.post("/emoji/resolve-aliases", async (req, res, next) => {
  try {
    const aliases = req.body?.aliases;
    if (
      !Array.isArray(aliases) ||
      aliases.length > 100 ||
      aliases.some(
        (alias) =>
          !alias ||
          typeof alias !== "object" ||
          typeof alias.name !== "string" ||
          !BLUEMOJI_NAME_RE.test(alias.name) ||
          (alias.preferredUri !== undefined &&
            (typeof alias.preferredUri !== "string" ||
              !alias.preferredUri.startsWith("at://"))),
      )
    ) {
      res.status(400).json({ error: "aliases must be valid Bluemoji names" });
      return;
    }
    res.status(200).json({ aliases: await resolveEmojiAliases(aliases) });
  } catch (e) {
    next(e);
  }
});

/**
 * 運用者によるモデレーション判定の上書き。discord_bot が解除ボタンの押下を受けて叩く。
 * 押した人の権限確認は discord_bot 側（ロール）で済ませてある。cid は通知を出した時点の
 * もので、今の判定と違えば stale を返して何もしない。
 */
internal.post("/moderation/override", async (req, res, next) => {
  try {
    const uri = req.body?.uri;
    const cid = req.body?.cid;
    const action = req.body?.action;
    const actor = req.body?.actor;
    if (
      typeof uri !== "string" ||
      !uri.startsWith("at://") ||
      typeof cid !== "string" ||
      !cid ||
      action !== "allow" ||
      typeof actor !== "string" ||
      !actor
    ) {
      res
        .status(400)
        .json({ error: "uri, cid, action=allow and actor are required" });
      return;
    }
    const result = await overrideModerationDecision({
      uri,
      cid,
      action,
      actor,
    });
    console.warn(
      `[moderation] override ${action} by ${actor}: ${uri} -> ${result.status}`,
    );
    res.status(result.status === "not-found" ? 404 : 200).json(result);
  } catch (e) {
    next(e);
  }
});

/**
 * 運営の全体措置（API-19・API-20）。discord_bot が通報通知のボタンの押下を受けて叩く。
 * 押した人の権限確認は discord_bot 側（ロール）で済ませてある。revert: true で元に戻す。
 */
internal.post("/moderation/report-action", async (req, res, next) => {
  try {
    const input = parseOperatorActionInput(req.body);
    if (req.body?.revert === true) {
      const reverted = await revertOperatorAction(input.targetType, input.targetKey);
      console.warn(
        `[moderation] report-action revert by ${input.actor}: ${input.targetType} ${input.targetKey} -> ${reverted}`,
      );
      res.json({ status: reverted ? "reverted" : "absent" });
      return;
    }
    await recordOperatorAction(input);
    console.warn(
      `[moderation] report-action ${input.action} by ${input.actor}: ${input.targetType} ${input.targetKey}`,
    );
    res.json({ status: "applied" });
  } catch (e) {
    next(e);
  }
});

/**
 * 絵文字の解説の確認・報告の処理（nagi_client #480）。discord_bot が通知のボタン・入力欄を受けて叩く。
 * 押した人の権限確認は discord_bot 側（ロール）で済ませてある。作り直しは記録するだけで、
 * 書き直すのは EmojiExplainWorker。
 */
internal.post("/emoji-explanations/action", async (req, res, next) => {
  try {
    const input = parseExplanationActionInput(req.body);
    const status = await applyExplanationAction(input);
    console.warn(
      `[emoji-explanations] ${input.action}${input.phrase ? " with phrase" : ""}${input.description ? " with description" : ""}${input.hint ? " with hint" : ""} by ${input.actor}: ${input.uri} -> ${status}`,
    );
    res.json({ status });
  } catch (e) {
    next(e);
  }
});

/** 作り直しの入力欄の初期値にする、運営が前回書いた描写（通知には「あり」とだけ載せる）。 */
internal.get("/emoji-explanations/description", async (req, res, next) => {
  try {
    const description = await previousDescription(String(req.query.uri ?? ""), String(req.query.cid ?? ""));
    res.json(description ? { description } : {});
  } catch (e) {
    next(e);
  }
});

/** 作者単位の除外の確認に出す、その人の取り込み済みの絵文字の数（API-20）。 */
internal.get("/moderation/emoji-author", async (req, res, next) => {
  try {
    const did = String(req.query.did ?? "");
    if (!/^did:[a-z]+:\S+$/.test(did)) {
      res.status(400).json({ error: "did is required" });
      return;
    }
    res.json({ count: await countEmojisByAuthor(did) });
  } catch (e) {
    next(e);
  }
});

/**
 * 自動分析（名刺）の更新通知を作る。
 *
 * 他の通知はすべて Jetstream ingest が作るが、分析結果は PDS レコードではなく AppView の
 * Postgres にしか無いので ingest イベントが発生しない。生成側（nagi_bot_server）から
 * ここを叩いてもらうことで、通知行の挿入と Web Push の送出は AppView が持ち続ける。
 */
internal.post("/notifications/analysis", async (req, res, next) => {
  try {
    const did = String(req.body?.did ?? "");
    const updatedAt = String(req.body?.updatedAt ?? "");
    if (!did.startsWith("did:")) {
      res.status(400).json({ error: "did is required" });
      return;
    }
    if (!updatedAt || Number.isNaN(Date.parse(updatedAt))) {
      res.status(400).json({ error: "updatedAt must be an ISO timestamp" });
      return;
    }

    // reasonUri に updatedAt を含めることで、(recipientDid, reasonUri) の unique index が
    // そのまま「同じ分析では通知を増やさない」冪等性になる。分析が再実行されれば
    // updatedAt が変わるので新しい通知が1件出る。
    const inserted = await db
      .insert(nagiNotifications)
      .values({
        recipientDid: did,
        type: "analysis",
        actorDid: config.botDid,
        subjectUri: `at://${did}`,
        reasonUri: `at://${did}/analysis/${updatedAt}`,
      })
      .onConflictDoNothing()
      .returning({ id: nagiNotifications.id });

    if (!inserted.length) {
      res.status(200).json({ created: false });
      return;
    }

    // ingest 側と同じく fire-and-forget。プッシュの失敗で通知そのものを取り消さない。
    void dispatchPush({
      recipientDid: did,
      type: "analysis",
      actorDid: config.botDid,
      notificationId: inserted[0].id,
    });

    res.status(200).json({ created: true, notificationId: inserted[0].id });
  } catch (e) {
    next(e);
  }
});

/**
 * 新しく始めた人の最初の気持ちが感情グラフに載ったことの通知を作る（analysis と同じ形）。
 *
 * 採点は nagi_bot_server の採点ワーカーが非同期に行うので、そちらが最初の採点を書いた後に叩く。
 * reasonUri を1人1つに固定するので、採点のやり直しやワーカーの再送で二通目は届かない。
 */
internal.post("/notifications/mood", async (req, res, next) => {
  try {
    const did = String(req.body?.did ?? "");
    if (!did.startsWith("did:")) {
      res.status(400).json({ error: "did is required" });
      return;
    }

    const inserted = await db
      .insert(nagiNotifications)
      .values({
        recipientDid: did,
        type: "mood",
        actorDid: config.botDid,
        subjectUri: `at://${did}`,
        reasonUri: `at://${did}/mood/first`,
      })
      .onConflictDoNothing()
      .returning({ id: nagiNotifications.id });

    if (!inserted.length) {
      res.status(200).json({ created: false });
      return;
    }

    void dispatchPush({
      recipientDid: did,
      type: "mood",
      actorDid: config.botDid,
      notificationId: inserted[0].id,
    });

    res.status(200).json({ created: true, notificationId: inserted[0].id });
  } catch (e) {
    next(e);
  }
});

/**
 * 年表に週のトピックが載ったことの通知を作る（analysis と同じ形）。
 *
 * 年表は AppView の Postgres にしか無いので、生成側（nagi_bot_server）が週の確定後に叩く。
 * reasonUri を週の月曜で切るので、遅れて入った日記で同じ週を作り直しても通知は増えない。
 */
/**
 * アドベントカレンダーのカードに選ばれた。選出ワーカーが公開時刻を過ぎてから呼ぶ。
 * reasonUri を (did, 年月日) で決めるので、再送しても1通にまとまる。
 */
internal.post("/notifications/advent", async (req, res, next) => {
  try {
    const did = String(req.body?.did ?? "");
    const year = Number(req.body?.year);
    const day = Number(req.body?.day);
    if (!did.startsWith("did:")) {
      res.status(400).json({ error: "did is required" });
      return;
    }
    if (!Number.isInteger(year) || !isAdventCardDay(day)) {
      res.status(400).json({ error: "year and day (1-24) are required" });
      return;
    }
    const date = `${year}-12-${String(day).padStart(2, "0")}`;
    const inserted = await db
      .insert(nagiNotifications)
      .values({
        recipientDid: did,
        type: "advent",
        actorDid: config.botDid,
        subjectUri: `at://${did}`,
        reasonUri: `at://${did}/advent/${date}`,
      })
      .onConflictDoNothing()
      .returning({ id: nagiNotifications.id });

    if (!inserted.length) {
      res.status(200).json({ created: false });
      return;
    }

    void dispatchPush({
      recipientDid: did,
      type: "advent",
      actorDid: config.botDid,
      notificationId: inserted[0].id,
      actionText: String(day),
    });

    res.status(200).json({ created: true, notificationId: inserted[0].id });
  } catch (e) {
    next(e);
  }
});

internal.post("/notifications/chronicle", async (req, res, next) => {
  try {
    const did = String(req.body?.did ?? "");
    const weekStart = String(req.body?.weekStart ?? "");
    if (!did.startsWith("did:")) {
      res.status(400).json({ error: "did is required" });
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
      res.status(400).json({ error: "weekStart must be YYYY-MM-DD" });
      return;
    }

    const inserted = await db
      .insert(nagiNotifications)
      .values({
        recipientDid: did,
        type: "chronicle",
        actorDid: config.botDid,
        subjectUri: `at://${did}`,
        reasonUri: `at://${did}/chronicle/${weekStart}`,
      })
      .onConflictDoNothing()
      .returning({ id: nagiNotifications.id });

    if (!inserted.length) {
      res.status(200).json({ created: false });
      return;
    }

    void dispatchPush({
      recipientDid: did,
      type: "chronicle",
      actorDid: config.botDid,
      notificationId: inserted[0].id,
    });

    res.status(200).json({ created: true, notificationId: inserted[0].id });
  } catch (e) {
    next(e);
  }
});

/**
 * botたん本人が生成した対訳を翻訳キャッシュへ投入する。
 *
 * 定時投稿は Gemini が textJa と textEn を同時に生成しているのに、Nagi へは日本語しか
 * 投げていなかったため、英語圏のユーザーには機械翻訳が表示されていた。投稿と同時に
 * ここへ本物の英文を渡してもらうことで、追加のLLMコストなしで本人の声のまま届く。
 *
 * 投稿レコードがまだ ingest されていなくても投入できる（translations に posts への
 * 外部キーは無い）。むしろ ingest 直後の英訳プリウォームより先に入れたい。
 */
internal.post("/translations", async (req, res, next) => {
  try {
    const uri = req.body?.uri;
    const entries = normalizeSeedEntries(req.body?.translations);
    if (!isNagiPostUri(uri) || !entries.length) {
      res.status(400).json({ error: "uri and translations are required" });
      return;
    }
    res.status(200).json({ seeded: await seedAuthoredTranslations(uri, entries) });
  } catch (e) {
    next(e);
  }
});

/**
 * こっそりスレッドへの botたんの返信。
 *
 * 通常の返信は bot が自分の PDS に書いて firehose 経由で入ってくるが、それだと返信本文が
 * bot の公開リポジトリから誰でも読めてしまう。こっそりスレッドの返信だけはここを通し、
 * 親の投稿と同じく AppView にだけ置く。
 */
internal.post("/kossori-replies", async (req, res, next) => {
  try {
    const reply = req.body?.reply;
    const text = req.body?.text;
    if (
      typeof text !== "string" ||
      typeof reply?.root?.uri !== "string" ||
      typeof reply?.parent?.uri !== "string"
    ) {
      res.status(400).json({ error: "text and reply are required" });
      return;
    }
    const created = await createKossoriPost(config.botDid, {
      text,
      ...(req.body?.facets !== undefined ? { facets: req.body.facets } : {}),
      langs: req.body?.langs,
      createdAt: req.body?.createdAt ?? new Date().toISOString(),
      reply,
      // ジョブのリトライで返信が二重にならないよう、rkey は呼び出し元が決める。
      rkey: typeof req.body?.rkey === "string" ? req.body.rkey : undefined,
    });
    res.status(200).json(created);
  } catch (e) {
    next(e);
  }
});

/**
 * botたんが書く日記。
 *
 * 日記は本人だけが読むもので、PDS に置くと botたんの公開リポジトリから誰でも読めてしまう。
 * そのためすべての日記をここを通して AppView にだけ置く（PDS 由来の日記は取り込まない）。
 * 取り込み・通知・Web Push は applyMutation の日記分岐がそのまま担う。
 */
internal.post("/diaries", async (req, res, next) => {
  try {
    const record = req.body?.record;
    const rkey = req.body?.rkey;
    if (typeof rkey !== "string" || !record || typeof record !== "object") {
      res.status(400).json({ error: "rkey and record are required" });
      return;
    }
    const value = { ...record, $type: NAGI.diary };
    const cid = (await cidForCbor(value)).toString();
    await applyMutation(
      {
        did: config.botDid,
        time_us: Date.now() * 1_000,
        commit: {
          operation: "create",
          collection: NAGI.diary,
          rkey,
          cid,
          record: value,
        },
      },
      { appviewOnly: true, emitPush: true },
    );
    res.status(200).json({ uri: appviewRecordUri(NAGI.diary, rkey), cid });
  } catch (e) {
    next(e);
  }
});

/**
 * botたんが PDS へ書いた直後の取り込み依頼。
 *
 * ユーザーの書き込みはクライアントが ensureRecord で即時反映しているが、botたんの返信は
 * Jetstream 待ちだったため、上流が遅れるとそのまま表示が遅れた（2026-10-01 に約52分）。
 * 同じ ensurePdsRecord で PDS の正本を読み直して取り込む。
 *
 * あわせて、この commit が Jetstream から届くはずだと botWriteWatch に登録する。
 * 届くまでの時間が「接続は生きているのに遅れている」状態の唯一の物差しになる。
 */
internal.post("/bot-records/ensure", async (req, res, next) => {
  try {
    const uri = req.body?.uri;
    const cid = req.body?.cid;
    const parsed = parseRecordUri(uri);
    if (!parsed || typeof cid !== "string" || !cid) {
      res.status(400).json({ error: "uri and cid are required" });
      return;
    }
    if (parsed.did !== config.botDid) {
      res.status(403).json({ error: "only bot records can be ensured here" });
      return;
    }
    if (!isReconcilableCollection(parsed.did, parsed.collection)) {
      res.status(400).json({ error: "collection is not supported" });
      return;
    }
    // 取り込みの成否とは独立に、Jetstream の到着を待つ目印として先に登録する。
    if ((NAGI_INGEST_COLLECTIONS as readonly string[]).includes(parsed.collection))
      botWriteWatch.expect(uri, cid);
    const ensured = await ensurePdsRecord(
      parsed.did,
      parsed.collection,
      parsed.rkey,
    );
    res.status(200).json({
      uri,
      cid: ensured.status === "present" ? ensured.record.cid : cid,
      indexed: true,
    });
  } catch (e) {
    next(e);
  }
});
