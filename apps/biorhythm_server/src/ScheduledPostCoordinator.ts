import {
  MemoryService,
  ScheduledPostService,
  type ScheduledPostImage,
  type ScheduledPostPublishRequest,
  type ScheduledPostNetwork,
  type ScheduledPostResult,
} from "@bsky-affirmative-bot/clients";
import {
  generateGoodNight,
  goodNightPickedName,
  type GoodNightPickedPost,
  generateImage,
  generateMonologue,
  type MonologueInput,
  generateQuestion,
  MoodSongResolver,
  type ReservedMoodSong,
  selectWhimsicalFocus,
  WhimsicalPostGenerator,
  isPainfulText,
} from "@bsky-affirmative-bot/bot-brain";
import retry from "async-retry";
import {
  botDayRange,
  isInBotDayRange,
  type BotContext,
} from "@bsky-affirmative-bot/shared-configs";
import {
  claimDailyDrawing,
  drawingDay,
  getTodaysLearnedWorks,
  finalizeBotSongSelection,
  pickNagiNewsForScheduledPost,
  type ScheduledPostNews,
  protectBotSongSelectionForPublish,
  recordBotMemoryUsages,
  releaseBotSongSelection,
  releaseDailyDrawing,
  SCHEDULED_POST_SONG_SCOPE,
  setFediQuestionState,
  setFediScheduledPostContext,
} from "@bsky-affirmative-bot/database";
import { fetchDisplayName } from "./displayName.js";
import { loadQuestionThemeHistory, rememberQuestionTheme } from "./questionThemeHistory.js";
import { jstDateString as jstDate } from "./jstDate.js";
import { getRecentNewsArticleIds, recordRecentNewsArticle } from "./whimsicalPostNewsHistory.js";
import { selectGoodNightLearnedTerms, summarizeQuestionAnswers } from "./scheduledPostContent.js";
import { buildMorningPostRequest, buildWhimsicalPostRequest, buildGoodNightPostRequest, buildMonologuePostRequest } from "./scheduledPostRequests.js";
import { monologueImageSource } from "./monologueTriggers.js";
import type { PendingMoodSprite } from "./moodSpriteWorker.js";
import { buildScheduledSpriteImage } from "./scheduledSpriteImage.js";
import { SCHEDULED_IMAGE_MAX_BYTES, todaysOutfitSentence } from "./scheduledImageCommon.js";
import { buildWhimsicalImages } from "./whimsicalSceneImage.js";
import { rememberOwnPost } from "./selfPostMemory.js";
import { loadUnreadRepliesForPrompt } from "./unreadReplies.js";
import {
  buildBotMemoryTopicQuery,
  retrieveBotMemoryTopics,
} from "./botMemoryTopics.js";

/** 配信先の blob 上限に対する余裕を見た値（scheduledImageCommon.ts）。 */
const IMAGE_MAX_BYTES = SCHEDULED_IMAGE_MAX_BYTES;

/**
 * 画像の材料に添える「今日あったこと」。
 *
 * **おやすみポストの本文だけでは絵が毎日「夜・寝室・目を閉じた botたん」になる。**
 * postGoodNight は Sleep ステータスへ遷移した瞬間に発火するので `currentMood` は必ず
 * 就寝中の描写になり、本文プロンプトの冒頭も「あなたはこれから就寝します」。本文が
 * 寝室に寄るのは構造上の必然で、その本文だけを渡せば絵もそこへ引っ張られる。
 *
 * ここで足すのは **記録済みの事実だけ**（`BotContext.recentActivities`）で、要約のための
 * LLM 呼び出しはしない。別の要約を作らせると本文と絵が食い違う、という元の判断は保つ。
 *
 * bot日（4時始まり）で絞るのは、深夜0〜3時のおやすみポストで「昨日の夜」を拾わないため。
 */
export function todayActivityLines(botContext: BotContext | undefined, now: Date): string {
  const range = botDayRange(now);
  const activities = (botContext?.recentActivities ?? [])
    .filter((item) => {
      const at = new Date(item.at);
      return !Number.isNaN(at.getTime()) && isInBotDayRange(at, range);
    })
    // 連続する同一行動は潰す。同じ行動が並ぶと、そこが「今日いちばんの場面」に見える。
    .filter((item, index, items) => index === 0 || items[index - 1].activity !== item.activity);
  if (activities.length === 0) return "";

  const lines = activities.map((item) => {
    const at = new Date(item.at);
    const jst = new Date(at.getTime() + 9 * 60 * 60 * 1000);
    const time = `${String(jst.getUTCHours()).padStart(2, "0")}:${String(jst.getUTCMinutes()).padStart(2, "0")}`;
    return `- ${time} ${item.activity}`;
  });
  return `\n\n### 今日あったこと（記録された事実・古い順）\n${lines.join("\n")}\n`;
}

/** 絵の材料。おやすみポストの本文＋今日の行動履歴を、どちらも見出し付きで並べる。 */
export function goodNightImageSource(
  sourceText: string,
  botContext: BotContext | undefined,
  now: Date,
): string {
  // 本文にも見出しを付ける。無しで渡すと、材料のうち「今日あったこと」だけが名前の付いた
  // ブロックになり、本文は地の文＝主題として読まれる。本文の前半は毎日かならず就寝と夢の
  // 描写なので、そこが主題に見えた時点で絵は寝ているところになる。
  return (
    "### おやすみポストの本文（就寝のあいさつ。眠ること自体は主題ではない）\n" +
    sourceText +
    todayActivityLines(botContext, now)
  );
}

/**
 * その日のおやすみポストに添える絵を1枚作る。
 *
 * 入力はおやすみポストの本文＋今日の行動履歴。本文は**その日の出来事とユーザーとの会話から
 * 印象に残ったことを botたん自身がまとめた文**なので絵の主題として妥当だが、本文だけだと
 * 就寝の枠に引っ張られる（`todayActivityLines` のコメント参照）。
 *
 * 失敗しても null が返るだけで、おやすみポストは絵なしで出る。
 *
 * 絵は GPU のサイドカーを回すので、お絵描きや占いと同じ日次枠を消費する（drawingClaims.ts）。
 * ただし**上限でも止めない**。botたん自身の定期投稿なので、人の依頼の多さでその日の絵が
 * 欠けるのはおかしい。枠を取れなかった（DB が見えない）ときも絵は描く。
 */
async function buildGoodNightImage(
  sourceText: string,
  botContext?: BotContext,
): Promise<ScheduledPostImage | undefined> {
  const now = new Date();
  const sourceUri = `goodnight:${drawingDay(now)}`;
  const claim = await claimDailyDrawing({
    surface: "scheduled",
    did: process.env.BSKY_DID ?? "bot",
    sourceUri,
    bypassServiceLimit: true,
    now,
  }).catch((error) => {
    console.error("[ERROR][IMGGEN] おやすみの絵の枠を取れなかった。絵はそのまま描く:", error);
    return undefined;
  });

  const generated = await generateImage(
    goodNightImageSource(sourceText, botContext, now),
    IMAGE_MAX_BYTES,
    {
      // 描くのはその日の場面なので、服は「その日の昼」として選ぶ。夜の時刻のまま選ぶと、
      // 家の場面がすべてパジャマになる。
      outfit: {
        casualOutfit: await todaysOutfitSentence(now),
        now: new Date(`${botDayRange(now).date}T12:00:00+09:00`),
      },
    },
  );
  if (!generated) {
    // 描けなかったぶんは GPU を使っていないので枠を返す。
    if (claim?.status === "claimed") {
      await releaseDailyDrawing({ surface: "scheduled", sourceUri, day: claim.day }).catch((error) => {
        console.error("[ERROR][IMGGEN] おやすみの絵の枠を返せなかった:", error);
      });
    }
    return undefined;
  }
  return {
    dataBase64: generated.data.toString("base64"),
    mimeType: generated.mimeType,
    width: generated.width,
    height: generated.height,
    // 読み上げ環境向け。絵の出どころが本文なので、本文の冒頭を添えるのが一番正確。
    alt: `全肯定botたんが今日のできごとを描いた絵。${sourceText.slice(0, 100)}`,
  };
}

/**
 * ひとりごとに添える絵。**おやすみの絵と違い、お絵描きの日次枠を超えてまでは描かない。**
 * ひとりごとは1日に何本も出る飾りなので、ユーザーの依頼のほうを優先する。
 * 枠が取れない・DB が見えない・描けなかった、のどれでも undefined（絵なしで投稿する）。
 */
export async function buildMonologueImage(
  textJa: string,
  currentActivity: string,
  state: { status: string; schoolNap: boolean },
  now = new Date(),
): Promise<ScheduledPostImage | undefined> {
  // 1件ごとに別の枠として数える。日単位のキーにすると、2枚目以降が既存の枠扱いになり
  // GPU の利用枠に数えられない。
  const sourceUri = `monologue:${now.toISOString()}`;
  const claim = await claimDailyDrawing({
    surface: "scheduled",
    did: process.env.BSKY_DID ?? "bot",
    sourceUri,
    now,
  }).catch((error) => {
    console.error("[ERROR][IMGGEN] ひとりごとの絵の枠を取れなかった。絵なしで出す:", error);
    return undefined;
  });
  if (claim?.status !== "claimed") {
    if (claim) console.log(`[INFO][MONOLOGUE] 絵の枠が無いので絵なしで出す (${claim.status})`);
    return undefined;
  }

  const generated = await generateImage(
    monologueImageSource(textJa, currentActivity),
    IMAGE_MAX_BYTES,
    // いまの botたんを描くので、服は status と今の時刻で選ぶ（寝坊した朝はパジャマ、平日の二度寝は制服、など）。
    { purpose: "picture", outfit: { ...state, casualOutfit: await todaysOutfitSentence(now), now } },
  );
  if (!generated) {
    await releaseDailyDrawing({ surface: "scheduled", sourceUri, day: claim.day }).catch((error) => {
      console.error("[ERROR][IMGGEN] ひとりごとの絵の枠を返せなかった:", error);
    });
    return undefined;
  }
  return {
    dataBase64: generated.data.toString("base64"),
    mimeType: generated.mimeType,
    width: generated.width,
    height: generated.height,
    alt: `全肯定botたんのひとコマ。${textJa.slice(0, 100)}`,
  };
}

/**
 * ひとりごとを Nagi にだけ出す。出せたら本文を返す（manager が重複回避と上限の記録に使う）。
 * 生成が3回とも駄目なら投げる。この step では出さず、次の機会に回す。
 */
export async function postMonologue(
  input: MonologueInput,
  options: { withImage: boolean; status: string; schoolNap: boolean },
): Promise<{ textJa: string; withImage: boolean } | null> {
  const generated = await retry(() => generateMonologue(input), { retries: 2 });
  const image = options.withImage
    ? await buildMonologueImage(generated.textJa, input.currentActivity, {
        status: options.status,
        schoolNap: options.schoolNap,
      })
    : undefined;
  const results = await publish(buildMonologuePostRequest({ generated, image }));
  if (!results.nagi) return null;
  console.log(`[INFO][MONOLOGUE] posted: ${generated.textJa}${image ? " (with image)" : ""}`);
  return { textJa: generated.textJa, withImage: Boolean(image) };
}

/**
 * 気まぐれポストの締めに紹介する Nagi のニュース。最近の定期ポストで紹介した記事は避ける。
 * 紹介できる記事が無い・DB が見えないときはニュース無しで出す（投稿は止めない）。
 */
export async function pickWhimsicalNagiNews(
  dependencies: {
    pick?: typeof pickNagiNewsForScheduledPost;
    recent?: typeof getRecentNewsArticleIds;
    botDid?: string;
  } = {},
): Promise<ScheduledPostNews | undefined> {
  const botDid = dependencies.botDid ?? process.env.NAGI_BOT_DID;
  if (!botDid) {
    console.warn("[WARN][WHIMSICAL] NAGI_BOT_DID is not set. Posting without Nagi news.");
    return undefined;
  }
  try {
    const excludeArticleIds = await (dependencies.recent ?? getRecentNewsArticleIds)();
    const news = await (dependencies.pick ?? pickNagiNewsForScheduledPost)({ botDid, excludeArticleIds });
    if (!news) console.log("[INFO][WHIMSICAL] No Nagi news to introduce. Posting without it.");
    return news;
  } catch (error) {
    console.error("[ERROR][WHIMSICAL] Failed to pick Nagi news. Posting without it:", error);
    return undefined;
  }
}

const whimsicalPostGenerator = new WhimsicalPostGenerator();
const moodSongResolver = new MoodSongResolver();
let isJapanesePost = true;

async function publish(request: ScheduledPostPublishRequest) {
  return ScheduledPostService.publish(request);
}

/**
 * Fediverse に出せたときだけ、返答の照合に使うノート ID を残す。Bluesky の状態とは
 * 別のキーなので、どちらか片方だけ成功しても混ざらない。失敗しても投稿の後処理は止めない。
 */
async function recordFediScheduledPost(label: string, write: () => Promise<void>) {
  try {
    await write();
  } catch (error) {
    console.error(`[ERROR][SCHEDULED_POST] Failed to record fedi ${label} state:`, error);
  }
}

export async function settleScheduledSongReservation(
  reservedSong: ReservedMoodSong,
  results: Partial<Record<"bsky" | "nagi", ScheduledPostResult>>,
  dependencies: {
    finalize?: typeof finalizeBotSongSelection;
    release?: typeof releaseBotSongSelection;
    remember?: MoodSongResolver["remember"];
    reportFinalizeError?: (error: unknown) => void;
  } = {},
) {
  const published = Boolean(results.bsky || results.nagi);
  if (!published) {
    await (dependencies.release ?? releaseBotSongSelection)(reservedSong.reservation);
    return false;
  }

  try {
    const finalize = dependencies.finalize ?? finalizeBotSongSelection;
    await retry(() => finalize(
      reservedSong.reservation,
      results.bsky?.uri ?? results.nagi?.uri,
    ), { retries: 2 });
  } catch (error) {
    (dependencies.reportFinalizeError ?? ((cause) =>
      console.error("[ERROR][MOOD_SONG] Failed to finalize scheduled-post reservation", cause)
    ))(error);
  }
  (dependencies.remember ?? moodSongResolver.remember.bind(moodSongResolver))(
    SCHEDULED_POST_SONG_SCOPE,
    reservedSong.song,
    reservedSong.reservation.selectedAt,
  );
  return true;
}

export async function recordScheduledPostMemoryUsage(
  results: Partial<Record<"bsky" | "nagi", ScheduledPostResult>>,
  documentIds: number[],
  record: typeof recordBotMemoryUsages = recordBotMemoryUsages,
) {
  if (Object.keys(results).length === 0 || documentIds.length === 0) return false;
  await record(
    documentIds,
    "scheduled_post",
    results.bsky?.uri ?? results.nagi?.uri,
  );
  return true;
}

/**
 * @param sprite この step で積んだ「いまのbotたん」の絵。描き上がりを待って Bluesky と Fediverse に
 *   添える（最大150秒、間に合わなければ絵なし。scheduledSpriteImage.ts）。
 */
export async function postMorning(botContext?: BotContext, sprite?: PendingMoodSprite) {
  const recentThemes = await loadQuestionThemeHistory();
  const { textJa, textEn, theme } = await generateQuestion(botContext, { recentThemes });
  // 本文を作ってから待つ。待つ上限は積んだ時刻から数えるので、生成の時間ぶん待ちが縮む
  const image = await buildScheduledSpriteImage(sprite);
  const results = await publish(buildMorningPostRequest({ textJa, textEn }, image));
  if (results.bsky || results.nagi) {
    await rememberOwnPost({ kind: "morning", text: textJa });
    await rememberQuestionTheme(recentThemes, theme);
  }
  if (results.bsky) {
    await MemoryService.setQuestionState(results.bsky.uri, theme);
  }
  const fedi = results.fedi;
  if (fedi) {
    await recordFediScheduledPost("question", () => setFediQuestionState({ noteId: fedi.uri, theme }));
  }
}

/**
 * @param sprite postMorning と同じ（Bluesky と Fediverse のドット絵）。
 * @param state 服を選ぶ材料。Nagi に毎回添える場面絵（#345、whimsicalSceneImage.ts）に使う。
 *   省くと場面絵は描かない。
 */
export async function postWhimsical(
  currentMood: string,
  botContext?: BotContext,
  sprite?: PendingMoodSprite,
  state?: { status: string; schoolNap: boolean },
) {
  const langStr = isJapanesePost ? "日本語" : "English";
  const nagiNews = await pickWhimsicalNagiNews();
  let userReplies: string[] | null = null;
  try {
    userReplies = await loadUnreadRepliesForPrompt("whimsical");
  } catch (error) {
    console.error("Failed to get unread replies", error);
  }

  let memoryCandidates: Awaited<ReturnType<typeof retrieveBotMemoryTopics>> | undefined;
  try {
    const query = buildBotMemoryTopicQuery({
      currentMood,
      botContext,
      unreadReplies: userReplies ?? undefined,
    });
    memoryCandidates = await retrieveBotMemoryTopics({ query });
  } catch (error) {
    // RAGは定期投稿の追加材料。障害時は従来の未読リプライ経路だけで生成する。
    console.error("[WARN][BOT_MEMORY] Failed to retrieve scheduled-post topics", error);
  }

  const focus = selectWhimsicalFocus({
    hasMemory: Boolean(memoryCandidates?.length),
    langStr,
  });
  console.log(`[INFO][WHIMSICAL] focus=${focus}`);

  let giftContext: { content: string; displayName: string; type: "used" } | undefined;
  let giftIdToUpdate: number | undefined;
  if (Math.random() < 0.2) {
    const oldGift = await MemoryService.getRandomOldGift();
    if (oldGift) {
      giftContext = {
        content: oldGift.content,
        displayName: await fetchDisplayName(oldGift.did),
        type: "used",
      };
      giftIdToUpdate = oldGift.id;
    }
  }

  const newShort = await MemoryService.getNewYoutubeShort();
  const generated = await retry(async () => {
    const result = await whimsicalPostGenerator.generate({
      langStr,
      currentMood,
      userReplies: userReplies ?? undefined,
      memoryCandidates,
      giftContext,
      youtubeShortUrl: newShort?.url,
      youtubeShortTitle: newShort?.title ?? undefined,
      nagiNews: nagiNews
        ? {
            titleJa: nagiNews.titleJa,
            commentJa: nagiNews.commentJa,
            titleEn: nagiNews.titleEn,
            commentEn: nagiNews.commentEn,
          }
        : undefined,
      botContext,
      focus,
    });
    if (!result.textJa || !result.textEn) throw new Error("Whimsical post generation returned incomplete text");
    return result;
  }, { retries: 3 });

  let reservedSong: Awaited<ReturnType<MoodSongResolver["resolveAndReserve"]>> = null;
  try {
    reservedSong = await moodSongResolver.resolveAndReserve(
      isJapanesePost ? generated.textJa : generated.textEn,
      langStr,
      SCHEDULED_POST_SONG_SCOPE,
    );
  } catch (error) {
    console.error("[ERROR] Failed to resolve mood song:", error);
  }
  if (reservedSong) {
    try {
      await protectBotSongSelectionForPublish(reservedSong.reservation);
    } catch (error) {
      console.error("[ERROR][MOOD_SONG] Failed to protect scheduled-post song before publishing", error);
      await releaseBotSongSelection(reservedSong.reservation).catch((releaseError) =>
        console.error("[ERROR][MOOD_SONG] Failed to release unprotected scheduled-post reservation", releaseError)
      );
      reservedSong = null;
    }
  }
  const song = reservedSong?.song ?? null;

  // 本文の後に絵を待つ。ドット絵 → Nagi の場面絵の順で、合計300秒まで（whimsicalSceneImage.ts）。
  // 絵ができるまで全ターゲットの投稿を待つ。
  const images: { sprite?: ScheduledPostImage; scene?: ScheduledPostImage } = state
    ? await buildWhimsicalImages({
        pendingSprite: sprite,
        textJa: generated.textJa,
        currentActivity: currentMood,
        state,
      })
    : { sprite: await buildScheduledSpriteImage(sprite) };
  const request = buildWhimsicalPostRequest({
    generated,
    song,
    isJapanesePost,
    news: generated.usedNagiNews ? nagiNews : null,
    sprite: images.sprite,
    nagiImage: images.scene,
  });
  let results: Partial<Record<ScheduledPostNetwork, ScheduledPostResult>>;
  try {
    results = await publish(request);
  } catch (error) {
    // 外部投稿の成否を断定できないため、publishing の30日保護を残す。
    throw error;
  }
  const fedi = results.fedi;
  const fediText = request.contentByTarget?.fedi?.text;
  if (fedi && fediText) {
    await recordFediScheduledPost("whimsical", () => setFediScheduledPostContext({
      noteId: fedi.uri,
      text: fediText,
      ...(nagiNews && generated.usedNagiNews ? { linkTitle: nagiNews.titleJa } : {}),
    }));
  }
  const published = Boolean(results.bsky || results.nagi);

  if (reservedSong) {
    await settleScheduledSongReservation(reservedSong, results).catch((error) =>
      console.error("[ERROR][MOOD_SONG] Failed to settle scheduled-post reservation", error)
    );
  }

  if (published) {
    await rememberOwnPost({
      kind: "whimsical",
      text: isJapanesePost ? generated.textJa : generated.textEn,
    });
    if (giftIdToUpdate !== undefined) await MemoryService.updateGiftStatus(giftIdToUpdate, "used");
    if (newShort && generated.usedYoutubeShort) await MemoryService.updateYoutubeShortStatus(newShort.id, "posted");
    if (nagiNews && generated.usedNagiNews) {
      await recordRecentNewsArticle(nagiNews.articleId).catch((error) =>
        console.error("[WARN][WHIMSICAL] Failed to record introduced Nagi news", error),
      );
    }
    await recordScheduledPostMemoryUsage(
      results,
      [
        ...generated.selectedMemoryDocumentIds,
        ...(song?.documentId ? [song.documentId] : []),
      ],
    ).catch((error) =>
      console.error("[WARN][BOT_MEMORY] Failed to record scheduled-post usage", error),
    );
  }

  // 未読リプライの消費・言語カウント・言語トグルはいずれも Bluesky 投稿に紐づくため、
  // 他ターゲットだけが成功した場合に進めてはならない。
  if (results.bsky) {
    await MemoryService.setWhimsicalPostRoots([results.bsky.uri]);
    await MemoryService.setScheduledPostContext({
      uri: results.bsky.uri,
      text: isJapanesePost ? generated.textJa : generated.textEn,
      ...(nagiNews && generated.usedNagiNews
        ? { linkTitle: isJapanesePost ? nagiNews.titleJa : nagiNews.titleEn ?? nagiNews.titleJa }
        : {}),
    });
    await MemoryService.clearReplies();
    await MemoryService.incrementLang(langStr as any);
    isJapanesePost = !isJapanesePost;
  }
}

/**
 * 今日（bot日）の夜の動画。DB が見えなくてもおやすみポストは止めない（動画なしで出す）。
 * 紹介済みの行は返さない。同じ bot日におやすみポストが出直しても、二重に RP しない。
 */
async function getNightVideoForGoodNight() {
  try {
    const video = await MemoryService.getNightVideo(botDayRange().date);
    if (!video) {
      console.log("[INFO][GOOD_NIGHT] No night video for today. Posting without it.");
      return null;
    }
    if (video.status !== "new") {
      console.log(`[INFO][GOOD_NIGHT] Night video already introduced: ${video.post_uri}`);
      return null;
    }
    return video;
  } catch (error) {
    console.error("[ERROR][GOOD_NIGHT] Failed to load night video. Posting without it:", error);
    return null;
  }
}

/**
 * 夜の動画で紹介したポストを、おやすみ本文で触れる形にする。表示名が無ければ触れない
 * （「誰が選ばれたか」を伝えるのが目的なので、名前が無いと意味をなさない）。
 */
export function nightVideoPickedPost(
  video: { source_display_name?: string | null; caption?: string | null; hook?: string | null } | null,
): GoodNightPickedPost | undefined {
  const displayName = goodNightPickedName(video?.source_display_name);
  if (!video || !displayName) return undefined;
  // 誰かのつらい話を、名前を出して全員に紹介しない（#366）。動画の RP・添付は続ける。
  if (isPainfulText(`${video.caption ?? ""}\n${video.hook ?? ""}`)) {
    console.info("[INFO][GOOD_NIGHT] Night video post looks painful. Leaving it out of the text.");
    return undefined;
  }
  return {
    displayName,
    ...(video.caption?.trim() ? { caption: video.caption.trim() } : {}),
    ...(video.hook?.trim() ? { hook: video.hook.trim() } : {}),
  };
}

export async function postGoodNight(currentMood: string, botContext?: BotContext, sprite?: PendingMoodSprite) {
  let currentFollowers = 0;
  try {
    const actor = process.env.BSKY_DID;
    const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor || "")}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const profile = await response.json() as { followersCount?: number };
    currentFollowers = profile.followersCount ?? 0;
  } catch (error) {
    console.error("[ERROR] Failed to fetch Bot follower count:", error);
  }

  const lastFollowers = await MemoryService.getBotState("last_follower_count");
  let followerMilestone: number | undefined;
  if (typeof lastFollowers === "number" && currentFollowers > 0) {
    const previous = Math.floor(lastFollowers / 1000);
    const current = Math.floor(currentFollowers / 1000);
    if (current > previous) followerMilestone = current * 1000;
  }

  try {
    // 今日の夜の動画（bot-tan-youtuber が 18:00 に Bluesky へ投稿したもの）。
    // 撮れなかった日は動画の紹介を省き、出来事スレッドだけを出す。
    const nightVideo = await getNightVideoForGoodNight();

    const todayGifts = await MemoryService.getTodayNewGifts();
    const giftCandidates = todayGifts.length > 0
      ? await Promise.all(todayGifts.map(async (gift: any) => ({
          id: gift.id,
          content: gift.content,
          displayName: await fetchDisplayName(gift.did),
        })))
      : undefined;

    // 今日みんなから教えてもらった言葉。抽出ワーカーが追いついていない日や、
    // 会話が静かな日は0件になる。その日は触れずに済ませる（無理に埋めない）。
    const learnedTerms = selectGoodNightLearnedTerms(
      await getTodaysLearnedWorks().catch((error) => {
        console.error("[ERROR][BIO] Failed to load today's learned works:", error);
        return [];
      }),
    );

    // 今朝の質問への答え。朝の質問が出ていない日や、誰も答えなかった日は触れない。
    const morningQuestion = await MemoryService.getQuestionAnswerSummaries()
      .then(({ theme, summaries }) => summarizeQuestionAnswers(theme, summaries))
      .catch((error) => {
        console.error("[ERROR][BIO] Failed to load morning question answers:", error);
        return undefined;
      });

    // 日英の片方でも欠けたら投稿しない。textEn が空のまま通すと Nagi 側へ英訳が
    // seed されず、日英が分かれないまま公開されてしまう（2026-09-05 の事故）。
    // postWhimsical と同じく、3回とも駄目ならその日のおやすみポストは出さない。
    const generated = await retry(async () => {
      const result = await generateGoodNight({
        currentMood,
        followerMilestone,
        giftCandidates,
        learnedTerms: learnedTerms.length > 0 ? learnedTerms : undefined,
        morningQuestion,
        pickedPost: nightVideoPickedPost(nightVideo),
        botContext,
      });
      if (!result.textJa || !result.textEn) {
        throw new Error("Good-night post generation returned incomplete text");
      }
      return result;
    }, { retries: 3 });

    // 絵は1日1枚ここだけで作る。本文が確定してから作るので、絵と文がずれない。
    const image = await buildGoodNightImage(generated.textJa, botContext);

    // Bluesky と Misskey に添えるいまのbotたん（寝姿のドット絵）。その step で積んだ行を待つ（積んでから最大150秒）。
    // その日の絵を描いているあいだに描き上がっていることが多い。間に合わなければ絵なし（動画と本文）。
    const spriteImage = await buildScheduledSpriteImage(sprite);

    const request = buildGoodNightPostRequest({
      generated,
      image,
      sprite: spriteImage,
      nightVideo: nightVideo ? { uri: nightVideo.post_uri, cid: nightVideo.post_cid } : null,
    });
    const results = await publish(request);
    const fedi = results.fedi;
    const fediText = request.contentByTarget?.fedi?.text;
    if (fedi && fediText) {
      await recordFediScheduledPost("good-night", () => setFediScheduledPostContext({
        noteId: fedi.uri,
        text: fediText,
      }));
    }
    if (results.bsky || results.nagi) {
      // 振り返った答えは翌日へ持ち越さない（朝の質問が出なかった日に前日の答えを読まない）。
      if (morningQuestion) {
        await MemoryService.clearQuestionAnswerSummaries().catch((error) =>
          console.error("[ERROR][BIO] Failed to clear morning question answers:", error),
        );
      }
      await rememberOwnPost({
        kind: "goodnight",
        text: generated.textJa,
        tomorrowJa: generated.tomorrowJa,
      });
    }
    if (results.bsky) {
      await MemoryService.setWhimsicalPostRoots([
        results.bsky.uri,
      ]);
      await MemoryService.setScheduledPostContext({
        uri: results.bsky.uri,
        text: `${generated.textJa}\n\n${generated.textEn}`,
      });
    }
    if (nightVideo && results.bsky?.nightVideoRepost) {
      await MemoryService.markNightVideoIntroduced(nightVideo.id, results.bsky.nightVideoRepost.uri)
        .catch((error) => console.error("[ERROR][GOOD_NIGHT] Failed to mark night video introduced:", error));
    }

    if (giftCandidates?.length && Object.keys(results).length > 0) {
      const selected = giftCandidates[generated.selectedGiftIndex ?? 0] ?? giftCandidates[0];
      await MemoryService.updateGiftStatus(selected.id, "introduced");
    }
  } finally {
    if (currentFollowers > 0) await MemoryService.setBotState("last_follower_count", currentFollowers);
    // リセットで日次カウンタが消える前に、その日の確定値を1行残す。
    // ここが bot-tan.com の推移グラフの唯一の供給源なので、失敗してもリセット自体は
    // 続けられるよう例外を飲む（1日欠けるだけで済ませる）。
    await snapshotDailyMetrics(currentFollowers).catch((error) =>
      console.error("[ERROR][BIO] Failed to snapshot daily metrics:", error),
    );
    await MemoryService.resetDailyStats();
    await MemoryService.clearPosts();
  }
}

/**
 * 日次リセットの直前に呼ぶ。Bluesky / Nagi / Fediverse / 共通をひとまとめの jsonb で残すので、
 * 指標が増えてもテーブル定義は変えなくてよい。
 */
async function snapshotDailyMetrics(currentFollowers: number) {
  const [daily, nagi, fedi] = await Promise.all([
    MemoryService.getDailyStats(),
    MemoryService.getNagiStats(),
    MemoryService.getFediStats(),
  ]);

  // クラウド（Gemini）とローカル（Ollama）は別カウンタ。合算しない。
  const rpd = daily.rpd ?? 0;
  const rpdError = daily.rpdError ?? 0;
  const requests = rpd + rpdError;
  const localRpd = daily.localRpd ?? 0;
  const localRpdError = daily.localRpdError ?? 0;
  const localRequests = localRpd + localRpdError;

  await MemoryService.saveDailyMetrics(jstDate(), {
    bsky: {
      currentFollowers,
      followers: daily.followers ?? 0,
      likes: daily.likes ?? 0,
      affirmations: daily.affirmationCount ?? 0,
      affirmedUsers: daily.uniqueAffirmationUserCount ?? 0,
      fortune: daily.fortune ?? 0,
      cheer: daily.cheer ?? 0,
      analysis: daily.analysis ?? 0,
      dj: daily.dj ?? 0,
      anniversary: daily.anniversary ?? 0,
      answer: daily.answer ?? 0,
    },
    nagi: {
      totalUsers: nagi.totalUsers,
      totalReactions: nagi.totalReactions,
      totalPosts: nagi.totalPosts,
      totalChannels: nagi.totalChannels,
    },
    fedi: {
      currentFollowers: fedi.currentFollowers,
      reactions: daily.fediReaction ?? 0,
      affirmations: daily.fediAffirmation ?? 0,
      affirmedUsers: daily.uniqueFediAffirmationUserCount ?? 0,
      fortune: daily.fediFortune ?? 0,
      analysis: daily.fediAnalysis ?? 0,
    },
    common: {
      // aiRequests は移行前からクラウド(Gemini)のみを数えている。推移の意味を変えない
      // ため、ローカル分は合算せず別キーで足す。
      aiRequests: rpd,
      aiErrors: rpdError,
      aiErrorRate: requests > 0 ? rpdError / requests : 0,
      localAiRequests: localRpd,
      localAiErrors: localRpdError,
      localAiErrorRate: localRequests > 0 ? localRpdError / localRequests : 0,
    },
  });
}
