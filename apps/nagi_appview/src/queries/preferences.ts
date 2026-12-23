import {
  getAdventReadState,
  parseAdventReadInput,
  putAdventReadState,
} from "./advent.js";
import { getSeasonalSeen, parseSeasonalSeen, putSeasonalSeen } from "./seasonalRead.js";
import {
  getAnnouncementsClosed,
  parseAnnouncementsClosed,
  putAnnouncementsClosed,
} from "./announcements.js";
import { getWrappedReadyYear } from "./wrapped.js";
import {
  putChronicleReadYears,
  getChronicleReadYears,
  parseChronicleReadYears,
} from "./chronicleReadState.js";
import {
  db,
  followers,
  getBusinessCardCandidate,
  getDiaryDayPreferences,
  putDiaryDayPreferences,
  type DiaryDayPreferencesInput,
  nagiEmojiFavorites,
  nagiFeedTabs,
  nagiBookmarkFolders,
  nagiBookmarkPreferences,
  nagiChannels,
  nagiLanguagePreferences,
  nagiModerationPreferences,
  nagiNotificationPreferences,
  nagiPreferredNames,
  nagiReadPositions,
  nagiTagFavorites,
} from "@bsky-affirmative-bot/database";
import {
  EMOJI_FAVORITES_LIMIT,
  FEED_TAB_KINDS,
  FEED_TABS_LIMIT,
  NAGI_REPLY_LENGTHS,
  NAGI_SUPPORTED_LANGUAGES,
  READ_POSITION_SECTIONS,
  TAG_FAVORITE_MAX_LENGTH,
  TAG_FAVORITES_LIMIT,
  type EmojiFavorite,
  type FeedTab,
  type FeedTabKind,
  type NagiReplyLength,
  type PreferencesView,
  type PutPreferencesInput,
  type ReadPosition,
  type ReadPositionSection,
  type SyncedModerationPreferences,
  type SyncedLanguagePreferences,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  isDiaryDayStartHour,
  isUsableDetectedTimezone,
  isValidTimezone,
} from "@bsky-affirmative-bot/shared-configs";
import { eq, inArray, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { assertPreferencesWritable } from "../privateSpace/guard.js";
import { declareBirthDate, getAgeAssurance } from "../services/ageAssurance.js";
import { normalizeTag } from "./tags.js";
import {
  parseNotificationPreferences,
  sanitizeStoredNotificationPreferences,
} from "../services/notificationPreferences.js";
import { refreshBlueskyPushRecipient } from "../services/blueskyPush.js";
import {
  assertFeatureSwitchesWritable,
  getFeatureSwitches,
  parseFeatureSwitches,
  putFeatureSwitches,
} from "../services/featureSwitches.js";
import {
  acceptBusinessCard,
  businessCardCandidateView,
  parseAcceptBusinessCardCandidate,
} from "../services/businessCard.js";
import {
  getProfileAppSettings,
  isProfileApp,
  putProfileAppChoice,
  putShowProfileApps,
} from "../services/profileApps.js";

const MAX_URI_LENGTH = 2048;
const MAX_UNICODE_EMOJI_LENGTH = 64;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LANGUAGE_VALUES = new Set<string>([
  "browser",
  ...NAGI_SUPPORTED_LANGUAGES,
]);
const TRANSLATION_PROVIDERS = new Set(["kagi", "deepl", "google"]);
const MODERATION_PREFERENCES = new Set(["warn", "hide", "ignore"]);

const isSection = (value: unknown): value is ReadPositionSection =>
  READ_POSITION_SECTIONS.includes(value as ReadPositionSection);

const invalid = (field: string): never => {
  throw new ApiError(400, "invalid_request", `Invalid ${field}`);
};

/**
 * 日記の1日の区切り。detectedTimezone は自動で毎回届くので、使えない値（UTC など、
 * 本当の場所を隠す設定のブラウザが返すもの）は 400 にせず黙って捨てる。
 * 手動の値は本人が選んだものなので、不正なら 400。
 */
export function parseDiaryDayInput(
  detected: unknown,
  diaryDay: unknown,
): DiaryDayPreferencesInput | undefined {
  const input: DiaryDayPreferencesInput = {};
  if (isUsableDetectedTimezone(detected)) input.detectedTimezone = detected;
  if (diaryDay !== undefined) {
    if (!diaryDay || typeof diaryDay !== "object" || Array.isArray(diaryDay)) invalid("diaryDay");
    const { timezone, startHour } = diaryDay as { timezone?: unknown; startHour?: unknown };
    if (timezone !== undefined) {
      if (timezone !== null && !isValidTimezone(timezone)) invalid("diaryDay.timezone");
      input.manualTimezone = timezone as string | null;
    }
    if (startHour !== undefined) {
      if (!isDiaryDayStartHour(startHour)) invalid("diaryDay.startHour");
      input.startHour = startHour as number;
    }
  }
  return Object.keys(input).length ? input : undefined;
}

/** 入力は他人が書いた JSON として扱う。publish した lexicon は AppView を検証してくれない。 */
function parseReadPositions(input: unknown): ReadPosition[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > READ_POSITION_SECTIONS.length)
    invalid("readPositions");
  const seen = new Set<string>();
  return (input as unknown[]).map((raw) => {
    const item = (raw ?? {}) as Partial<ReadPosition>;
    if (!isSection(item.section)) invalid("readPositions.section");
    const section = item.section as ReadPositionSection;
    // 同じセクションを2つ送られると単調マージの勝敗が入力順に依存してしまう。
    if (seen.has(section)) invalid("readPositions.section (duplicate)");
    seen.add(section);
    if (
      typeof item.uri !== "string" ||
      !item.uri ||
      item.uri.length > MAX_URI_LENGTH
    )
      invalid("readPositions.uri");
    if (
      typeof item.indexedAt !== "string" ||
      Number.isNaN(Date.parse(item.indexedAt))
    )
      invalid("readPositions.indexedAt");
    return {
      section,
      indexedAt: item.indexedAt as string,
      uri: item.uri as string,
    };
  });
}

/**
 * お気に入りはクライアントの localStorage と同じ形をそのまま預かる。中身は表示用の
 * スナップショットで、権威は custom なら uri（クライアントが getEmoji で再解決する）。
 * ここでは「他人のデータで DB を膨らませない」ための最低限の形だけ確認する。
 */
export function parseEmojiFavorites(input: unknown): EmojiFavorite[] {
  if (!Array.isArray(input) || input.length > EMOJI_FAVORITES_LIMIT)
    invalid("emojiFavorites");
  return (input as unknown[]).map((raw) => {
    const item = (raw ?? {}) as { kind?: unknown; emoji?: unknown };
    if (item.kind === "unicode") {
      if (
        typeof item.emoji !== "string" ||
        !item.emoji ||
        item.emoji.length > MAX_UNICODE_EMOJI_LENGTH
      )
        invalid("emojiFavorites");
      return { kind: "unicode" as const, emoji: item.emoji as string };
    }
    if (item.kind !== "custom" || !item.emoji || typeof item.emoji !== "object")
      invalid("emojiFavorites");
    const emoji = item.emoji as Record<string, unknown>;
    for (const key of ["uri", "cid", "did", "name", "url", "mediaType"]) {
      const value = emoji[key];
      if (typeof value !== "string" || !value) invalid("emojiFavorites");
    }
    if ((emoji.uri as string).length > MAX_URI_LENGTH)
      invalid("emojiFavorites");
    return { kind: "custom" as const, emoji } as EmojiFavorite;
  });
}

/**
 * お気に入りタグ。正規形（# なし小文字）にそろえ、空と重複は落とす。
 * 正規化で重なったものは先の1つだけ残す（順序が表示順なので）。
 */
export function parseTagFavorites(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > TAG_FAVORITES_LIMIT)
    invalid("tagFavorites");
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of input as unknown[]) {
    if (typeof raw !== "string") invalid("tagFavorites");
    const tag = normalizeTag(raw as string);
    if (tag.length > TAG_FAVORITE_MAX_LENGTH || /\s/.test(tag))
      invalid("tagFavorites");
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

function parseUpdatedAt(field: string, input: unknown): Date {
  if (typeof input !== "string" || Number.isNaN(Date.parse(input)))
    throw new ApiError(
      400,
      "invalid_request",
      `${field} is required with ${field.replace("UpdatedAt", "")}`,
    );
  return new Date(input);
}

export function parseLanguagePreferences(
  input: unknown,
): SyncedLanguagePreferences {
  if (!input || typeof input !== "object") invalid("languagePreferences");
  const item = input as Record<string, unknown>;
  if (!LANGUAGE_VALUES.has(String(item.post)))
    invalid("languagePreferences.post");
  if (!LANGUAGE_VALUES.has(String(item.translation)))
    invalid("languagePreferences.translation");
  if (!TRANSLATION_PROVIDERS.has(String(item.provider)))
    invalid("languagePreferences.provider");
  if (typeof item.autoTranslate !== "boolean")
    invalid("languagePreferences.autoTranslate");
  return {
    post: item.post as SyncedLanguagePreferences["post"],
    translation: item.translation as SyncedLanguagePreferences["translation"],
    provider: item.provider as SyncedLanguagePreferences["provider"],
    autoTranslate: item.autoTranslate as boolean,
  };
}

export function parseModerationPreferences(
  input: unknown,
): SyncedModerationPreferences {
  if (!input || typeof input !== "object") invalid("moderationPreferences");
  const item = input as Record<string, unknown>;
  for (const key of ["automatic", "selfAi", "selfNsfw"] as const) {
    if (!MODERATION_PREFERENCES.has(String(item[key])))
      invalid(`moderationPreferences.${key}`);
  }
  return {
    automatic: item.automatic as SyncedModerationPreferences["automatic"],
    selfAi: item.selfAi as SyncedModerationPreferences["selfAi"],
    selfNsfw: item.selfNsfw as SyncedModerationPreferences["selfNsfw"],
  };
}

const isFeedTabKind = (value: unknown): value is FeedTabKind =>
  FEED_TAB_KINDS.includes(value as FeedTabKind);

const MAX_TAB_ID_LENGTH = 64;
const MAX_TAB_QUERY_LENGTH = 128;
const MAX_TAB_LABEL_LENGTH = 64;
const MAX_TAB_URI_LENGTH = 512;
const BSKY_FEED_GENERATOR_URI =
  /^at:\/\/did:(plc|web):[^/]+\/app\.bsky\.feed\.generator\/[A-Za-z0-9._~:-]{1,512}$/;

/**
 * フィードのタブ。クライアントの normalizeFeedTabs と同じルールで見る
 * （片方だけ緩いと、弾かれない値が入って描画側で落ちる）。
 * 未知フィールドは落とし、任意の JSON を DB に貯めさせない。
 */
export function parseFeedTabs(input: unknown): FeedTab[] {
  if (!Array.isArray(input) || input.length > FEED_TABS_LIMIT)
    invalid("feedTabs");
  const seen = new Set<string>();
  return (input as unknown[]).map((raw) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const id = item.id;
    if (typeof id !== "string" || !id || id.length > MAX_TAB_ID_LENGTH)
      invalid("feedTabs.id");
    // id が重なると、クライアントが ?tab= で引くタブが入力順に依存してしまう。
    if (seen.has(id as string)) invalid("feedTabs.id (duplicate)");
    seen.add(id as string);
    const kind = item.kind;
    if (!isFeedTabKind(kind)) invalid("feedTabs.kind");
    const tab: FeedTab = { id: id as string, kind: kind as FeedTabKind };
    if (typeof item.label === "string" && item.label)
      tab.label = (item.label as string).slice(0, MAX_TAB_LABEL_LENGTH);
    // list / custom は「入れ物」で、どれを指すかは source が持つ。
    // 今はそれぞれ1つずつしか無いので、未指定なら既定へ寄せる。
    if (tab.kind === "list") {
      if (item.source !== undefined && item.source !== "home")
        invalid("feedTabs.source");
      tab.source = "home";
    }
    // 旧クライアントは全肯定タブを "affirmation" で書いてくる。全肯定はおすすめに置き換えたので、
    // 拒否せず同じ位置のおすすめとして保存する。
    if (tab.kind === "custom") {
      if (
        item.source !== undefined &&
        item.source !== "recommended" &&
        item.source !== "affirmation"
      )
        invalid("feedTabs.source");
      tab.source = "recommended";
    }
    if (tab.kind === "search" || tab.kind === "hashtag") {
      const raw = typeof item.query === "string" ? (item.query as string) : "";
      const query = tab.kind === "hashtag" ? normalizeTag(raw) : raw.trim();
      if (!query || query.length > MAX_TAB_QUERY_LENGTH)
        invalid("feedTabs.query");
      tab.query = query;
    }
    // Bluesky のフィードはクライアントが PDS 経由で読むので、AppView は指し先の形だけ見る。
    // ホームタイムライン（フォロー中）は uri を持たないので source: following で指す。
    if (tab.kind === "bsky" && item.source !== undefined) {
      if (item.source !== "following" || item.uri !== undefined)
        invalid("feedTabs.source");
      tab.source = "following";
    } else if (tab.kind === "bsky") {
      const uri = item.uri;
      if (
        typeof uri !== "string" ||
        uri.length > MAX_TAB_URI_LENGTH ||
        !BSKY_FEED_GENERATOR_URI.test(uri)
      )
        invalid("feedTabs.uri");
      tab.uri = uri as string;
    }
    return tab;
  });
}

/**
 * 廃止した形のタブを hashtag タブへ寄せる。保存済みの行と、更新前のクライアントが送ってくる
 * 入力の両方に掛ける（行を一括で書き換える移行を要らなくするため）。
 *  - channel タブ → チャンネル名の hashtag タブ。チャンネルが引けなければ落とす。
 *  - queryKind: "tag" の search タブ → hashtag タブ。keyword の queryKind は捨てる。
 * 変換で同じタグのタブが重なったら先の1枚だけ残す。形の検証は parseFeedTabs に任せる。
 */
export async function upgradeLegacyFeedTabs(
  input: unknown,
  loadNames: (uris: string[]) => Promise<Map<string, string>> = loadChannelNames,
): Promise<unknown> {
  if (!Array.isArray(input)) return input;
  const items = input as unknown[];
  const legacy = (item: unknown): Record<string, unknown> | undefined => {
    if (!item || typeof item !== "object") return undefined;
    const tab = item as Record<string, unknown>;
    return tab.kind === "channel" ||
      (tab.kind === "search" && tab.queryKind !== undefined)
      ? tab
      : undefined;
  };
  if (!items.some(legacy)) return input;
  const channelUris = items.flatMap((item) => {
    const tab = legacy(item);
    return tab?.kind === "channel" && typeof tab.uri === "string"
      ? [tab.uri]
      : [];
  });
  const channelNames = channelUris.length
    ? await loadNames(channelUris)
    : new Map<string, string>();
  const seenTags = new Set<string>();
  return items.flatMap((item) => {
    const tab = legacy(item);
    let next = item as Record<string, unknown>;
    if (tab?.kind === "channel") {
      const name = channelNames.get(tab.uri as string);
      if (!name) return [];
      next = { id: tab.id, kind: "hashtag", query: name };
    } else if (tab) {
      const { queryKind, ...rest } = tab;
      next = queryKind === "tag" ? { ...rest, kind: "hashtag" } : rest;
    }
    if (next?.kind === "hashtag" && typeof next.query === "string") {
      const tag = normalizeTag(next.query);
      if (seenTags.has(tag)) return [];
      seenTags.add(tag);
    }
    return [next];
  });
}

async function loadChannelNames(uris: string[]): Promise<Map<string, string>> {
  const rows = await db
    .select({ uri: nagiChannels.uri, name: nagiChannels.name })
    .from(nagiChannels)
    .where(inArray(nagiChannels.uri, uris));
  return new Map(rows.map((row) => [row.uri, row.name]));
}

/** 呼び名の上限。lexicon の maxGraphemes と揃えること。 */
const MAX_PREFERRED_NAME_LENGTH = 40;

/**
 * 呼び名は他の設定と違い updatedAt による後勝ちにしない。1個の短い文字列で、
 * 端末間で競合しても「本人が最後に入力したもの」が常に正しいため。
 * 空文字は「解除」の意味で、行ごと消して表示名に戻す。
 */
function parsePreferredName(input: unknown): string | null | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string") invalid("preferredName");
  const name = (input as string).trim();
  if (!name) return null;
  if ([...name].length > MAX_PREFERRED_NAME_LENGTH) invalid("preferredName");
  if (/[\r\n]/.test(name)) invalid("preferredName");
  return name;
}

export function parseReplyLength(input: unknown): NagiReplyLength | undefined {
  if (input === undefined) return undefined;
  if (!NAGI_REPLY_LENGTHS.includes(input as NagiReplyLength)) invalid("replyLength");
  return input as NagiReplyLength;
}

export function parseShowProfileApps(input: unknown): boolean | undefined {
  if (input !== undefined && typeof input !== "boolean") invalid("showProfileApps");
  return input as boolean | undefined;
}

export function parseProfileAppChoice(
  input: unknown,
): { id: string; shown: boolean } | undefined {
  if (input === undefined) return undefined;
  const { id, shown } = (input ?? {}) as Record<string, unknown>;
  if (!isProfileApp(id) || typeof shown !== "boolean")
    return invalid("profileAppChoice");
  return { id, shown };
}

function parseReplyFreq(input: unknown): number | undefined {
  if (input === undefined) return undefined;
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < 0 ||
    input > 100
  ) {
    invalid("replyFreq");
  }
  return input as number;
}

async function selectPreferences(did: string): Promise<PreferencesView> {
  const [
    positions,
    favorites,
    feedTabs,
    tagFavoriteRows,
    preferredNames,
    followerRows,
    languageRows,
    moderationRows,
    notificationRows,
    bookmarkRows,
    chronicleRows,
    adventRead,
    seasonalSeen,
    announcementsClosed,
    wrappedReadyYear,
  ] = await Promise.all([
    db
      .select({
        section: nagiReadPositions.section,
        indexedAt: nagiReadPositions.indexedAt,
        uri: nagiReadPositions.uri,
      })
      .from(nagiReadPositions)
      .where(eq(nagiReadPositions.did, did)),
    db
      .select({
        choices: nagiEmojiFavorites.choices,
        updatedAt: nagiEmojiFavorites.updatedAt,
      })
      .from(nagiEmojiFavorites)
      .where(eq(nagiEmojiFavorites.did, did))
      .limit(1),
    db
      .select({ tabs: nagiFeedTabs.tabs, updatedAt: nagiFeedTabs.updatedAt })
      .from(nagiFeedTabs)
      .where(eq(nagiFeedTabs.did, did))
      .limit(1),
    db
      .select({
        tags: nagiTagFavorites.tags,
        updatedAt: nagiTagFavorites.updatedAt,
      })
      .from(nagiTagFavorites)
      .where(eq(nagiTagFavorites.did, did))
      .limit(1),
    db
      .select({ name: nagiPreferredNames.name })
      .from(nagiPreferredNames)
      .where(eq(nagiPreferredNames.did, did))
      .limit(1),
    db
      .select({ reply_freq: followers.reply_freq, reply_length: followers.reply_length })
      .from(followers)
      .where(eq(followers.did, did))
      .limit(1),
    db
      .select()
      .from(nagiLanguagePreferences)
      .where(eq(nagiLanguagePreferences.did, did))
      .limit(1),
    db
      .select()
      .from(nagiModerationPreferences)
      .where(eq(nagiModerationPreferences.did, did))
      .limit(1),
    db
      .select()
      .from(nagiNotificationPreferences)
      .where(eq(nagiNotificationPreferences.did, did))
      .limit(1),
    db
      .select()
      .from(nagiBookmarkPreferences)
      .where(eq(nagiBookmarkPreferences.did, did))
      .limit(1),
    getChronicleReadYears(did),
    getAdventReadState(did),
    getSeasonalSeen(did),
    getAnnouncementsClosed(did),
    getWrappedReadyYear(did),
  ]);
  const favoritesRow = favorites[0];
  const feedTabsRow = feedTabs[0];
  const tagFavoritesRow = tagFavoriteRows[0];
  const preferredName = preferredNames[0]?.name;
  const followerRow = followerRows[0];
  const languageRow = languageRows[0];
  const moderationRow = moderationRows[0];
  const notificationRow = notificationRows[0];
  const bookmarkRow = bookmarkRows[0];
  return {
    chronicleReadYears: chronicleRows,
    ...(adventRead ? { adventRead } : {}),
    seasonalSeen,
    announcementsClosed,
    ...(wrappedReadyYear !== undefined ? { wrappedReadyYear } : {}),
    readPositions: positions
      .filter((row) => isSection(row.section))
      .map((row) => ({
        section: row.section as ReadPositionSection,
        indexedAt: row.indexedAt.toISOString(),
        uri: row.uri,
      })),
    emojiFavorites: Array.isArray(favoritesRow?.choices)
      ? (favoritesRow.choices as EmojiFavorite[])
      : [],
    // 未同期（行が無い）なら省略する。クライアントはこれを「初回同期」の合図に使う。
    ...(favoritesRow
      ? { emojiFavoritesUpdatedAt: favoritesRow.updatedAt.toISOString() }
      : {}),
    feedTabs: Array.isArray(feedTabsRow?.tabs)
      ? ((await upgradeLegacyFeedTabs(feedTabsRow.tabs)) as FeedTab[])
      : [],
    // 行が無い＝一度もカスタムしていない。クライアントはこれを既定タブの合図に使う。
    ...(feedTabsRow
      ? { feedTabsUpdatedAt: feedTabsRow.updatedAt.toISOString() }
      : {}),
    tagFavorites: Array.isArray(tagFavoritesRow?.tags)
      ? (tagFavoritesRow.tags as unknown[]).filter(
          (tag): tag is string => typeof tag === "string",
        )
      : [],
    // 未同期（行が無い）なら省略する。クライアントはこれを「初回同期」の合図に使う。
    ...(tagFavoritesRow
      ? { tagFavoritesUpdatedAt: tagFavoritesRow.updatedAt.toISOString() }
      : {}),
    replyFreq: followerRow?.reply_freq != null ? followerRow.reply_freq : 100,
    replyLength: NAGI_REPLY_LENGTHS.includes(followerRow?.reply_length as NagiReplyLength)
      ? (followerRow!.reply_length as NagiReplyLength)
      : "normal",
    // 未設定なら省略する。クライアントはこれを「表示名で呼ばれる」の合図に使う。
    ...(preferredName ? { preferredName } : {}),
    ...(languageRow
      ? {
          languagePreferences: {
            post: languageRow.postLanguage as SyncedLanguagePreferences["post"],
            translation:
              languageRow.translationLanguage as SyncedLanguagePreferences["translation"],
            provider:
              languageRow.translationProvider as SyncedLanguagePreferences["provider"],
            autoTranslate: languageRow.autoTranslate,
          },
          languagePreferencesUpdatedAt: languageRow.updatedAt.toISOString(),
        }
      : {}),
    ...(moderationRow
      ? {
          moderationPreferences: {
            automatic:
              moderationRow.automatic as SyncedModerationPreferences["automatic"],
            selfAi:
              moderationRow.selfAi as SyncedModerationPreferences["selfAi"],
            selfNsfw:
              moderationRow.selfNsfw as SyncedModerationPreferences["selfNsfw"],
          },
          moderationPreferencesUpdatedAt: moderationRow.updatedAt.toISOString(),
        }
      : {}),
    // 行が無い＝一度も保存していない。クライアントはこれを「すべて既定」の合図に使う。
    ...(notificationRow
      ? {
          notificationPreferences: sanitizeStoredNotificationPreferences(
            notificationRow.preferences,
          ),
          notificationPreferencesUpdatedAt:
            notificationRow.updatedAt.toISOString(),
        }
      : {}),
    ...(bookmarkRow
      ? {
          ...(bookmarkRow.lastFolderId
            ? { lastBookmarkFolderId: bookmarkRow.lastFolderId }
            : {}),
          lastBookmarkFolderUpdatedAt: bookmarkRow.updatedAt.toISOString(),
        }
      : {}),
  };
}

/** 本人の同期設定を返す唯一の読み出し口。呼び出し側は必ず requiredServiceAuth を使うこと。 */
export async function getPreferences(did: string): Promise<PreferencesView> {
  // 年齢確認は専用の lexicon を足さず設定へ相乗りさせる。新しい XRPC を公開すると
  // permission-set の再公開が要り、認可サーバのキャッシュが最大24時間残るため。
  const [preferences, age, diaryDay, profileApps, featureSwitches, cardCandidate] = await Promise.all([
    selectPreferences(did),
    getAgeAssurance(did),
    getDiaryDayPreferences(did),
    getProfileAppSettings(did),
    getFeatureSwitches(did),
    // 名刺の候補（#406）。設定画面の名刺の項目から選べるようにする（通知を切っている人の入口）。
    getBusinessCardCandidate(did),
  ]);
  // ふりかえりはアクティビティ解析の一部（#407）。止めているあいだは未読の点も出さない。
  const { wrappedReadyYear, ...rest } = preferences;
  return {
    ...rest,
    ...(wrappedReadyYear !== undefined && featureSwitches.activityAnalysis
      ? { wrappedReadyYear }
      : {}),
    ...profileApps,
    diaryDay,
    featureSwitches,
    ...(cardCandidate ? { businessCardCandidate: businessCardCandidateView(cardCandidate) } : {}),
    ageAssurance: {
      isAdult: age.isAdult,
      declared: age.declared,
      // 本人にだけ返す。設定画面で「自分が何を登録したか」を確認できるようにするため。
      ...(age.birthDate ? { birthDate: age.birthDate } : {}),
    },
  };
}

export async function putPreferences(
  did: string,
  input: PutPreferencesInput,
): Promise<PreferencesView> {
  const readPositions = parseReadPositions(input.readPositions);
  const chronicleReadYears = parseChronicleReadYears(input.chronicleReadYears);
  const adventRead = parseAdventReadInput(input.adventRead);
  const seasonalSeen = parseSeasonalSeen(input.seasonalSeen);
  const announcementsClosed = parseAnnouncementsClosed(input.announcementsClosed);
  const hasFavorites = input.emojiFavorites !== undefined;
  const emojiFavorites = hasFavorites
    ? parseEmojiFavorites(input.emojiFavorites)
    : [];
  const favoritesUpdatedAt = hasFavorites
    ? parseUpdatedAt("emojiFavoritesUpdatedAt", input.emojiFavoritesUpdatedAt)
    : undefined;
  const hasFeedTabs = input.feedTabs !== undefined;
  const feedTabs = hasFeedTabs
    ? parseFeedTabs(await upgradeLegacyFeedTabs(input.feedTabs))
    : [];
  const feedTabsUpdatedAt = hasFeedTabs
    ? parseUpdatedAt("feedTabsUpdatedAt", input.feedTabsUpdatedAt)
    : undefined;
  const hasTagFavorites = input.tagFavorites !== undefined;
  const tagFavorites = hasTagFavorites
    ? parseTagFavorites(input.tagFavorites)
    : [];
  const tagFavoritesUpdatedAt = hasTagFavorites
    ? parseUpdatedAt("tagFavoritesUpdatedAt", input.tagFavoritesUpdatedAt)
    : undefined;
  const preferredName = parsePreferredName(input.preferredName);
  const replyFreq = parseReplyFreq(input.replyFreq);
  const replyLength = parseReplyLength(input.replyLength);
  const showProfileApps = parseShowProfileApps(input.showProfileApps);
  const profileAppChoice = parseProfileAppChoice(input.profileAppChoice);
  const featureSwitches = parseFeatureSwitches(input.featureSwitches);
  const acceptCardCandidate = parseAcceptBusinessCardCandidate(input.acceptBusinessCardCandidate);
  const hasLanguagePreferences = input.languagePreferences !== undefined;
  const languagePreferences = hasLanguagePreferences
    ? parseLanguagePreferences(input.languagePreferences)
    : undefined;
  const languagePreferencesUpdatedAt = hasLanguagePreferences
    ? parseUpdatedAt(
        "languagePreferencesUpdatedAt",
        input.languagePreferencesUpdatedAt,
      )
    : undefined;
  const hasModerationPreferences = input.moderationPreferences !== undefined;
  const moderationPreferences = hasModerationPreferences
    ? parseModerationPreferences(input.moderationPreferences)
    : undefined;
  const moderationPreferencesUpdatedAt = hasModerationPreferences
    ? parseUpdatedAt(
        "moderationPreferencesUpdatedAt",
        input.moderationPreferencesUpdatedAt,
      )
    : undefined;
  const hasNotificationPreferences =
    input.notificationPreferences !== undefined;
  const notificationPreferences = hasNotificationPreferences
    ? parseNotificationPreferences(input.notificationPreferences)
    : undefined;
  const notificationPreferencesUpdatedAt = hasNotificationPreferences
    ? parseUpdatedAt(
        "notificationPreferencesUpdatedAt",
        input.notificationPreferencesUpdatedAt,
      )
    : undefined;
  const hasLastBookmarkFolder = input.lastBookmarkFolderId !== undefined;
  const lastBookmarkFolderId = input.lastBookmarkFolderId;
  if (
    hasLastBookmarkFolder &&
    lastBookmarkFolderId !== null &&
    (typeof lastBookmarkFolderId !== "string" ||
      !UUID_RE.test(lastBookmarkFolderId))
  )
    invalid("lastBookmarkFolderId");
  const lastBookmarkFolderUpdatedAt = hasLastBookmarkFolder
    ? parseUpdatedAt(
        "lastBookmarkFolderUpdatedAt",
        input.lastBookmarkFolderUpdatedAt,
      )
    : undefined;

  const diaryDay = parseDiaryDayInput(input.detectedTimezone, input.diaryDay);

  // space へ移った（移行中の）人からは、space へ移る項目を受け付けない。
  // 一部だけ書いて残りを弾くと端末ごとに結果が食い違うので、書き込みを始める前に丸ごと止める。
  await assertPreferencesWritable(did, input);
  // 設定を space へ移した人（#421）は、ON にするのを space への書き込みだけで受け付ける。
  await assertFeatureSwitchesWritable(did, featureSwitches);

  // 生年月日は他の設定と違って上書きできない。2度目以降は declareBirthDate が 409。
  if (input.birthDate !== undefined)
    await declareBirthDate(did, { birthDate: input.birthDate });

  await putChronicleReadYears(did, chronicleReadYears);
  if (adventRead) await putAdventReadState(did, adventRead);
  await putSeasonalSeen(did, seasonalSeen);
  await putAnnouncementsClosed(did, announcementsClosed);

  if (readPositions.length) {
    await db
      .insert(nagiReadPositions)
      .values(
        readPositions.map((position) => ({
          did,
          section: position.section,
          indexedAt: new Date(position.indexedAt),
          uri: position.uri,
        })),
      )
      // 既読は前にしか進まない。復帰の遅れた端末が古い位置を送っても巻き戻らないよう、
      // クライアントの isNewerPosition と同じ (indexedAt, uri) 辞書順で勝った方だけ残す。
      // ON CONFLICT の WHERE では対象行を非修飾のテーブル名で参照する。
      .onConflictDoUpdate({
        target: [nagiReadPositions.did, nagiReadPositions.section],
        set: {
          indexedAt: sql`excluded.indexed_at`,
          uri: sql`excluded.uri`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`(excluded.indexed_at, excluded.uri) > (read_positions.indexed_at, read_positions.uri)`,
      });
  }

  if (favoritesUpdatedAt) {
    // 順序のある1本の配列なので部分マージに意味がない。updated_at による後勝ち。
    // 初回の突き合わせ（サーバとローカルの和集合）はクライアント側で作って送ってくる。
    await db
      .insert(nagiEmojiFavorites)
      .values({ did, choices: emojiFavorites, updatedAt: favoritesUpdatedAt })
      .onConflictDoUpdate({
        target: nagiEmojiFavorites.did,
        set: {
          choices: sql`excluded.choices`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > emoji_favorites.updated_at`,
      });
  }

  if (preferredName !== undefined) {
    if (preferredName === null) {
      // 空文字＝解除。行を消せば以後は表示名に戻る。
      await db
        .delete(nagiPreferredNames)
        .where(eq(nagiPreferredNames.did, did));
    } else {
      await db
        .insert(nagiPreferredNames)
        .values({ did, name: preferredName, source: "manual" })
        .onConflictDoUpdate({
          target: nagiPreferredNames.did,
          set: {
            name: sql`excluded.name`,
            // 本人が設定画面で入れた値は、会話からの自動検知より確かなので
            // source を manual に上書きする。model/prompt_version は判定由来の
            // 情報なので、手入力に変わった時点で消す。
            source: sql`excluded.source`,
            model: sql`null`,
            promptVersion: sql`null`,
            updatedAt: sql`now()`,
          },
        });
    }
  }

  if (replyLength !== undefined) {
    await db
      .insert(followers)
      .values({ did, reply_length: replyLength })
      .onConflictDoUpdate({
        target: followers.did,
        set: {
          reply_length: sql`excluded.reply_length`,
          updated_at: sql`now()`,
        },
      });
  }

  if (replyFreq !== undefined) {
    await db
      .insert(followers)
      .values({ did, reply_freq: replyFreq })
      .onConflictDoUpdate({
        target: followers.did,
        set: {
          reply_freq: sql`excluded.reply_freq`,
          updated_at: sql`now()`,
        },
      });
  }

  if (feedTabsUpdatedAt) {
    // お気に入りと同じく、順序のある1本の配列なので updated_at による後勝ち。
    await db
      .insert(nagiFeedTabs)
      .values({ did, tabs: feedTabs, updatedAt: feedTabsUpdatedAt })
      .onConflictDoUpdate({
        target: nagiFeedTabs.did,
        set: {
          tabs: sql`excluded.tabs`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > feed_tabs.updated_at`,
      });
  }

  if (tagFavoritesUpdatedAt) {
    // 絵文字のお気に入りと同じく、順序のある1本の配列なので updated_at による後勝ち。
    await db
      .insert(nagiTagFavorites)
      .values({ did, tags: tagFavorites, updatedAt: tagFavoritesUpdatedAt })
      .onConflictDoUpdate({
        target: nagiTagFavorites.did,
        set: {
          tags: sql`excluded.tags`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > tag_favorites.updated_at`,
      });
  }

  if (languagePreferences && languagePreferencesUpdatedAt) {
    await db
      .insert(nagiLanguagePreferences)
      .values({
        did,
        postLanguage: languagePreferences.post,
        translationLanguage: languagePreferences.translation,
        translationProvider: languagePreferences.provider,
        autoTranslate: languagePreferences.autoTranslate,
        updatedAt: languagePreferencesUpdatedAt,
      })
      .onConflictDoUpdate({
        target: nagiLanguagePreferences.did,
        set: {
          postLanguage: sql`excluded.post_language`,
          translationLanguage: sql`excluded.translation_language`,
          translationProvider: sql`excluded.translation_provider`,
          autoTranslate: sql`excluded.auto_translate`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > language_preferences.updated_at`,
      });
  }

  if (moderationPreferences && moderationPreferencesUpdatedAt) {
    await db
      .insert(nagiModerationPreferences)
      .values({
        did,
        ...moderationPreferences,
        updatedAt: moderationPreferencesUpdatedAt,
      })
      .onConflictDoUpdate({
        target: nagiModerationPreferences.did,
        set: {
          automatic: sql`excluded.automatic`,
          selfAi: sql`excluded.self_ai`,
          selfNsfw: sql`excluded.self_nsfw`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > moderation_preferences.updated_at`,
      });
  }

  if (notificationPreferences && notificationPreferencesUpdatedAt) {
    await db
      .insert(nagiNotificationPreferences)
      .values({
        did,
        preferences: notificationPreferences,
        updatedAt: notificationPreferencesUpdatedAt,
      })
      .onConflictDoUpdate({
        target: nagiNotificationPreferences.did,
        set: {
          preferences: sql`excluded.preferences`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > notification_preferences.updated_at`,
      });
    // Bluesky の通知の Push の宛先を、保存できた結果で更新する（古い更新は上で弾かれている）。
    await refreshBlueskyPushRecipient(did).catch((error) =>
      console.error("[bluesky-push] refresh recipient failed", error),
    );
  }

  if (lastBookmarkFolderUpdatedAt) {
    if (lastBookmarkFolderId !== null) {
      const [owned] = await db
        .select({ id: nagiBookmarkFolders.id })
        .from(nagiBookmarkFolders)
        .where(
          sql`${nagiBookmarkFolders.id} = ${lastBookmarkFolderId} and ${nagiBookmarkFolders.ownerDid} = ${did}`,
        )
        .limit(1);
      if (!owned) invalid("lastBookmarkFolderId");
    }
    await db
      .insert(nagiBookmarkPreferences)
      .values({
        did,
        lastFolderId: lastBookmarkFolderId as string | null,
        updatedAt: lastBookmarkFolderUpdatedAt,
      })
      .onConflictDoUpdate({
        target: nagiBookmarkPreferences.did,
        set: {
          lastFolderId: sql`excluded.last_folder_id`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`excluded.updated_at > bookmark_preferences.updated_at`,
      });
  }

  if (diaryDay) await putDiaryDayPreferences(did, diaryDay);
  if (showProfileApps !== undefined) await putShowProfileApps(did, showProfileApps);
  if (profileAppChoice) await putProfileAppChoice(did, profileAppChoice);
  // 「これにする」を先に行う。同じ要求で名刺を止めたなら、止めるほうが後から勝つ。
  if (acceptCardCandidate) await acceptBusinessCard(did, acceptCardCandidate);
  if (featureSwitches) await putFeatureSwitches(did, featureSwitches);

  // 送った値ではなくマージ後の確定値を返す。負けた端末はこれで自分側を直せる。
  return getPreferences(did);
}
