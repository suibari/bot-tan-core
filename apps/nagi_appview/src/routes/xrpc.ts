import { Router } from "express";
import { createRateLimit } from "../middleware/rateLimit.js";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  optionalServiceAuth,
  requiredServiceAuth,
} from "../auth/serviceAuth.js";
import {
  createSsoTicket,
  isAllowedAudience,
  ssoTicketEnabled,
} from "../services/ssoTicket.js";
import {
  MAX_SINCE_TRAILING,
  getTimeline,
  getTimelineSince,
  parseFeedPosition,
  type GetTimelineOptions,
} from "../queries/timeline.js";
import { searchPostsByText, type SearchMode } from "../queries/search.js";
import { normalizeTag } from "../queries/tags.js";
import { getActorProfile, getReactedFeed } from "../queries/profile.js";
import {
  getProfiles,
  parseProfileActors,
  resolveActorDid,
  searchActors,
} from "../queries/actors.js";
import { searchTags } from "../queries/tagSuggestions.js";
import { getThread } from "../queries/thread.js";
import { listIndexableBlogs } from "../queries/indexableBlogs.js";
import {
  getNotifications,
  getUnreadCount,
  updateSeen,
} from "../queries/notifications.js";
import { getDiaries, setPostMood } from "../queries/diaries.js";
import {
  cancelBlueskyMoodImport,
  deleteBlueskyMoodImport,
  getBlueskyMoodImport,
  startBlueskyMoodImport,
} from "../services/blueskyMoodImport.js";
import { getRadioHistory, getRadioTrack, markRadioSeen } from "../queries/radio.js";
import { ackHomeDigest, getHomeDigestView, recordHomeView } from "../services/homeDigest/store.js";
import { getChronicle } from "../queries/chronicle.js";
import {
  getAdventCalendar,
  getAdventPresent,
  parseAdventPresentToken,
  parseAdventYear,
} from "../queries/advent.js";
import { getWrapped, parseWrappedYear, putWrappedShare } from "../queries/wrapped.js";
import {
  drawGuestOmikuji,
  drawOmikuji,
  getOmikuji,
  getOmikujiBoardForRequest,
  parseOmikujiYear,
  tieOmikuji,
} from "../queries/omikuji.js";
import { startOmikujiComment } from "../services/omikujiComment.js";
import { parsePreviewFlag } from "../services/seasonPreview.js";
import {
  getNewsByDay,
  getNewsItemByRkey,
  getPositiveNews,
  isNewsCategory,
  parseNewsDay,
  getRecommendedNews,
  getSimilarNews,
  listIndexableNews,
  searchNews,
} from "../queries/positiveNews.js";
import {
  invalidateInstallation,
  invalidateOwnSubscription,
  refreshSubscription,
  upsertSubscription,
} from "../queries/pushSubscriptions.js";
import { normalizePushLocale } from "../services/pushPayload.js";
import { translatePost, translatePosts } from "../services/translation.js";
import { generatePostAssist } from "../services/postAssist.js";
import { suggestEmojis } from "../services/emojiSuggest.js";
import { generateTrilinesAssist } from "../services/trilinesAssist.js";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import { deleteAccountData } from "../services/deleteAccountData.js";
import { registerViewer } from "../services/registration.js";
import {
  abortPrivateSpaceMigration,
  beginPrivateSpaceMigration,
  exportPrivateData,
  getPrivateSpaceStatus,
} from "../privateSpace/storage.js";
import {
  completePrivateSpaceMigration,
  confirmSpaceRegistration,
  handleSpaceNotice,
  syncPrivateSpace,
} from "../privateSpace/sync.js";
import {
  getAppIcon,
  getLinkMetadata,
  getLinkThumbnail,
} from "../services/linkMetadata.js";
import {
  getEmoji,
  getOperatorHiddenEmojis,
  searchEmojis,
  searchEmojisSemantic,
} from "../services/emoji.js";
import {
  getEmojiExplanations,
  getEmojiGuide,
  parseGuideLimits,
} from "../services/emojiExplanations.js";
import { resolveLexicon } from "../queries/resolveLexicon.js";
import { getMutesView, setMute } from "../queries/mutes.js";
import {
  getPrivateList,
  setPrivateListMember,
} from "../queries/privateList.js";
import { getPreferences, putPreferences } from "../queries/preferences.js";
import {
  createKossoriPost,
  deleteKossoriPost,
} from "../queries/kossoriPosts.js";
import {
  deleteBookmark,
  deleteBookmarkFolder,
  getBookmarkFolders,
  getBookmarks,
  getBookmarkStates,
  putBookmark,
  putBookmarkFolder,
} from "../queries/bookmarks.js";
import { createReport, getReactionSenders } from "../queries/reports.js";
import { getEmojiComments, getEmojiExplanationHistory } from "../queries/emojiComments.js";
import { reportEmojiExplanation } from "../services/emojiExplanationReports.js";
import { getEmojiCard } from "../services/emojiCard.js";
import { getAnnouncementReactions, parseAnnouncementUris } from "../queries/announcements.js";
import { announcementViews, approvedAnnouncements } from "../services/announcementCatalog.js";
import { getMyNagi } from "../queries/myNagi.js";
import {
  claimAnniversaryCards,
  drawCard,
  drawGuestCard,
  getCards,
} from "../queries/cards.js";
import {
  getZenkatsu,
  getZenkatsuDeck,
  resetZenkatsuForDev,
} from "../queries/zenkatsu.js";
import { getCardNews } from "../queries/cardNews.js";
import {
  donateCards,
  getCardBoard,
  putCardWant,
  takeBoardCard,
} from "../queries/cardBoard.js";
import { getNewsQuotes } from "../queries/newsQuotes.js";
import {
  createEmojiGeneration,
  getEmojiGenerations,
} from "../services/emojiGeneration.js";
import { loadPersonalizationContext } from "../queries/personalizedFeed.js";
import { getRecommended } from "../queries/recommended.js";

/** 全肯定ニュースの動的枠の件数。一覧の頭に置くので、多いと時系列が押し下げられる。 */
import {
  deleteDraft,
  getDraft,
  getDrafts,
  putDraft,
} from "../queries/drafts.js";
import { getProfileWebsiteCard } from "../services/profileWebsite.js";
import { getProfileApps } from "../services/profileApps.js";
import { config, perApiInstance } from "../config.js";
import {
  getMyNewsSubmissions,
  getNewsSubmissionPreview,
  requestNewsReview,
} from "../services/userNewsSubmissions.js";
import {
  ensurePdsRecord,
  isReconcilableCollection,
} from "../ingest/reconcileRepo.js";
import { prioritizeReconcile } from "../ingest/reconcileWorker.js";
import { requestAppsCheck } from "../ingest/actorAppsWorker.js";
import { parseRecordUri } from "../ingest/recordUri.js";
import {
  createGuestAffirmation,
  deleteGuestAffirmation,
  getGuestAffirmation,
} from "../queries/guestAffirmations.js";
export const xrpc = Router();
const limit = (value: unknown) =>
  Math.min(100, Math.max(1, Number(value ?? 50) || 50));
// 索引用の列挙だけは 200 件単位で回す。共有の limit() は上限 100 なので別に持つ
// （ビルドが1回で舐める件数が倍になると、往復も倍の速さで減る）。
const indexableNewsLimit = (value: unknown) =>
  Math.min(200, Math.max(1, Number(value ?? 200) || 200));

const pushSubscriptionInput = (body: any) => {
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  if (
    typeof endpoint !== "string" ||
    !endpoint.startsWith("https://") ||
    endpoint.length > 4096 ||
    typeof p256dh !== "string" ||
    !p256dh ||
    p256dh.length > 512 ||
    typeof auth !== "string" ||
    !auth ||
    auth.length > 512
  ) {
    throw new ApiError(400, "invalid_request", "Invalid push subscription");
  }
  return { endpoint, keys: { p256dh, auth } };
};

const pushInstallationInput = (body: any) => {
  const installationId = body?.installationId;
  const capability = body?.capability;
  if (
    typeof installationId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      installationId,
    ) ||
    typeof capability !== "string" ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(capability)
  ) {
    throw new ApiError(400, "invalid_request", "Invalid push installation");
  }
  return { installationId, capability };
};

// DIDを持たない利用者向け。既存のこっそり投稿APIの認証は緩めず、短命な返信ジョブだけを
// 別の低レート経路で受ける。本文はタイムライン・検索へ取り込まれない。
const guestAffirmationLimiter = createRateLimit(config.rateLimitEnabled, {
  windowMs: 10 * 60_000,
  limit: 10,
});
const guestCardLimiter = createRateLimit(config.rateLimitEnabled, {
  windowMs: 10 * 60_000,
  limit: 30,
});
const GUEST_OMIKUJI_WINDOW_MS = 10 * 60_000;
// express-rate-limit が持つ express の型と、アプリ側の型の版がずれるので構造で受ける（middleware/rateLimit.ts）。
const guestOmikujiLocals = (res: unknown) =>
  (res as { locals: { guestOmikujiStarted?: boolean; guestOmikujiLimitedMs?: number } }).locals;
// ゲストのおみくじ。1回引くと解説を待つポーリングが続くので、リクエストではなく「新しく書き始めた回数」を
// IP ごとに数える。枠を超えても弾かずに印だけ付け、書き始めてある紙は受け取れるようにする。
const guestOmikujiLimiter = createRateLimit(config.rateLimitEnabled, {
  windowMs: GUEST_OMIKUJI_WINDOW_MS,
  limit: perApiInstance(20),
  // 印を付けて通すだけなので、枠のヘッダーと Retry-After を 200 の応答に載せない。
  standardHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => !guestOmikujiLocals(res).guestOmikujiStarted,
  handler: (req, res, next) => {
    const resetTime = (req as unknown as { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
    guestOmikujiLocals(res).guestOmikujiLimitedMs = resetTime
      ? resetTime.getTime() - Date.now()
      : GUEST_OMIKUJI_WINDOW_MS;
    (next as () => void)();
  },
});
xrpc.post(
  `/${NAGI.createGuestAffirmation}`,
  guestAffirmationLimiter,
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await createGuestAffirmation(req.body));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(`/${NAGI.getGuestAffirmation}`, async (req, res, next) => {
  try {
    res
      .set("Cache-Control", "private, no-store")
      .json(await getGuestAffirmation(req.body));
  } catch (error) {
    next(error);
  }
});
xrpc.post(`/${NAGI.deleteGuestAffirmation}`, async (req, res, next) => {
  try {
    res
      .set("Cache-Control", "private, no-store")
      .json(await deleteGuestAffirmation(req.body));
  } catch (error) {
    next(error);
  }
});
/**
 * 検索の 🔍一致 / botたんの気まぐれ の出し分け。未知の値は 400 にせず従来の hybrid に倒す
 * （古いクライアントや手打ちの URL を壊さない）。
 */
/**
 * 時系列の一覧を、通常（cursor で新しい順）か、位置（since）から古い順かで引く。
 * since は「前回の続きへ」で保存位置へ直接移るためのもの（docs/nagi-api.md）。
 * 除外の条件は両方とも timelineQuery で同じものを使う。
 */
async function timelineOrSince(
  query: Record<string, unknown>,
  opts: Omit<GetTimelineOptions, "limit" | "cursor">,
) {
  const base = { ...opts, limit: limit(query.limit) };
  if (query.since === undefined) {
    if (query.trailing !== undefined)
      throw new ApiError(400, "invalid_request", "trailing requires since");
    return getTimeline({ ...base, cursor: String(query.cursor ?? "") || undefined });
  }
  if (query.cursor !== undefined && query.cursor !== "")
    throw new ApiError(400, "invalid_request", "since cannot be combined with cursor");
  const since = parseFeedPosition(query.since);
  if (!since) throw new ApiError(400, "invalid_request", "since is not a valid position");
  const trailingRaw = query.trailing ?? "0";
  const trailing = typeof trailingRaw === "string" && /^\d{1,3}$/.test(trailingRaw)
    ? Number(trailingRaw)
    : NaN;
  if (!(trailing >= 0 && trailing <= MAX_SINCE_TRAILING))
    throw new ApiError(
      400,
      "invalid_request",
      `trailing must be an integer from 0 to ${MAX_SINCE_TRAILING}`,
    );
  return getTimelineSince({ ...base, since, trailing });
}

const searchMode = (value: unknown): SearchMode => {
  const raw = String(value ?? "");
  return raw === "exact" || raw === "semantic" ? raw : "hybrid";
};

xrpc.get(
  `/${NAGI.getDrafts}`,
  requiredServiceAuth(NAGI.getDrafts),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getDrafts(req.viewerDid!));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.get(
  `/${NAGI.getDraft}`,
  requiredServiceAuth(NAGI.getDraft),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getDraft(req.viewerDid!, req.query.id));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(
  `/${NAGI.putDraft}`,
  requiredServiceAuth(NAGI.putDraft),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await putDraft(req.viewerDid!, req.body));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(
  `/${NAGI.deleteDraft}`,
  requiredServiceAuth(NAGI.deleteDraft),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await deleteDraft(req.viewerDid!, req.body?.id));
    } catch (error) {
      next(error);
    }
  },
);

xrpc.get(
  `/${NAGI.getHomeTimeline}`,
  requiredServiceAuth(NAGI.getHomeTimeline),
  async (req, res, next) => {
    try {
      const data = await timelineOrSince(req.query, {
        viewerDid: req.viewerDid!,
        homeDid: req.viewerDid!,
        group: true,
      });
      // ホームの先頭（または「前回の続きへ」）を読んだら、おるすばんbotたんの「見た」位置を進める（#423）。
      // 続きのページ（cursor）は先頭を読んだ後なので数えない。記録の失敗で TL を落とさない。
      if (!req.query.cursor)
        void recordHomeView(req.viewerDid!).catch((error) =>
          console.warn("[WARN][HOME_DIGEST] failed to record home view", error instanceof Error ? error.message : error),
        );
      res.set("Cache-Control", "private, no-store").json(data);
    } catch (e) {
      next(e);
    }
  },
);

// こっそり投稿は PDS レコードにせず AppView だけが持つので、com.atproto.repo.createRecord
// ではなくここを通す。ミュートや非公開リストと同じ「他人に見せてはならないデータ」の扱い。
xrpc.post(
  `/${NAGI.createKossoriPost}`,
  requiredServiceAuth(NAGI.createKossoriPost),
  async (req, res, next) => {
    try {
      const created = await createKossoriPost(req.viewerDid!, req.body ?? {});
      res.set("Cache-Control", "private, no-store").json(created);
    } catch (e) {
      next(e);
    }
  },
);

xrpc.post(
  `/${NAGI.deleteKossoriPost}`,
  requiredServiceAuth(NAGI.deleteKossoriPost),
  async (req, res, next) => {
    try {
      const uri = req.body?.uri;
      if (typeof uri !== "string")
        throw new ApiError(400, "invalid_request", "uri is required");
      res
        .set("Cache-Control", "private, no-store")
        .json(await deleteKossoriPost(req.viewerDid!, uri));
    } catch (e) {
      next(e);
    }
  },
);

// 運営からのお知らせ。全員に同じ内容を返し、閉じたかどうかは getPreferences で返す。
xrpc.get(`/${NAGI.getAnnouncements}`, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "public, max-age=60").json({
      announcements: await announcementViews(approvedAnnouncements(), config.botDid),
    });
  } catch (e) {
    next(e);
  }
});
// お知らせのリアクション。
xrpc.get(
  `/${NAGI.getAnnouncementReactions}`,
  optionalServiceAuth(NAGI.getAnnouncementReactions),
  async (req, res, next) => {
    try {
      const uris = parseAnnouncementUris(req.query.uris);
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=15",
        )
        .json(await getAnnouncementReactions(uris, req.viewerDid));
    } catch (e) {
      next(e);
    }
  },
);
// リアクションの通報で選ぶ送り手（所有者だけ）。
xrpc.get(
  `/${NAGI.getReactionSenders}`,
  requiredServiceAuth(NAGI.getReactionSenders),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getReactionSenders(req.viewerDid!, String(req.query.uri ?? "")));
    } catch (e) {
      next(e);
    }
  },
);
// 絵文字の解説の報告（nagi_client #480）。解説は消さず、運営の確認の一覧に載せる。
xrpc.post(
  `/${NAGI.reportEmojiExplanation}`,
  requiredServiceAuth(NAGI.reportEmojiExplanation),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await reportEmojiExplanation(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
// 投稿・リアクションの通報とフィードバック。運営の Discord にだけ届く。
xrpc.post(
  `/${NAGI.createReport}`,
  requiredServiceAuth(NAGI.createReport),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await createReport(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);

xrpc.post(
  `/${NAGI.ensureRecord}`,
  requiredServiceAuth(NAGI.ensureRecord),
  async (req, res, next) => {
    try {
      const uri = req.body?.uri;
      const expectedCid = req.body?.cid;
      if (typeof uri !== "string" || typeof expectedCid !== "string")
        throw new ApiError(400, "invalid_request", "uri and cid are required");
      const parsed = parseRecordUri(uri);
      if (!parsed)
        throw new ApiError(400, "invalid_request", "Invalid record URI");
      const { did, collection, rkey } = parsed;
      if (did !== req.viewerDid)
        throw new ApiError(403, "forbidden", "Record owner does not match");
      if (!isReconcilableCollection(did, collection))
        throw new ApiError(
          400,
          "invalid_request",
          "Collection is not supported",
        );

      const ensured = await ensurePdsRecord(did, collection, rkey);
      if (ensured.status === "present" && ensured.record.uri !== uri)
        throw new ApiError(
          409,
          "invalid_record",
          "PDS returned a different record URI",
        );
      prioritizeReconcile(did);
      // 削除直後の呼び出しでは PDS にレコードが無い。AppView 側は削除を適用済みなので
      // 「PDS と一致した」意味で indexed を返し、cid は入力値をそのまま返す
      // （lexicon が cid 必須のため。スキーマを変えず削除も同じ経路で扱えるようにする）。
      res.set("Cache-Control", "private, no-store").json({
        uri,
        cid: ensured.status === "present" ? ensured.record.cid : expectedCid,
        indexed: true,
      });
    } catch (e) {
      next(e);
    }
  },
);
for (const [nsid, affirmation] of [
  [NAGI.getTimeline, false],
  [NAGI.getAffirmation, true],
] as const)
  xrpc.get(`/${nsid}`, optionalServiceAuth(nsid), async (req, res, next) => {
    try {
      const data = await timelineOrSince(req.query, {
        viewerDid: req.viewerDid,
        affirmation,
        // 会話グループ化はメイン共有TLのみ。全肯定TLは Phase 2 まで従来表示。
        group: !affirmation,
      });
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=15",
        )
        .json(data);
    } catch (e) {
      next(e);
    }
  });
xrpc.get(
  `/${NAGI.getRecommended}`,
  optionalServiceAuth(NAGI.getRecommended),
  async (req, res, next) => {
    try {
      const data = await getRecommended({
        limit: limit(req.query.limit),
        cursor: String(req.query.cursor ?? "") || undefined,
        viewerDid: req.viewerDid,
      });
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=15",
        )
        .json(data);
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getThread}`,
  optionalServiceAuth(NAGI.getThread),
  async (req, res, next) => {
    try {
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=15",
        )
        .json(await getThread(String(req.query.uri ?? ""), req.viewerDid));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.listIndexableBlogs}`,
  optionalServiceAuth(NAGI.listIndexableBlogs),
  async (req, res, next) => {
    try {
      const page = await listIndexableBlogs({
        limit: Math.min(200, Math.max(1, Number(req.query.limit ?? 200) || 200)),
        cursor: String(req.query.cursor ?? "") || undefined,
        ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
      });
      // 閲覧者付きはミュートで絞った本人専用の一覧なので、共有キャッシュに載せない。
      res
        .set("Cache-Control", req.viewerDid ? "private, no-store" : "public, max-age=60")
        .json(page);
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getProfile}`,
  optionalServiceAuth(NAGI.getProfile),
  async (req, res, next) => {
    try {
      const actorParam = String(req.query.actor ?? "");
      if (!actorParam)
        throw new ApiError(400, "invalid_request", "actor is required");
      const actor = await resolveActorDid(actorParam, { includeInactive: true });
      const filter = String(req.query.filter ?? "posts");
      if (!["posts", "replies", "media", "reactions"].includes(filter))
        throw new ApiError(400, "invalid_request", "Invalid filter");
      const cursor = String(req.query.cursor ?? "") || undefined;
      const group = String(req.query.group ?? "false") === "true";
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      const [profile, feed] = await Promise.all([
        getActorProfile(actor, lang),
        filter === "reactions"
          ? getReactedFeed({
              actorDid: actor,
              limit: limit(req.query.limit),
              cursor,
              viewerDid: req.viewerDid,
              lang,
            })
          : getTimeline({
              limit: limit(req.query.limit),
              cursor,
              actorDid: actor,
              viewerDid: req.viewerDid,
              filter: filter as "posts" | "replies" | "media",
              group,
            }),
      ]);
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=15",
        )
        .json({ profile, feed });
      // 応答は保存済みの判定で返し、古ければ裏で見直す。続きの読み込みは開いたうちに入れない。
      if (!cursor)
        void requestAppsCheck(actor).catch((error) =>
          console.error("[ERROR][ACTOR_APPS] failed to request a check", error),
        );
    } catch (e) {
      next(e);
    }
  },
);
// フォロー取り込みの候補照合。返すのは公開プロフィールの一部だけで閲覧者に依らないが、
// getProfile と同じく service auth 付きなら private にする。
xrpc.get(
  `/${NAGI.getProfiles}`,
  optionalServiceAuth(NAGI.getProfiles),
  async (req, res, next) => {
    try {
      const actors = parseProfileActors(req.query.actors);
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(await getProfiles(actors));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(`/${NAGI.getProfileWebsite}`, async (req, res, next) => {
  try {
    const actorParam = String(req.query.actor ?? "");
    if (!actorParam)
      throw new ApiError(400, "invalid_request", "actor is required");
    const did = await resolveActorDid(actorParam);
    const card = await getProfileWebsiteCard(did);
    res.set("Cache-Control", "public, max-age=60").json({ card });
  } catch (e) {
    next(e);
  }
});
xrpc.get(`/${NAGI.getProfileApps}`, async (req, res, next) => {
  try {
    const actorParam = String(req.query.actor ?? "");
    if (!actorParam)
      throw new ApiError(400, "invalid_request", "actor is required");
    const did = await resolveActorDid(actorParam);
    res
      .set("Cache-Control", "public, max-age=60")
      .json({ apps: await getProfileApps(did) });
  } catch (e) {
    next(e);
  }
});
xrpc.get(
  `/${NAGI.searchPosts}`,
  optionalServiceAuth(NAGI.searchPosts),
  async (req, res, next) => {
    try {
      // 自由文検索(q)を優先。無ければ従来のタグ検索(tag)にフォールバック。
      const q = String(req.query.q ?? "")
        .trim()
        .slice(0, 200);
      const tag = normalizeTag(String(req.query.tag ?? ""));
      if (!q && !tag) {
        throw new ApiError(400, "invalid_request", "q or tag is required");
      }
      const cacheControl = req.viewerDid
        ? "private, no-store"
        : "public, max-age=15";
      if (q) {
        // 検索の結果は時系列で並ばないので、位置からは引けない。
        if (req.query.since !== undefined)
          throw new ApiError(400, "invalid_request", "since requires tag, not q");
        res.set("Cache-Control", cacheControl).json(
          await searchPostsByText({
            q,
            mode: searchMode(req.query.mode),
            limit: limit(req.query.limit),
            cursor: String(req.query.cursor ?? "") || undefined,
            viewerDid: req.viewerDid!,
          }),
        );
        return;
      }
      res.set("Cache-Control", cacheControl).json(
        await timelineOrSince(req.query, {
          tag,
          viewerDid: req.viewerDid,
          searchResults: true,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.searchEmojis}`,
  optionalServiceAuth(NAGI.searchEmojis),
  async (req, res, next) => {
    try {
      const q = String(req.query.q ?? "").slice(0, 64) || undefined;
      // 意味検索は検索語があるときだけ。空なら従来の新着一覧（ページングあり）。
      const semantic = req.query.semantic === "true" && q;
      res.set("Cache-Control", "public, max-age=60").json(
        semantic
          ? await searchEmojisSemantic({
              q,
              limit: limit(req.query.limit),
              includeUnicode: req.query.includeUnicode === "true",
              preferRepo: String(req.query.preferRepo ?? "") || undefined,
            })
          : await searchEmojis({
              q,
              repo: String(req.query.repo ?? "") || undefined,
              excludeRepo: String(req.query.excludeRepo ?? "") || undefined,
              limit: limit(req.query.limit),
              cursor: String(req.query.cursor ?? "") || undefined,
            }),
      );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getEmoji}`,
  optionalServiceAuth(NAGI.getEmoji),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "public, max-age=60")
        .json(await getEmoji(String(req.query.uri ?? "")));
    } catch (e) {
      next(e);
    }
  },
);
// 解説を含む応答（照会・ずかん・「くわしく」）は、ブラウザに持たせても毎回確かめさせる（nagi_client #480）。
// 解説は運営の承認・作り直し・取り下げでいつでも変わり、max-age で持たせると、変わった後もホバーだけが
// 古い解説を出し続けた。Express が付ける ETag で、変わっていなければ 304 で返す。
const EMOJI_EXPLANATION_CACHE_CONTROL = "no-cache";
// 絵文字の解説（nagi_client #480）。ホバー・長押しのたびに引くので、まとめて引けるようにする。
xrpc.get(
  `/${NAGI.getEmojiExplanations}`,
  optionalServiceAuth(NAGI.getEmojiExplanations),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", EMOJI_EXPLANATION_CACHE_CONTROL)
        .json(await getEmojiExplanations(req.query.uris));
    } catch (e) {
      next(e);
    }
  },
);
// えもじずかんのコメント（#386、docs/emoji-explanation-records.md 7.3節）。認証は任意で、認証した閲覧者には
// ミュートした人のコメントを除いて返すので、その応答は共有キャッシュに載せない。書いた直後に見えるよう、
// 未認証の共有キャッシュも短くする。
xrpc.get(
  `/${NAGI.getEmojiComments}`,
  optionalServiceAuth(NAGI.getEmojiComments),
  async (req, res, next) => {
    try {
      const result = await getEmojiComments({
        uri: req.query.uri,
        limit: req.query.limit,
        cursor: req.query.cursor,
        ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
      });
      res
        .set("Cache-Control", req.viewerDid ? "private, no-store" : "public, max-age=30")
        .json(result);
    } catch (e) {
      next(e);
    }
  },
);
// 区切りから開く前の解説（#386）。閲覧者に依らないので認証は不要。運営の取り下げが早く効くよう短めにする。
xrpc.get(`/${NAGI.getEmojiExplanationHistory}`, async (req, res, next) => {
  try {
    res
      .set("Cache-Control", "public, max-age=60")
      .json(await getEmojiExplanationHistory(req.query.uri, req.query.cid));
  } catch (e) {
    next(e);
  }
});
// えもじずかん（nagi_client #481）。新着とよく使われている絵文字。解説を含むので照会と同じく毎回確かめさせる。
xrpc.get(
  `/${NAGI.getEmojiGuide}`,
  optionalServiceAuth(NAGI.getEmojiGuide),
  async (req, res, next) => {
    try {
      const limits = parseGuideLimits(req.query);
      res.set("Cache-Control", EMOJI_EXPLANATION_CACHE_CONTROL).json(await getEmojiGuide(limits));
    } catch (e) {
      next(e);
    }
  },
);
// えもじずかんの「くわしく」1枚分（#381）。絵文字・作者・解説・似た絵文字を1回で返す。解説を含むので
// 照会と同じく毎回確かめさせる。
xrpc.get(
  `/${NAGI.getEmojiCard}`,
  optionalServiceAuth(NAGI.getEmojiCard),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", EMOJI_EXPLANATION_CACHE_CONTROL)
        .json(await getEmojiCard(req.query.uri));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getOperatorHiddenEmojis}`,
  optionalServiceAuth(NAGI.getOperatorHiddenEmojis),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "public, max-age=60")
        .json(await getOperatorHiddenEmojis(req.query.uris));
    } catch (e) {
      next(e);
    }
  },
);
// 任意アプリ連携のためのスキーマ解決。認証不要の公開クエリ（PDS プロキシを経由せず
// AppView へ直接呼ばれる）。DNS 解決を伴うため専用のレート制限を掛ける。
const resolveLexiconLimiter = createRateLimit(config.rateLimitEnabled, {
  windowMs: 60_000,
  limit: 30,
});
xrpc.get(
  `/${NAGI.resolveLexicon}`,
  resolveLexiconLimiter,
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "public, max-age=300")
        .json(await resolveLexicon(String(req.query.nsid ?? "")));
    } catch (e) {
      next(e);
    }
  },
);
// アプリのアイコン（favicon）解決。外部ページを fetch するので同じレート制限を掛ける。
// 連携設定時に1回だけ呼ばれ、結果は appLinks レコードへ保存される想定。
xrpc.get(
  `/${NAGI.getAppIcon}`,
  resolveLexiconLimiter,
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "public, max-age=3600")
        .json(await getAppIcon(String(req.query.url ?? "")));
    } catch (e) {
      next(e);
    }
  },
);
// 日記は本人だけが読む。requiredServiceAuth が検証した viewerDid と actor が一致しなければ
// getDiaries が 403 を返す（日付や件数も含めて、他人には何も返さない）。
xrpc.get(
  `/${NAGI.getDiaries}`,
  requiredServiceAuth(NAGI.getDiaries),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await getDiaries({
            actor: String(req.query.actor ?? ""),
            month: String(req.query.month ?? "") || undefined,
            from: String(req.query.from ?? "") || undefined,
            to: String(req.query.to ?? "") || undefined,
            limit: limit(req.query.limit),
            cursor: String(req.query.cursor ?? "") || undefined,
            moods: req.query.moods === "true",
            blueskyMoods: req.query.blueskyMoods === "true",
            viewerDid: req.viewerDid!,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
// 感情グラフの点を本人が直す。自分の投稿以外は setPostMood が 404 を返す。
xrpc.post(
  `/${NAGI.setPostMood}`,
  requiredServiceAuth(NAGI.setPostMood),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await setPostMood(req.viewerDid!, req.body ?? {}));
    } catch (e) {
      next(e);
    }
  },
);
// Bluesky の過去投稿から感情グラフの初期表示を作る（オプトイン、nagi_client#365）。
// どれも認証した本人の分だけを扱い、actor は受け取らない。
xrpc.get(
  `/${NAGI.getBlueskyMoodImport}`,
  requiredServiceAuth(NAGI.getBlueskyMoodImport),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await getBlueskyMoodImport(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.startBlueskyMoodImport}`,
  requiredServiceAuth(NAGI.startBlueskyMoodImport),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await startBlueskyMoodImport(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.cancelBlueskyMoodImport}`,
  requiredServiceAuth(NAGI.cancelBlueskyMoodImport),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await cancelBlueskyMoodImport(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.deleteBlueskyMoodImport}`,
  requiredServiceAuth(NAGI.deleteBlueskyMoodImport),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await deleteBlueskyMoodImport(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
// DJはこっそり投稿を材料にする可能性があるため、匿名・他人への取得を許さない。
xrpc.get(
  `/${NAGI.getRadioTrack}`,
  requiredServiceAuth(NAGI.getRadioTrack),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await getRadioTrack(req.viewerDid!));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.get(
  `/${NAGI.getRadioHistory}`,
  requiredServiceAuth(NAGI.getRadioHistory),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await getRadioHistory(req.viewerDid!, {
        cursor: String(req.query.cursor ?? "") || undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      }));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(
  `/${NAGI.markRadioSeen}`,
  requiredServiceAuth(NAGI.markRadioSeen),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(
        await markRadioSeen(req.viewerDid!, String(req.body?.slotKey ?? "")),
      );
    } catch (error) {
      next(error);
    }
  },
);
// おるすばんbotたん（#423）。ホームと同じく本人だけが読む。
xrpc.get(
  `/${NAGI.getHomeDigest}`,
  requiredServiceAuth(NAGI.getHomeDigest),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store").json(await getHomeDigestView(req.viewerDid!));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(
  `/${NAGI.ackHomeDigest}`,
  requiredServiceAuth(NAGI.ackHomeDigest),
  async (req, res, next) => {
    try {
      await ackHomeDigest(req.viewerDid!, {
        digestId: String(req.body?.digestId ?? ""),
        coveredUntil: String(req.body?.coveredUntil ?? ""),
      });
      res.set("Cache-Control", "private, no-store").json({});
    } catch (error) {
      next(error);
    }
  },
);
// 年表も日記と同じく本人だけが読む。getChronicle が actor !== viewerDid を 403 にする。
xrpc.get(
  `/${NAGI.getChronicle}`,
  requiredServiceAuth(NAGI.getChronicle),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await getChronicle({
            actor: String(req.query.actor ?? ""),
            limit: limit(req.query.limit),
            cursor: String(req.query.cursor ?? "") || undefined,
            lang,
            viewerDid: req.viewerDid!,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getPositiveNews}`,
  optionalServiceAuth(NAGI.getPositiveNews),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      const cursor = String(req.query.cursor ?? "") || undefined;
      const page = await getPositiveNews({
        limit: Math.min(20, limit(req.query.limit)),
        cursor,
        lang,
        viewerDid: req.viewerDid,
      });
      // 動的枠は1ページ目だけ。items は時系列のまま（未読判定が items[0] に依存している）。
      const context = cursor
        ? null
        : await loadPersonalizationContext(req.viewerDid);
      const recommended = context
        ? await getRecommendedNews({
            viewerDid: req.viewerDid!,
            lang,
            mutes: context.mutes,
            isAdult: context.isAdult,
          })
        : [];
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(recommended.length ? { ...page, recommended } : page);
    } catch (e) {
      next(e);
    }
  },
);
// パーマリンク。プリレンダ済みでない記事（公開直後）へ直接来たときのクライアント描画用で、
// ビルドは listIndexableNews が返す一覧から引くのでここを叩かない。
xrpc.get(
  `/${NAGI.getNewsItem}`,
  optionalServiceAuth(NAGI.getNewsItem),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      const item = await getNewsItemByRkey({
        rkey: String(req.query.rkey ?? ""),
        lang,
        viewerDid: req.viewerDid,
      });
      if (!item) throw new ApiError(404, "not_found", "News not found");
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=300",
        )
        .json(item);
    } catch (e) {
      next(e);
    }
  },
);
// パーマリンクの「似ているニュース」。公開コンテンツなので未認証でも返す。
xrpc.get(
  `/${NAGI.getSimilarNews}`,
  optionalServiceAuth(NAGI.getSimilarNews),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      const items = await getSimilarNews({
        rkey: String(req.query.rkey ?? ""),
        limit: Math.min(10, limit(req.query.limit ?? 4)),
        lang,
        viewerDid: req.viewerDid,
      });
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=300",
        )
        .json({ items });
    } catch (e) {
      next(e);
    }
  },
);
// パーマリンクの「みんなのコメント」。ニュースを引用した投稿と、ニュースを紹介した定期ポストへの返信を新しい順に。
xrpc.get(
  `/${NAGI.getNewsQuotes}`,
  optionalServiceAuth(NAGI.getNewsQuotes),
  async (req, res, next) => {
    try {
      const uri = String(req.query.uri ?? "");
      if (!uri.startsWith("at://"))
        throw new ApiError(400, "invalid_request", "uri is required");
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(
          await getNewsQuotes({
            uri,
            limit: Math.min(20, limit(req.query.limit ?? 10)),
            cursor: String(req.query.cursor ?? "") || undefined,
            viewerDid: req.viewerDid,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
// 索引対象の列挙。ビルド（prerender の entries と sitemap）専用で、ビューアを見ない。
xrpc.get(
  `/${NAGI.listIndexableNews}`,
  optionalServiceAuth(NAGI.listIndexableNews),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      res
        // ビューアを一切見ないので、サインイン中でも同じ公開レスポンスを返してよい。
        .set("Cache-Control", "public, max-age=300")
        .json(
          await listIndexableNews({
            limit: indexableNewsLimit(req.query.limit),
            cursor: String(req.query.cursor ?? "") || undefined,
            lang,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
// 日付（JST の暦日）ごとのニュース。`/news/day/YYYY-MM-DD` とカテゴリ別の遡りに使う。
xrpc.get(
  `/${NAGI.getNewsByDay}`,
  optionalServiceAuth(NAGI.getNewsByDay),
  async (req, res, next) => {
    try {
      const date = parseNewsDay(String(req.query.date ?? ""));
      if (!date)
        throw new ApiError(400, "invalid_request", "date must be YYYY-MM-DD");
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      const rawCategory = String(req.query.category ?? "");
      if (rawCategory && !isNewsCategory(rawCategory))
        throw new ApiError(400, "invalid_request", "unknown category");
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(
          await getNewsByDay({
            date,
            lang,
            category: rawCategory && isNewsCategory(rawCategory) ? rawCategory : undefined,
            viewerDid: req.viewerDid,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.searchNews}`,
  optionalServiceAuth(NAGI.searchNews),
  async (req, res, next) => {
    try {
      const q = String(req.query.q ?? "")
        .trim()
        .slice(0, 200);
      if (!q) throw new ApiError(400, "invalid_request", "q is required");
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(
          await searchNews({
            q,
            mode: searchMode(req.query.mode),
            limit: Math.min(20, limit(req.query.limit)),
            cursor: String(req.query.cursor ?? "") || undefined,
            lang,
            viewerDid: req.viewerDid,
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getNewsSubmissionPreview}`,
  requiredServiceAuth(NAGI.getNewsSubmissionPreview),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getNewsSubmissionPreview(String(req.query.url ?? "")));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.post(
  `/${NAGI.requestNewsReview}`,
  requiredServiceAuth(NAGI.requestNewsReview),
  async (req, res, next) => {
    try {
      const subject = req.body?.subject;
      if (
        !subject ||
        typeof subject.uri !== "string" ||
        typeof subject.cid !== "string"
      )
        throw new ApiError(
          400,
          "invalid_request",
          "subject StrongRef is required",
        );
      res
        .set("Cache-Control", "private, no-store")
        .json(await requestNewsReview(req.viewerDid!, subject));
    } catch (error) {
      next(error);
    }
  },
);
xrpc.get(
  `/${NAGI.getMyNewsSubmissions}`,
  requiredServiceAuth(NAGI.getMyNewsSubmissions),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await getMyNewsSubmissions(
            req.viewerDid!,
            Math.min(20, limit(req.query.limit)),
          ),
        );
    } catch (error) {
      next(error);
    }
  },
);
xrpc.get(`/${NAGI.searchActors}`, async (req, res, next) => {
  try {
    const query = String(req.query.q ?? "");
    res
      .set("Cache-Control", "public, max-age=15")
      .json(
        await searchActors(
          query,
          Math.min(20, limit(req.query.limit)),
          searchMode(req.query.mode),
        ),
      );
  } catch (e) {
    next(e);
  }
});
// 公開投稿のタグだけを数えるので認証不要。集計はプロセス内で数分キャッシュしている。
xrpc.get(`/${NAGI.searchTags}`, async (req, res, next) => {
  try {
    res
      .set("Cache-Control", "public, max-age=60")
      .json(
        await searchTags(
          String(req.query.q ?? ""),
          Math.min(20, limit(req.query.limit ?? 10)),
        ),
      );
  } catch (e) {
    next(e);
  }
});
xrpc.get(
  `/${NAGI.getNotifications}`,
  requiredServiceAuth(NAGI.getNotifications),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getNotifications(req.viewerDid!, limit(req.query.limit)));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getUnreadCount}`,
  requiredServiceAuth(NAGI.getUnreadCount),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getUnreadCount(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.updateSeen}`,
  requiredServiceAuth(NAGI.updateSeen),
  async (req, res, next) => {
    try {
      const seenAt = new Date(req.body.seenAt);
      if (Number.isNaN(seenAt.valueOf()))
        throw new ApiError(400, "invalid_request", "Invalid seenAt");
      res.json(await updateSeen(req.viewerDid!, seenAt));
    } catch (e) {
      next(e);
    }
  },
);
// ミュートは非公開情報。requiredServiceAuth により、JWT で本人だと証明できたリクエストに
// しか返さない（他ユーザーが誰かのミュート一覧を引く経路は存在しない）。
xrpc.get(
  `/${NAGI.getMutes}`,
  requiredServiceAuth(NAGI.getMutes),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getMutesView(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.setMute}`,
  requiredServiceAuth(NAGI.setMute),
  async (req, res, next) => {
    try {
      const subjectType = req.body?.subjectType;
      const subject = req.body?.subject;
      const muted = req.body?.muted;
      if (subjectType !== "actor" && subjectType !== "tag")
        throw new ApiError(400, "invalid_request", "Invalid subjectType");
      if (typeof subject !== "string" || !subject)
        throw new ApiError(400, "invalid_request", "subject is required");
      if (typeof muted !== "boolean")
        throw new ApiError(400, "invalid_request", "muted must be a boolean");
      res
        .set("Cache-Control", "private, no-store")
        .json(await setMute(req.viewerDid!, subjectType, subject, muted));
    } catch (e) {
      next(e);
    }
  },
);
// ホームリストは本人以外へ存在すら知らせない。owner DID は入力で受け取らず、
// requiredServiceAuth が検証した viewerDid だけを使用する。
xrpc.get(
  `/${NAGI.getPrivateList}`,
  requiredServiceAuth(NAGI.getPrivateList),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getPrivateList(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.setPrivateListMember}`,
  requiredServiceAuth(NAGI.setPrivateListMember),
  async (req, res, next) => {
    try {
      const memberDid = req.body?.memberDid;
      const included = req.body?.included;
      if (typeof memberDid !== "string" || !memberDid)
        throw new ApiError(400, "invalid_request", "memberDid is required");
      if (typeof included !== "boolean")
        throw new ApiError(
          400,
          "invalid_request",
          "included must be a boolean",
        );
      res
        .set("Cache-Control", "private, no-store")
        .json(await setPrivateListMember(req.viewerDid!, memberDid, included));
    } catch (e) {
      next(e);
    }
  },
);

// ブックマークは保存対象そのものが閲覧履歴なので、全経路を本人限定・no-store に固定する。
xrpc.get(
  `/${NAGI.getBookmarkFolders}`,
  requiredServiceAuth(NAGI.getBookmarkFolders),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      res
        .set("Cache-Control", "private, no-store")
        .json(await getBookmarkFolders(req.viewerDid!, lang));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.putBookmarkFolder}`,
  requiredServiceAuth(NAGI.putBookmarkFolder),
  async (req, res, next) => {
    try {
      const lang = req.body?.lang === "en" ? "en" : "ja";
      res.set("Cache-Control", "private, no-store").json(
        await putBookmarkFolder(req.viewerDid!, {
          id: typeof req.body?.id === "string" ? req.body.id : undefined,
          name: req.body?.name,
          lang,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.deleteBookmarkFolder}`,
  requiredServiceAuth(NAGI.deleteBookmarkFolder),
  async (req, res, next) => {
    try {
      if (typeof req.body?.id !== "string")
        throw new ApiError(400, "invalid_request", "id is required");
      res
        .set("Cache-Control", "private, no-store")
        .json(await deleteBookmarkFolder(req.viewerDid!, req.body.id));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.getBookmarkStates}`,
  requiredServiceAuth(NAGI.getBookmarkStates),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getBookmarkStates(req.viewerDid!, req.body?.uris));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getBookmarks}`,
  requiredServiceAuth(NAGI.getBookmarks),
  async (req, res, next) => {
    try {
      const lang = String(req.query.lang ?? "ja");
      if (lang !== "ja" && lang !== "en")
        throw new ApiError(400, "invalid_request", "lang must be ja or en");
      res.set("Cache-Control", "private, no-store").json(
        await getBookmarks({
          ownerDid: req.viewerDid!,
          folderId: String(req.query.folderId ?? "") || undefined,
          cursor: String(req.query.cursor ?? "") || undefined,
          limit: Math.min(30, limit(req.query.limit)),
          lang,
          q:
            String(req.query.q ?? "")
              .trim()
              .slice(0, 200) || undefined,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.putBookmark}`,
  requiredServiceAuth(NAGI.putBookmark),
  async (req, res, next) => {
    try {
      if (
        typeof req.body?.folderId !== "string" ||
        typeof req.body?.subjectUri !== "string"
      )
        throw new ApiError(
          400,
          "invalid_request",
          "folderId and subjectUri are required",
        );
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await putBookmark(
            req.viewerDid!,
            req.body.folderId,
            req.body.subjectUri,
          ),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.deleteBookmark}`,
  requiredServiceAuth(NAGI.deleteBookmark),
  async (req, res, next) => {
    try {
      if (typeof req.body?.subjectUri !== "string")
        throw new ApiError(400, "invalid_request", "subjectUri is required");
      res
        .set("Cache-Control", "private, no-store")
        .json(await deleteBookmark(req.viewerDid!, req.body.subjectUri));
    } catch (e) {
      next(e);
    }
  },
);
// 端末間で同期する設定。既読位置は「いつ何を読んだか」そのものなので、ミュートと同じく
// 本人以外へは一切出さない。DID は入力で受け取らず viewerDid だけを使う。
xrpc.get(
  `/${NAGI.getPreferences}`,
  requiredServiceAuth(NAGI.getPreferences),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getPreferences(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.putPreferences}`,
  requiredServiceAuth(NAGI.putPreferences),
  async (req, res, next) => {
    try {
      // 中身の検証は putPreferences 側にまとめてある（形が入れ子で長いため）。
      res
        .set("Cache-Control", "private, no-store")
        .json(await putPreferences(req.viewerDid!, req.body ?? {}));
    } catch (e) {
      next(e);
    }
  },
);
// my Nagi の集約。本人のリストと購読状況が丸ごと出るので、必ず認証必須かつ no-store。
xrpc.get(
  `/${NAGI.getMyNagi}`,
  requiredServiceAuth(NAGI.getMyNagi),
  async (req, res, next) => {
    try {
      const raw = req.query.limit;
      res.set("Cache-Control", "private, no-store").json(
        await getMyNagi({
          viewerDid: req.viewerDid!,
          ...(raw === undefined ? {} : { limit: Number(raw) || undefined }),
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);
// カードの所持状況は公開情報（他人のコレクションも見える）なので optional 認証。
// 自分を指定したときだけ drawStatus が付くので、キャッシュは常に private にしておく。
xrpc.get(
  `/${NAGI.getCards}`,
  optionalServiceAuth(NAGI.getCards),
  async (req, res, next) => {
    try {
      const actor = String(req.query.actor ?? "");
      if (!actor)
        throw new ApiError(400, "invalid_request", "actor is required");
      res
        .set("Cache-Control", "private, no-store")
        .json(await getCards(actor, req.viewerDid));
    } catch (e) {
      next(e);
    }
  },
);
// ゼンカツの記録は公開情報（未認証でも読める）なので optional 認証。
// 認証したときだけ viewer（提出済みか・今日出せる札）が付くので、キャッシュは private。
xrpc.get(
  `/${NAGI.getZenkatsu}`,
  optionalServiceAuth(NAGI.getZenkatsu),
  async (req, res, next) => {
    try {
      const date = req.query.date ? String(req.query.date) : undefined;
      const cursor = req.query.cursor ? String(req.query.cursor) : undefined;
      const limit = Math.min(
        100,
        Math.max(1, Number(req.query.limit ?? 30) || 30),
      );
      res.set("Cache-Control", "private, no-store").json(
        await getZenkatsu({
          ...(date ? { date } : {}),
          ...(cursor ? { cursor } : {}),
          limit,
          ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);
// アドベントカレンダー。公開済みのカードと 25日の飾り（人とプレゼントの文面、token は除く）は誰でも見られる
// （シェアのリンク先・OGP 画像もここを読む）ので認証は任意。認証した閲覧者にはミュートした相手のカードを伏せて返すため、
// その応答は共有キャッシュに載せない。既読は getPreferences の adventRead が持つ。
xrpc.get(
  `/${NAGI.getAdventCalendar}`,
  optionalServiceAuth(NAGI.getAdventCalendar),
  async (req, res, next) => {
    try {
      const year = parseAdventYear(req.query.year);
      // 0:00 の公開をまたいで古い一覧が残らないよう、キャッシュは短く。
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=60",
        )
        .json(await getAdventCalendar(year, new Date(), req.viewerDid));
    } catch (e) {
      next(e);
    }
  },
);
// アドカレのプレゼントカード（SEASON-20・21）。公開 URL と OGP 画像が読むので認証は取らない。
// ミュートはクライアントが手元の一覧で伏せる（API-15）。
xrpc.get(`/${NAGI.getAdventPresent}`, async (req, res, next) => {
  try {
    const token = parseAdventPresentToken(req.query.token);
    res.set("Cache-Control", "public, max-age=300").json(await getAdventPresent(token));
  } catch (e) {
    next(e);
  }
});
// ふりかえり（SEASON-04〜07）。本人には回数込み、ほかの人にはシェア中だけ回数を除いて返す。
// シェアの取り消しをすぐ効かせるため、共有キャッシュには載せない。
xrpc.get(
  `/${NAGI.getWrapped}`,
  optionalServiceAuth(NAGI.getWrapped),
  async (req, res, next) => {
    try {
      if (typeof req.query.actor !== "string" || !req.query.actor)
        throw new ApiError(400, "invalid_request", "actor is required");
      const did = await resolveActorDid(req.query.actor);
      const year = parseWrappedYear(req.query.year);
      // preview=1 は運営者の公開前プレビュー（services/seasonPreview.ts）。それ以外の人・公開後は無視される。
      const preview = parsePreviewFlag(req.query.preview);
      // refresh=1 はプレビューの総評・流行語大賞の作り直し。プレビューとして扱えるときだけ効く。
      const refresh = preview && parsePreviewFlag(req.query.refresh);
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await getWrapped({
            did,
            year,
            ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
            ...(preview ? { preview } : {}),
            ...(refresh ? { refresh } : {}),
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.putWrappedShare}`,
  requiredServiceAuth(NAGI.putWrappedShare),
  async (req, res, next) => {
    try {
      const shared = req.body?.shared;
      if (typeof shared !== "boolean")
        throw new ApiError(400, "invalid_request", "shared must be a boolean");
      const year = parseWrappedYear(req.body?.year);
      res.set("Cache-Control", "private, no-store").json(await putWrappedShare(req.viewerDid!, year, shared));
    } catch (e) {
      next(e);
    }
  },
);
// 初凪（SEASON-08〜12）。紐と結ばれたおみくじは公開情報なので認証は任意。
xrpc.get(
  `/${NAGI.getOmikujiBoard}`,
  optionalServiceAuth(NAGI.getOmikujiBoard),
  async (req, res, next) => {
    try {
      // preview=1 は運営者の公開前プレビュー（services/seasonPreview.ts）。それ以外の人・公開後は無視される。
      const board = await getOmikujiBoardForRequest({
        year: req.query.year,
        preview: parsePreviewFlag(req.query.preview),
        ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
      });
      res
        .set("Cache-Control", req.viewerDid ? "private, no-store" : "public, max-age=30")
        .json(board);
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getOmikuji}`,
  optionalServiceAuth(NAGI.getOmikuji),
  async (req, res, next) => {
    try {
      if (typeof req.query.actor !== "string" || !req.query.actor)
        throw new ApiError(400, "invalid_request", "actor is required");
      const did = await resolveActorDid(req.query.actor);
      const year = parseOmikujiYear(req.query.year);
      // 控えを消したら OGP からもすぐ消えるよう、共有キャッシュは短く。
      res
        .set("Cache-Control", req.viewerDid ? "private, no-store" : "public, max-age=60")
        .json(await getOmikuji(did, year, req.viewerDid));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.drawOmikuji}`,
  requiredServiceAuth(NAGI.drawOmikuji),
  async (req, res, next) => {
    try {
      const { mine, created } = await drawOmikuji(req.viewerDid!);
      // 解説は botたんのサーバへ即時に頼む。落ちてもワーカーが回収する。
      if (created || mine.paper.commentStatus === "writing") void startOmikujiComment(req.viewerDid!, mine.paper.year);
      res.set("Cache-Control", "private, no-store").json(mine);
    } catch (e) {
      next(e);
    }
  },
);
// ゲストが引く。認証も DB への書き込みも無い（紙は端末に置く）。引けるのは期間中だけで、公開前プレビューの
// 指定は見ない（運営者のプレビューは getOmikujiBoard の previewPaper だけ）。
xrpc.post(
  `/${NAGI.drawGuestOmikuji}`,
  guestOmikujiLimiter,
  async (req, res, next) => {
    try {
      const locals = guestOmikujiLocals(res);
      const result = await drawGuestOmikuji(req.body, { mayStart: locals.guestOmikujiLimitedMs === undefined });
      if ("limited" in result)
        throw rateLimitedError("RateLimitExceeded", "Too many guest omikuji draws", locals.guestOmikujiLimitedMs ?? 0);
      locals.guestOmikujiStarted = result.started;
      res.set("Cache-Control", "private, no-store").json(result.view);
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.tieOmikuji}`,
  requiredServiceAuth(NAGI.tieOmikuji),
  async (req, res, next) => {
    try {
      const slot = req.body?.slot;
      if (!Number.isInteger(slot)) throw new ApiError(400, "invalid_request", "slot must be an integer");
      res.set("Cache-Control", "private, no-store").json(await tieOmikuji(req.viewerDid!, slot));
    } catch (e) {
      next(e);
    }
  },
);
/*
 * 開発専用: 今日の提出を消して、もう一度ゼンカツを出せるようにする。
 *
 * config.dev が false のときは**ルート自体を登録しない**。フラグ判定をハンドラ内に置くと、
 * 本番でも経路が存在してしまい、条件を1つ間違えるだけで開通する。存在しないほうが安全。
 */
if (config.dev)
  xrpc.post(
    `/${NAGI.resetZenkatsu}`,
    requiredServiceAuth(NAGI.resetZenkatsu),
    async (req, res, next) => {
      try {
        res
          .set("Cache-Control", "private, no-store")
          .json(await resetZenkatsuForDev(req.viewerDid!));
      } catch (e) {
        next(e);
      }
    },
  );
// マイデッキは自分のものだけ。未認証では返さない。
xrpc.get(
  `/${NAGI.getZenkatsuDeck}`,
  requiredServiceAuth(NAGI.getZenkatsuDeck),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getZenkatsuDeck(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
// ニュースは公開情報。未認証でも読める。
xrpc.get(
  `/${NAGI.getCardNews}`,
  optionalServiceAuth(NAGI.getCardNews),
  async (req, res, next) => {
    try {
      const cursor = req.query.cursor ? String(req.query.cursor) : undefined;
      const limit = Math.min(
        100,
        Math.max(1, Number(req.query.limit ?? 30) || 30),
      );
      // reactedByMe は viewer ごとに違う。認証付きの応答は共有キャッシュに載せない。
      res
        .set(
          "Cache-Control",
          req.viewerDid ? "private, no-store" : "public, max-age=30",
        )
        .json(
          await getCardNews({
            ...(cursor ? { cursor } : {}),
            limit,
            ...(req.viewerDid ? { viewerDid: req.viewerDid } : {}),
          }),
        );
    } catch (e) {
      next(e);
    }
  },
);
// DID をまだ持たない端末の通常枠。同じ端末秘密・同じ日付はDBの一意索引で同じ1枚へ収束する。
xrpc.post(
  `/${NAGI.drawGuestCard}`,
  guestCardLimiter,
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await drawGuestCard(req.body));
    } catch (e) {
      next(e);
    }
  },
);
// 抽選結果は入力に取らずサーバ側で決める。
xrpc.post(
  `/${NAGI.drawCard}`,
  requiredServiceAuth(NAGI.drawCard),
  async (req, res, next) => {
    try {
      const source = req.body?.source ?? "my_nagi";
      const guestToken = req.body?.guestToken;
      // リアクション枠は廃止した。旧クライアントの "reaction" もここで拒否する。
      if (source !== "my_nagi" && source !== "anniversary")
        throw new ApiError(400, "invalid_request", "Invalid draw source");
      if (guestToken !== undefined && source !== "my_nagi")
        throw new ApiError(
          400,
          "invalid_request",
          "guestToken is only valid for my_nagi draws",
        );
      if (guestToken !== undefined && typeof guestToken !== "string")
        throw new ApiError(
          400,
          "invalid_request",
          "guestToken must be a string",
        );
      // 記念日は抽選ではなく「その日が記念日の人へ配る」ので、1日1回の枠とは別経路。
      res
        .set("Cache-Control", "private, no-store")
        .json(
          source === "anniversary"
            ? await claimAnniversaryCards(req.viewerDid!)
            : await drawCard(req.viewerDid!, guestToken),
        );
    } catch (e) {
      next(e);
    }
  },
);
// おすそわけボード（docs/zenkatsu.md 13章）。Ƶ の残高は本人にしか返さないので、すべて要認証。
xrpc.get(
  `/${NAGI.getCardBoard}`,
  requiredServiceAuth(NAGI.getCardBoard),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getCardBoard(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.donateCards}`,
  requiredServiceAuth(NAGI.donateCards),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await donateCards(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.takeBoardCard}`,
  requiredServiceAuth(NAGI.takeBoardCard),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await takeBoardCard(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.putCardWant}`,
  requiredServiceAuth(NAGI.putCardWant),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await putCardWant(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
// 絵文字の生成（docs/emoji-generation.md）。依頼と候補は本人にしか見せない。
xrpc.post(
  `/${NAGI.createEmojiGeneration}`,
  requiredServiceAuth(NAGI.createEmojiGeneration),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await createEmojiGeneration(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getEmojiGenerations}`,
  requiredServiceAuth(NAGI.getEmojiGenerations),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getEmojiGenerations(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
// 姉妹アプリへ「サインイン済みのまま」移動するためのチケットを発行する。
// 発行対象の DID は requiredServiceAuth が検証した viewerDid だけで、
// リクエストから DID を受け取らない（他人のチケットを作れる余地を残さない）。
xrpc.post(
  `/${NAGI.createSsoTicket}`,
  requiredServiceAuth(NAGI.createSsoTicket),
  async (req, res, next) => {
    try {
      // 鍵が未設定なら発行できないことを明示する。クライアントはこれを見て
      // ?did= ヒント経路へフォールバックする。
      if (!ssoTicketEnabled()) {
        return res.status(501).json({
          error: "NotConfigured",
          message: "SSO ticket issuing is not configured",
        });
      }
      const audience = req.body?.audience;
      if (typeof audience !== "string" || !audience) {
        return res
          .status(400)
          .json({ error: "InvalidRequest", message: "audience is required" });
      }
      // 許可リスト外は 400。ここを緩めるとオープンリダイレクタになる。
      if (!isAllowedAudience(audience)) {
        return res.status(400).json({
          error: "InvalidRequest",
          message: "audience is not allowed",
        });
      }
      res
        .set("Cache-Control", "private, no-store")
        .json(await createSsoTicket(req.viewerDid!, audience));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.registerPushSubscription}`,
  requiredServiceAuth(NAGI.registerPushSubscription),
  async (req, res, next) => {
    try {
      if (!config.vapid)
        throw new ApiError(
          503,
          "push_unavailable",
          "Push notification delivery is not configured",
        );
      const sub = pushSubscriptionInput(req.body);
      const hasInstallation =
        req.body?.installationId !== undefined ||
        req.body?.capability !== undefined;
      const installation = hasInstallation
        ? pushInstallationInput(req.body)
        : undefined;
      const result = await upsertSubscription(
        req.viewerDid!,
        sub,
        installation,
        normalizePushLocale(req.body?.locale),
      );
      if (!result.registered)
        throw new ApiError(
          409,
          result.reason,
          "Push installation belongs to another account",
        );
      res.json(result);
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.deletePushSubscription}`,
  requiredServiceAuth(NAGI.deletePushSubscription),
  async (req, res, next) => {
    try {
      const endpoint = req.body?.endpoint;
      if (typeof endpoint !== "string")
        throw new ApiError(400, "invalid_request", "Invalid endpoint");
      res.json(await invalidateOwnSubscription(req.viewerDid!, endpoint));
    } catch (e) {
      next(e);
    }
  },
);
// capabilityは十分なエントロピーを持つinstallation固有のbearer秘密。OAuth sessionを持てない
// Service Workerでも、紐付くDIDを変更せず自分のPush endpointだけをローテーションできる。
xrpc.post(`/${NAGI.refreshPushSubscription}`, async (req, res, next) => {
  try {
    if (!config.vapid)
      throw new ApiError(
        503,
        "push_unavailable",
        "Push notification delivery is not configured",
      );
    const result = await refreshSubscription(
      pushInstallationInput(req.body),
      pushSubscriptionInput(req.body),
    );
    if (!result.registered) {
      if (result.reason === "endpoint_conflict")
        throw new ApiError(
          409,
          result.reason,
          "Push endpoint belongs to another installation",
        );
      throw new ApiError(
        401,
        "invalid_capability",
        "Push installation is no longer valid",
      );
    }
    res.set("Cache-Control", "private, no-store").json({ registered: true });
  } catch (error) {
    next(error);
  }
});
xrpc.post(`/${NAGI.deletePushInstallation}`, async (req, res, next) => {
  try {
    res
      .set("Cache-Control", "private, no-store")
      .json(await invalidateInstallation(pushInstallationInput(req.body)));
  } catch (error) {
    next(error);
  }
});
// 未サインインユーザーでも翻訳できるよう意図的に無認証にしている。
// キャッシュヒットまで一律に数えるHTTPリクエスト単位のLimiterは使わず、
// translation service がDB照会後の未生成投稿数だけをIP単位で制限する。
xrpc.post(`/${NAGI.translatePosts}`, async (req, res, next) => {
  try {
    res.json(
      await translatePosts(
        req.body?.uris,
        req.body?.targetLang,
        req.ip ?? "unknown",
        req.body?.cacheOnly === true,
      ),
    );
  } catch (e) {
    next(e);
  }
});
xrpc.post(`/${NAGI.translatePost}`, async (req, res, next) => {
  try {
    res.json(
      await translatePost(
        req.body?.uri,
        req.body?.targetLang,
        req.ip ?? "unknown",
      ),
    );
  } catch (e) {
    next(e);
  }
});
// 書きかけの本文を受け取るので本人認証を必須にし、応答もキャッシュさせない。
xrpc.post(
  `/${NAGI.generatePostAssist}`,
  requiredServiceAuth(NAGI.generatePostAssist),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await generatePostAssist(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
// 書きかけの本文か投稿の URI を受け取る。本文を扱うので generatePostAssist と同じく要認証・no-store。
xrpc.post(
  `/${NAGI.suggestEmojis}`,
  requiredServiceAuth(NAGI.suggestEmojis),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await suggestEmojis(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.generateTrilinesAssist}`,
  requiredServiceAuth(NAGI.generateTrilinesAssist),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await generateTrilinesAssist(req.viewerDid!, req.body));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getLinkMetadata}`,
  requiredServiceAuth(NAGI.getLinkMetadata),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await getLinkMetadata(
            String(req.query.url ?? ""),
            String(req.query.fallback ?? "") === "true",
          ),
        );
    } catch (e) {
      next(e);
    }
  },
);
xrpc.get(
  `/${NAGI.getLinkThumbnail}`,
  requiredServiceAuth(NAGI.getLinkThumbnail),
  async (req, res, next) => {
    try {
      const thumbnail = await getLinkThumbnail(String(req.query.url ?? ""));
      res
        .set("Cache-Control", "private, no-store")
        .type(thumbnail.contentType)
        .send(Buffer.from(thumbnail.data));
    } catch (e) {
      next(e);
    }
  },
);
// 非公開データの保存先（ATproto Spaces への移行）。docs/atproto-spaces-migration.md
// どれも本人の分しか扱わない。space の URI も本人の DID から決め、入力の DID は信じない。
xrpc.get(
  `/${NAGI.getPrivateSpaceStatus}`,
  requiredServiceAuth(NAGI.getPrivateSpaceStatus),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await getPrivateSpaceStatus(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.beginPrivateSpaceMigration}`,
  requiredServiceAuth(NAGI.beginPrivateSpaceMigration),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await beginPrivateSpaceMigration(req.viewerDid!, req.body?.space));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.abortPrivateSpaceMigration}`,
  requiredServiceAuth(NAGI.abortPrivateSpaceMigration),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await abortPrivateSpaceMigration(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.syncPrivateSpace}`,
  requiredServiceAuth(NAGI.syncPrivateSpace),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await syncPrivateSpace(req.viewerDid!, req.body?.delegationToken));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.completePrivateSpaceMigration}`,
  requiredServiceAuth(NAGI.completePrivateSpaceMigration),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(
          await completePrivateSpaceMigration(
            req.viewerDid!,
            req.body?.delegationToken,
            req.body?.scope ?? "all",
          ),
        );
    } catch (e) {
      next(e);
    }
  },
);
// space host（本人の PDS）からの呼び出し。認証は本文の token だけなので、通知は取り込みの
// きっかけにしか使わない（sync.ts）。登録していない token には何もしない。
xrpc.post("/com.atproto.space.confirmRegistration", async (req, res, next) => {
  try {
    res.json(await confirmSpaceRegistration(req.body ?? {}));
  } catch (e) {
    next(e);
  }
});
xrpc.post("/com.atproto.space.notifySpaceUpdate", async (req, res, next) => {
  try {
    await handleSpaceNotice(req.body ?? {});
    res.status(200).end();
  } catch (e) {
    next(e);
  }
});
xrpc.get(
  `/${NAGI.exportPrivateData}`,
  requiredServiceAuth(NAGI.exportPrivateData),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await exportPrivateData(req.viewerDid!, req.query.scope ?? "all"));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.register}`,
  requiredServiceAuth(NAGI.register),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await registerViewer(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
xrpc.post(
  `/${NAGI.deleteAccountData}`,
  requiredServiceAuth(NAGI.deleteAccountData),
  async (req, res, next) => {
    try {
      res
        .set("Cache-Control", "private, no-store")
        .json(await deleteAccountData(req.viewerDid!));
    } catch (e) {
      next(e);
    }
  },
);
