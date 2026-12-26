import { deleteHomeDigestData } from "./homeDigest/store.js";
import {
  db,
  botAffirmations,
  botInteraction,
  botLikes,
  botPosts,
  botReplies,
  followers,
  nagiActors,
  nagiActorApps,
  nagiAdventCards,
  nagiAdventJobs,
  nagiAdventOrnaments,
  nagiAdventReadStates,
  nagiAdventRejections,
  nagiBookmarkFolders,
  nagiBookmarkPreferences,
  nagiBookmarks,
  nagiBlueskyMoodImports,
  nagiBlueskyPostMoods,
  nagiBotAutoReactions,
  nagiActorAnalyses,
  nagiActorCardCandidates,
  nagiActivityAnalysisPauses,
  deleteNagiBotFeatureSwitches,
  nagiAnalysisJobs,
  nagiCardCommentJobs,
  nagiCardDraws,
  nagiCardGets,
  nagiRadioShares,
  nagiOmikujiDraws,
  nagiWrappedResults,
  nagiSeasonalReadStates,
  nagiAnnouncementClosures,
  nagiGuestCardDraws,
  nagiCardInstances,
  nagiCardBoardStock,
  nagiCardWants,
  nagiZennyBalances,
  nagiZennyLedger,
  RECEIVED_FROM_ANONYMOUS,
  nagiZenkatsuCards,
  nagiZenkatsuCommentJobs,
  nagiZenkatsuSubmissions,
  nagiChannels,
  nagiChronicleEvents,
  nagiChronicleJobs,
  nagiChronicleWeekJobs,
  nagiDiaries,
  nagiRadioReadStates,
  nagiRadioTracks,
  nagiBotReplyJobs,
  nagiEmojiComments,
  nagiEmojis,
  nagiEmojiFavorites,
  nagiFeedTabs,
  nagiTagFavorites,
  nagiDrafts,
  nagiLanguagePreferences,
  diaryJobs,
  nagiDiaryDayPreferences,
  nagiDiaryDaySchedules,
  nagiModerationPreferences,
  nagiNotificationPreferences,
  nagiPreferredNames,
  nagiPrivateSpaces,
  nagiMutes,
  nagiNotifications,
  nagiReactionNoticeLedger,
  nagiEmojiExplanationReports,
  nagiEmojiExplanationHistory,
  nagiEmojiGenerations,
  nagiNews,
  nagiNewsApprovals,
  nagiNewsReviewJobs,
  nagiPosts,
  nagiPostMoods,
  nagiPostScores,
  nagiProcessedEvents,
  nagiProfiles,
  nagiPrivateListMembers,
  nagiPushSubscriptions,
  nagiReadPositions,
  nagiChronicleReadYears,
  nagiReactions,
  nagiRegistrations,
  nagiTranslations,
} from "@bsky-affirmative-bot/database";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, gt, inArray, like, lte, or, sql } from "drizzle-orm";
import { withDidLock, withPrivateSpaceLock } from "../ingest/didLock.js";
import { forgetSpaceSession } from "../privateSpace/sessions.js";

const NAGI_BOT_SERVER_URL =
  process.env.NAGI_BOT_SERVER_URL || "http://localhost:3003";

/**
 * 日記は今は AppView にしか無いが、移行前に botたんのリポジトリへ書いた日記が残っていれば
 * AppView からは消せないので bot サーバーに依頼する。DB の行を消す前に呼ぶこと（rkey を行から引くため）。
 */
async function purgeDiaryRecords(did: string) {
  try {
    const response = await fetch(`${NAGI_BOT_SERVER_URL}/diaries/purge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    // 失敗しても AppView 側の削除は続ける（表示上は消える）。取り残したレコードは
    // /diaries/purge を手で叩けば回収できる。
    console.error(
      `[ERROR][NAGI][DIARY] Failed to purge diary records for ${did}:`,
      error,
    );
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * botたん側（affirmative_bot スキーマ）に残る本人のデータ。Nagi の投稿は nagi スキーマ
 * だけで完結していないので、ここを消さないとプライバシーポリシーの「Nagi のサーバ上の
 * データはすべて消える」が嘘になる。
 *
 * followers / posts / likes / replies は did が主キー = 1人1行なので行ごと消す。
 * Bluesky の botたんとも共有している行だが、Bluesky 側は撤退方針であり、なにより本人が
 * 「全データを削除」を選んでいる以上、会話履歴や記念日を残す理由がない。
 *
 * interaction だけは did を NULL にするに留める。botたんの日次日記が件数の集計に使って
 * いて（clients/diaryUtils.ts）、did は参照していないため、行を消すと本人と無関係な
 * 統計まで壊れる。DID を外せば個人との紐付きは消える。
 *
 * ここで消さないもの（affirmative_bot スキーマに DID 付きで残る）:
 *
 * - subscribers … did ↔ discord_id の Discord 連携。status に discord_only があることが
 *   示すとおり、Nagi を使っていない人も持つ行で、Nagi の機能ではない。消すと「Nagi は
 *   やめるが Discord には残る」人の連携が黙って切れ、本人が頼んでいない副作用になる。
 * - room_events / gifts … 書き込み元は ChatVRM_bot-tan（botたんのお部屋）で、こちらも
 *   Nagi ではない。Nagi をやめてもお部屋には来る人がいる。
 *
 * この線引きはプライバシーポリシーの「削除されないもの」と、設定の削除画面
 * （deleteDataKeptNote）に明記してある。変えるときは3か所を揃えること。
 */
async function deleteBotSchemaData(tx: Tx, did: string) {
  await tx
    .update(botInteraction)
    .set({ did: null })
    .where(eq(botInteraction.did, did));
  await tx.delete(botAffirmations).where(eq(botAffirmations.did, did));
  await tx.delete(botReplies).where(eq(botReplies.did, did));
  await tx.delete(botPosts).where(eq(botPosts.did, did));
  await tx.delete(botLikes).where(eq(botLikes.did, did));
  await tx.delete(followers).where(eq(followers.did, did));
  await tx.delete(diaryJobs).where(eq(diaryJobs.did, did));
}

export async function deleteAccountData(did: string) {
  return withPrivateSpaceLock(did, () => withDidLock(did, async () => {
    const result = await purgeAccountData(did);
    forgetSpaceSession(did);
    return result;
  }));
}

async function purgeAccountData(did: string) {
  await purgeDiaryRecords(did);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${did}))`);
    const postUri = `at://${did}/${NAGI.post}/%`;
    const reactionUri = `at://${did}/${NAGI.reaction}/%`;
    const newsUri = `at://${did}/${NAGI.news}/%`;
    const diaryUris = (
      await tx
        .select({ uri: nagiDiaries.uri })
        .from(nagiDiaries)
        .where(eq(nagiDiaries.subjectDid, did))
    ).map((row) => row.uri);
    // こっそり投稿の URI は AppView の authority で発行されるので、下の
    // `at://${did}/...` の前方一致には掛からない。投稿行を消す前に引いておく。
    const appviewPostUris = (
      await tx
        .select({ uri: nagiPosts.uri })
        .from(nagiPosts)
        .where(and(eq(nagiPosts.did, did), eq(nagiPosts.appviewOnly, true)))
    ).map((row) => row.uri);

    // ミュートは2方向消す。自分がしたミュートだけでなく、他人が自分に対して
    // 設定したミュート行も残さない（退会後に他人の DB 行として残り続けないようにする）。
    await tx
      .delete(nagiMutes)
      .where(or(eq(nagiMutes.muterDid, did), eq(nagiMutes.subject, did)));
    // 非公開ホームリストも両方向を消し、退会した人との関係を他人側の行にも残さない。
    await tx
      .delete(nagiPrivateListMembers)
      .where(
        or(
          eq(nagiPrivateListMembers.ownerDid, did),
          eq(nagiPrivateListMembers.memberDid, did),
        ),
      );
    // 所有分はフォルダ削除の cascade で消す。対象URI側にも退会者のDIDを残さない。
    // 日記URIは本人のDIDを含まないので、subjectDidから先に特定したURIも明示的に消す。
    await tx
      .delete(nagiBookmarks)
      .where(like(nagiBookmarks.subjectUri, `at://${did}/%`));
    if (diaryUris.length)
      await tx
        .delete(nagiBookmarks)
        .where(inArray(nagiBookmarks.subjectUri, diaryUris));
    await tx
      .delete(nagiBookmarkFolders)
      .where(eq(nagiBookmarkFolders.ownerDid, did));

    await tx
      .delete(nagiTranslations)
      .where(like(nagiTranslations.postUri, postUri));
    await tx
      .delete(nagiPostScores)
      .where(like(nagiPostScores.postUri, postUri));
    await tx.delete(nagiPostMoods).where(eq(nagiPostMoods.did, did));
    // Bluesky 過去投稿から作った感情グラフ（nagi_client#365）。ジョブ行を先に消し、
    // 取得中のワーカーが「queued → scoring」に進めないようにしてから結果を消す。
    await tx.delete(nagiBlueskyMoodImports).where(eq(nagiBlueskyMoodImports.did, did));
    await tx.delete(nagiBlueskyPostMoods).where(eq(nagiBlueskyPostMoods.did, did));
    await tx
      .delete(nagiBotReplyJobs)
      .where(like(nagiBotReplyJobs.sourceUri, postUri));
    // 本人の投稿・ニュースへ他人が付けたリアクションは消さない。レコードは付けた人の
    // リポジトリにあるその人のデータで、AppView の行だけ消しても次の reconcile で
    // 入れ直される（2026-11-04 に 1,605 件が戻り、集計に山ができた）。対象の投稿が
    // 無いので表示にも通知にも出ない。
    if (appviewPostUris.length) {
      await tx
        .delete(nagiTranslations)
        .where(inArray(nagiTranslations.postUri, appviewPostUris));
      await tx
        .delete(nagiPostScores)
        .where(inArray(nagiPostScores.postUri, appviewPostUris));
    }
    await tx
      .delete(nagiBotReplyJobs)
      .where(eq(nagiBotReplyJobs.authorDid, did));
    // botたんの自動リアクションの台帳。題材は本人の投稿・ゼンカツなので subject_did で全件引ける。
    await tx
      .delete(nagiBotAutoReactions)
      .where(eq(nagiBotAutoReactions.subjectDid, did));
    await tx
      .delete(nagiNotifications)
      .where(
        or(
          eq(nagiNotifications.recipientDid, did),
          eq(nagiNotifications.actorDid, did),
          like(nagiNotifications.subjectUri, postUri),
          like(nagiNotifications.reasonUri, postUri),
          like(nagiNotifications.reasonUri, reactionUri),
        ),
      );
    await tx
      .delete(nagiReactionNoticeLedger)
      .where(
        or(
          eq(nagiReactionNoticeLedger.recipientDid, did),
          eq(nagiReactionNoticeLedger.actorDid, did),
        ),
      );
    await tx.delete(nagiReactions).where(eq(nagiReactions.did, did));
    // 本人所有 Bluemoji の複製は消すが、それを使った他ユーザーのリアクションは
    // そのユーザーのデータなので残す。表示時は emoji のフォールバック文字列を使う。
    // えもじずかんのコメント（docs/emoji-explanation-records.md 7.1・7.2節）。本人が書いたものと、
    // 本人の絵文字（下で消す）へのもの。訳も一緒に消す。運営の非表示の記録は投稿の措置
    // （operator_actions）と同じく残す。PDS に残ったレコードを登録し直した後に取り込み直しても、
    // 非表示が外れないようにするため。
    const emojiCommentUris = (
      await tx
        .select({ uri: nagiEmojiComments.uri })
        .from(nagiEmojiComments)
        .where(
          or(
            eq(nagiEmojiComments.did, did),
            like(nagiEmojiComments.subjectUri, `at://${did}/%`),
          ),
        )
    ).map((row) => row.uri);
    if (emojiCommentUris.length > 0) {
      await tx
        .delete(nagiTranslations)
        .where(inArray(nagiTranslations.postUri, emojiCommentUris));
      await tx
        .delete(nagiEmojiComments)
        .where(inArray(nagiEmojiComments.uri, emojiCommentUris));
    }
    await tx.delete(nagiEmojis).where(eq(nagiEmojis.did, did));
    // 本人が送った絵文字の解説の報告と、本人の絵文字の解説への報告（nagi_client #480）。
    await tx
      .delete(nagiEmojiExplanationReports)
      .where(
        or(
          eq(nagiEmojiExplanationReports.reporterDid, did),
          like(nagiEmojiExplanationReports.emojiUri, `at://${did}/%`),
        ),
      );
    // 本人の絵文字の解説の公開の履歴（bot-tan-core #384）。botたんの PDS のレコードの印
    // （emoji_explanation_records）は消さない。調整ワーカーがレコードを消してから外す。
    await tx
      .delete(nagiEmojiExplanationHistory)
      .where(like(nagiEmojiExplanationHistory.emojiUri, `at://${did}/%`));
    await tx.delete(nagiEmojiGenerations).where(eq(nagiEmojiGenerations.did, did));
    await tx.delete(nagiDiaries).where(eq(nagiDiaries.subjectDid, did));
    await tx.delete(nagiRadioReadStates).where(eq(nagiRadioReadStates.subjectDid, did));
    await tx.delete(nagiRadioTracks).where(eq(nagiRadioTracks.subjectDid, did));
    // おるすばんbotたん（#423）の要約と、ホームを見た位置・時刻。ほかの人の要約に載った本人の投稿は、
    // 投稿の行が消えるので表示のたびの絞り込みで落ちる。
    await deleteHomeDigestData(did, tx);
    // 年表。LLM が日記本文から抜いた出来事なので、日記と同じ扱いで必ず消す。
    await tx
      .delete(nagiChronicleEvents)
      .where(eq(nagiChronicleEvents.subjectDid, did));
    await tx
      .delete(nagiChronicleJobs)
      .where(eq(nagiChronicleJobs.subjectDid, did));
    await tx
      .delete(nagiChronicleWeekJobs)
      .where(eq(nagiChronicleWeekJobs.subjectDid, did));
    await tx.delete(nagiNewsReviewJobs).where(eq(nagiNewsReviewJobs.did, did));
    await tx
      .delete(nagiNewsApprovals)
      .where(like(nagiNewsApprovals.newsUri, newsUri));
    await tx.delete(nagiNews).where(eq(nagiNews.did, did));
    await tx.delete(nagiPosts).where(eq(nagiPosts.did, did));
    await tx.delete(nagiAnalysisJobs).where(eq(nagiAnalysisJobs.did, did));
    await tx.delete(nagiActorAnalyses).where(eq(nagiActorAnalyses.did, did));
    // 名刺の候補（#406）。候補の通知は通知の行と一緒に消える。
    await tx.delete(nagiActorCardCandidates).where(eq(nagiActorCardCandidates.did, did));
    // CH の行を消しても、他人の投稿の可視性は変わらない。公開範囲は投稿行の
    // kossori が持っていて CH 行を参照しないため（queries/timeline.ts）。
    await tx.delete(nagiChannels).where(eq(nagiChannels.did, did));
    // 利用登録を消す＝退会。以後この DID の作成・更新は取り込まない（削除イベントは通る）。
    // もう一度サインインすれば、クライアントが register を呼んで登録し直す。
    await tx.delete(nagiRegistrations).where(eq(nagiRegistrations.did, did));

    // カード。comment_jobs → draws → instances の順で、instance_id を引ける間に消す。
    // おすそわけボードの受け渡しでは受け取る側に新しい行を作るので owner_did = first_owner_did
    // のままで、owner で消せば first_owner_did 側に DID は残らない。他人の手元に残る
    // 「〜からもらった」は、下のボードの処理で匿名に置き換える。
    const cardInstanceIds = (
      await tx
        .select({ id: nagiCardInstances.id })
        .from(nagiCardInstances)
        .where(eq(nagiCardInstances.ownerDid, did))
    ).map((row) => row.id);
    if (cardInstanceIds.length > 0) {
      await tx
        .delete(nagiCardCommentJobs)
        .where(inArray(nagiCardCommentJobs.instanceId, cardInstanceIds));
    }
    // ゼンカツの提出と、ドローの控え。提出は comment_jobs → cards → submissions の順で、
    // submission_uri を引ける間に消す。
    const zenkatsuUris = (
      await tx
        .select({ uri: nagiZenkatsuSubmissions.uri })
        .from(nagiZenkatsuSubmissions)
        .where(eq(nagiZenkatsuSubmissions.did, did))
    ).map((row) => row.uri);
    if (zenkatsuUris.length > 0) {
      await tx
        .delete(nagiZenkatsuCommentJobs)
        .where(inArray(nagiZenkatsuCommentJobs.submissionUri, zenkatsuUris));
      await tx
        .delete(nagiZenkatsuCards)
        .where(inArray(nagiZenkatsuCards.submissionUri, zenkatsuUris));
      await tx
        .delete(nagiTranslations)
        .where(inArray(nagiTranslations.postUri, zenkatsuUris));
      // この人へのリアクション通知は、subject がこれらの URI を指したまま残る。
      await tx
        .delete(nagiNotifications)
        .where(inArray(nagiNotifications.subjectUri, zenkatsuUris));
    }
    await tx
      .delete(nagiZenkatsuSubmissions)
      .where(eq(nagiZenkatsuSubmissions.did, did));
    const cardGetUris = (
      await tx
        .select({ uri: nagiCardGets.uri })
        .from(nagiCardGets)
        .where(eq(nagiCardGets.did, did))
    ).map((row) => row.uri);
    if (cardGetUris.length > 0)
      await tx
        .delete(nagiNotifications)
        .where(inArray(nagiNotifications.subjectUri, cardGetUris));
    await tx.delete(nagiCardGets).where(eq(nagiCardGets.did, did));
    // ラジオの公開。引用している他人のポストは「表示できません」になる。
    await tx.delete(nagiRadioShares).where(eq(nagiRadioShares.did, did));
    // 季節イベント。おみくじを消すと紐の結び目も空く。
    await tx.delete(nagiOmikujiDraws).where(eq(nagiOmikujiDraws.did, did));
    await tx.delete(nagiWrappedResults).where(eq(nagiWrappedResults.did, did));
    await tx.delete(nagiSeasonalReadStates).where(eq(nagiSeasonalReadStates.did, did));
    await tx
      .delete(nagiAnnouncementClosures)
      .where(eq(nagiAnnouncementClosures.did, did));
    await purgeAdventCards(tx, did, postUri);

    await tx.delete(nagiCardDraws).where(eq(nagiCardDraws.did, did));
    await tx
      .delete(nagiGuestCardDraws)
      .where(eq(nagiGuestCardDraws.claimedByDid, did));
    await tx
      .delete(nagiCardInstances)
      .where(eq(nagiCardInstances.ownerDid, did));

    // おすそわけボード。置いたカードはみんなのものになったので消さず、提供者だけ匿名にする。
    // 他人が受け取ったカードのラベルと、他人の台帳の相手も同じく匿名にする。
    const donated = await tx
      .select()
      .from(nagiCardBoardStock)
      .where(eq(nagiCardBoardStock.donorDid, did));
    for (const row of donated) {
      await tx
        .insert(nagiCardBoardStock)
        .values({ ...row, donorDid: RECEIVED_FROM_ANONYMOUS })
        .onConflictDoUpdate({
          target: [
            nagiCardBoardStock.donorDid,
            nagiCardBoardStock.cardVolume,
            nagiCardBoardStock.cardNumber,
          ],
          set: { count: sql`${nagiCardBoardStock.count} + ${row.count}` },
        });
    }
    await tx
      .delete(nagiCardBoardStock)
      .where(eq(nagiCardBoardStock.donorDid, did));
    await tx
      .update(nagiCardInstances)
      .set({ receivedFromDid: RECEIVED_FROM_ANONYMOUS })
      .where(eq(nagiCardInstances.receivedFromDid, did));
    await tx
      .update(nagiZennyLedger)
      .set({ counterpartyDid: RECEIVED_FROM_ANONYMOUS })
      .where(eq(nagiZennyLedger.counterpartyDid, did));
    await tx.delete(nagiCardWants).where(eq(nagiCardWants.did, did));
    await tx.delete(nagiZennyLedger).where(eq(nagiZennyLedger.did, did));
    await tx.delete(nagiZennyBalances).where(eq(nagiZennyBalances.did, did));

    // プッシュ購読。端末を特定しうる唯一の行なので必ず消す。
    await tx
      .delete(nagiPushSubscriptions)
      .where(eq(nagiPushSubscriptions.recipientDid, did));

    // 端末間で同期していた設定。既読位置は閲覧履歴そのものなので必ず消す。
    await tx
      .delete(nagiChronicleReadYears)
      .where(eq(nagiChronicleReadYears.did, did));
    await tx.delete(nagiReadPositions).where(eq(nagiReadPositions.did, did));
    await tx.delete(nagiEmojiFavorites).where(eq(nagiEmojiFavorites.did, did));
    await tx.delete(nagiFeedTabs).where(eq(nagiFeedTabs.did, did));
    await tx.delete(nagiTagFavorites).where(eq(nagiTagFavorites.did, did));
    await tx.delete(nagiDrafts).where(eq(nagiDrafts.ownerDid, did));
    // 非公開データの保存先。本人の PDS の space は本人の持ち物なので AppView からは消さない
    // （ここで消すのは AppView が持つコピーと保存先の記録だけ）。
    await tx.delete(nagiPrivateSpaces).where(eq(nagiPrivateSpaces.did, did));
    await tx
      .delete(nagiLanguagePreferences)
      .where(eq(nagiLanguagePreferences.did, did));
    await tx
      .delete(nagiDiaryDayPreferences)
      .where(eq(nagiDiaryDayPreferences.did, did));
    await tx
      .delete(nagiDiaryDaySchedules)
      .where(eq(nagiDiaryDaySchedules.did, did));
    // アクティビティ解析を止めていた期間（#407）。記録と同じく退会のときだけ消す。
    await tx
      .delete(nagiActivityAnalysisPauses)
      .where(eq(nagiActivityAnalysisPauses.did, did));
    // botたんの自動機能を止めた記録（#405）。動画選出は Bluesky にも効くので残す。
    await deleteNagiBotFeatureSwitches(did, tx);
    await tx
      .delete(nagiModerationPreferences)
      .where(eq(nagiModerationPreferences.did, did));
    await tx
      .delete(nagiNotificationPreferences)
      .where(eq(nagiNotificationPreferences.did, did));
    await tx
      .delete(nagiBookmarkPreferences)
      .where(eq(nagiBookmarkPreferences.did, did));
    // 呼んでほしい名前。本人が申告した情報なので必ず消す。
    await tx.delete(nagiPreferredNames).where(eq(nagiPreferredNames.did, did));
    await tx.delete(nagiActorApps).where(eq(nagiActorApps.did, did));

    // 重複排除ログ。id は `${did}:${time_us}:...` なので前方一致で引ける。
    await tx
      .delete(nagiProcessedEvents)
      .where(like(nagiProcessedEvents.id, `${did}:%`));

    await tx.delete(nagiProfiles).where(eq(nagiProfiles.did, did));
    await tx.delete(nagiActors).where(eq(nagiActors.did, did));

    await deleteBotSchemaData(tx, did);
  });

  return { success: true as const };
}

/**
 * アドカレ（SEASON-16）。公開済みのカードは行を残して本人の列を消す。行を消すとその日が
 * 「準備中」に見え、選出ワーカーの「選出済み」の判定も崩れるため。公開前のカードは消して
 * その日のジョブを戻し、選び直させる。
 */
export async function purgeAdventCards(
  tx: Tx | typeof db,
  did: string,
  postUriPattern: string,
  now = new Date(),
) {
  await tx
    .update(nagiAdventCards)
    .set({
      did: null,
      postUri: null,
      postCid: null,
      titleJa: null,
      titleEn: null,
      commentJa: null,
      commentEn: null,
      displayName: null,
      handle: null,
      avatarCid: null,
      withdrawnAt: now,
    })
    .where(and(eq(nagiAdventCards.did, did), lte(nagiAdventCards.publishAt, now)));
  const unpublished = and(eq(nagiAdventCards.did, did), gt(nagiAdventCards.publishAt, now));
  const pending = await tx
    .select({ year: nagiAdventCards.year, day: nagiAdventCards.day })
    .from(nagiAdventCards)
    .where(unpublished);
  await tx.delete(nagiAdventCards).where(unpublished);
  for (const { year, day } of pending) {
    await tx
      .update(nagiAdventJobs)
      .set({ state: "pending", leaseExpiresAt: null, nextAttemptAt: now, updatedAt: now })
      .where(and(eq(nagiAdventJobs.year, year), eq(nagiAdventJobs.day, day)));
  }
  await tx
    .delete(nagiAdventRejections)
    .where(like(nagiAdventRejections.postUri, postUriPattern));
  await tx.delete(nagiAdventReadStates).where(eq(nagiAdventReadStates.did, did));
  // みんなの飾りとプレゼントカードの URL も消す（SEASON-16）。
  await tx.delete(nagiAdventOrnaments).where(eq(nagiAdventOrnaments.did, did));
}
