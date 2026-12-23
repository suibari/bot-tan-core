import { randomBytes } from "node:crypto";
import {
  botFeatureOptOuts,
  db,
  nagiActivityAnalysisPauses,
  nagiBookmarkFolders,
  nagiBookmarkPreferences,
  nagiBookmarks,
  nagiDiaryDayPreferences,
  nagiDrafts,
  nagiEmojiFavorites,
  nagiFeedTabs,
  nagiLanguagePreferences,
  nagiModerationPreferences,
  nagiMutes,
  nagiNotificationPreferences,
  nagiPrivateListMembers,
  nagiPrivateSpaces,
  nagiTagFavorites,
} from "@bsky-affirmative-bot/database";
import {
  NAGI_FEATURE_SWITCHES,
  nagiPrivateSpaceUri,
  type ExportPrivateDataView,
  type NagiFeatureSwitch,
  type PendingFeatureOff,
  type PrivateSpaceStatusView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { asc, eq, sql } from "drizzle-orm";
import { config } from "../config.js";
import { withPrivateSpaceLock } from "../ingest/didLock.js";
import { ApiError } from "../middleware/errors.js";
import { toPrivateSettingsRecords, toPrivateSpaceRecords, type PrivateRows } from "./records.js";
import { loadPrivateStorage, settingsInSpace, storageMode, type StorageRow } from "./guard.js";
import { forgetSpaceSession } from "./sessions.js";

/**
 * 本人の非公開データの保存先。docs/atproto-spaces-migration.md 3.5 / 4章。
 *
 * ここで扱うのは「どこが正本か」の切り替えと、移行用の書き出し。門番は guard.ts、
 * space からの取り込みと移行の完了は sync.ts。
 */

/** 受け付けた OFF（列の jsonb）を、知っているキーだけ時刻の古い順に並べる。 */
export function pendingFeatureOffs(row: StorageRow | undefined): PendingFeatureOff[] {
  const raw = row?.pendingFeatureOffs ?? {};
  return Object.entries(raw)
    .filter(
      (entry): entry is [NagiFeatureSwitch, string] =>
        (NAGI_FEATURE_SWITCHES as readonly string[]).includes(entry[0]) &&
        typeof entry[1] === "string" &&
        !Number.isNaN(Date.parse(entry[1])),
    )
    .map(([feature, at]) => ({ feature, at }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export const statusView = (row: StorageRow | undefined): PrivateSpaceStatusView => {
  const pending = settingsInSpace(row) ? pendingFeatureOffs(row) : [];
  return {
    enabled: config.privateSpaceEnabled,
    storage: storageMode(row),
    ...(row ? { space: row.spaceUri, changedAt: row.changedAt.toISOString() } : {}),
    ...(row?.syncedAt ? { syncedAt: row.syncedAt.toISOString() } : {}),
    settingsStorage: settingsInSpace(row) ? "space" : "appview",
    ...(pending.length ? { pendingFeatureOffs: pending } : {}),
    ...(settingsInSpace(row) && row!.bundledPausePeriods
      ? { bundledPausePeriods: row!.bundledPausePeriods }
      : {}),
  };
};

/** 設定（#421）を AppView 保存へ戻すときの列。移行を始める・戻す・space が消えたときに使う。 */
export const SETTINGS_IN_APPVIEW = {
  settingsMovedAt: null,
  pendingFeatureOffs: {},
  bundledPausePeriods: 0,
} as const;

export async function getPrivateSpaceStatus(did: string) {
  return statusView(await loadPrivateStorage(did));
}

/**
 * 移行を始める。同じ space で既に移行中なら、そのまま続けられるよう成功を返す
 * （途中で閉じたタブからの再開）。
 */
export async function beginPrivateSpaceMigration(
  did: string,
  space: unknown,
): Promise<PrivateSpaceStatusView> {
  if (!config.privateSpaceEnabled)
    throw new ApiError(404, "not_enabled", "Private space migration is not enabled");
  // authority を本人に固定する。他人の space を自分の正本として登録させない。
  if (space !== nagiPrivateSpaceUri(did))
    throw new ApiError(400, "invalid_request", "space must be your own Nagi private space");
  const spaceUri = space as string;
  return withPrivateSpaceLock(did, () => db.transaction(async (tx) => {
    // ブックマーク・下書き・非公開リストの書き込みと同じロック。門番の確認から書き込みまでの
    // 間に移行が始まって、書き出しから漏れる行ができないようにする。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${did}))`);
    const current = await loadPrivateStorage(did, tx);
    if (storageMode(current) === "space")
      throw new ApiError(409, "already_migrated", "Private data is already in your PDS");
    if (storageMode(current) === "migrating") return statusView(current);
    const [row] = await tx
      .insert(nagiPrivateSpaces)
      // 通知の token は登録をまたいで同じ値を使う（space host は endpoint と token で登録を識別する）。
      .values({ did, storage: "migrating", spaceUri, notifyToken: randomBytes(24).toString("base64url") })
      .onConflictDoUpdate({
        target: nagiPrivateSpaces.did,
        set: { storage: "migrating", spaceUri, changedAt: new Date(), ...SETTINGS_IN_APPVIEW },
      })
      .returning();
    return statusView(row);
  }));
}

/**
 * AppView 保存へ戻す。移行中の中断にも、移行後に戻すのにも使う。
 * AppView のテーブルは space から取り込んだコピーのまま残っているので、そのまま正本に戻れる。
 * 本人の PDS の space は消さない（本人の持ち物。消すならクライアントが deleteSpace する）。
 */
export async function abortPrivateSpaceMigration(
  did: string,
): Promise<PrivateSpaceStatusView> {
  return withPrivateSpaceLock(did, () => db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${did}))`);
    forgetSpaceSession(did);
    const [row] = await tx
      .update(nagiPrivateSpaces)
      // 設定も AppView の表が正本に戻る。表は space から取り込んだコピー（受け付けた OFF を含む）のまま。
      .set({ storage: "appview", changedAt: new Date(), dirtyAt: null, ...SETTINGS_IN_APPVIEW })
      .where(eq(nagiPrivateSpaces.did, did))
      .returning();
    return statusView(row);
  }));
}

export async function loadPrivateRows(did: string): Promise<PrivateRows> {
  const single = async <T>(rows: Promise<T[]>) => (await rows)[0];
  const [
    mutes,
    privateListMembers,
    bookmarkFolders,
    bookmarks,
    drafts,
    languagePreferences,
    moderationPreferences,
    notificationPreferences,
    bookmarkPreferences,
    diaryDayPreferences,
    emojiFavorites,
    tagFavorites,
    feedTabs,
    settings,
  ] = await Promise.all([
    db.select().from(nagiMutes).where(eq(nagiMutes.muterDid, did)),
    db
      .select()
      .from(nagiPrivateListMembers)
      .where(eq(nagiPrivateListMembers.ownerDid, did)),
    db
      .select()
      .from(nagiBookmarkFolders)
      .where(eq(nagiBookmarkFolders.ownerDid, did))
      .orderBy(asc(nagiBookmarkFolders.createdAt)),
    db
      .select()
      .from(nagiBookmarks)
      .where(eq(nagiBookmarks.ownerDid, did))
      .orderBy(asc(nagiBookmarks.createdAt)),
    db.select().from(nagiDrafts).where(eq(nagiDrafts.ownerDid, did)),
    single(
      db
        .select()
        .from(nagiLanguagePreferences)
        .where(eq(nagiLanguagePreferences.did, did)),
    ),
    single(
      db
        .select()
        .from(nagiModerationPreferences)
        .where(eq(nagiModerationPreferences.did, did)),
    ),
    single(
      db
        .select()
        .from(nagiNotificationPreferences)
        .where(eq(nagiNotificationPreferences.did, did)),
    ),
    single(
      db
        .select()
        .from(nagiBookmarkPreferences)
        .where(eq(nagiBookmarkPreferences.did, did)),
    ),
    single(
      db
        .select()
        .from(nagiDiaryDayPreferences)
        .where(eq(nagiDiaryDayPreferences.did, did)),
    ),
    single(db.select().from(nagiEmojiFavorites).where(eq(nagiEmojiFavorites.did, did))),
    single(db.select().from(nagiTagFavorites).where(eq(nagiTagFavorites.did, did))),
    single(db.select().from(nagiFeedTabs).where(eq(nagiFeedTabs.did, did))),
    loadSettingsRows(did),
  ]);
  return {
    mutes,
    privateListMembers,
    bookmarkFolders,
    bookmarks,
    drafts,
    languagePreferences,
    moderationPreferences,
    notificationPreferences,
    bookmarkPreferences,
    diaryDayPreferences,
    emojiFavorites,
    tagFavorites,
    feedTabs,
    ...settings,
  };
}

/** 設定（#421）の行。 */
export async function loadSettingsRows(
  did: string,
): Promise<Required<Pick<PrivateRows, "featureOptOuts" | "activityAnalysisPauses">>> {
  const [featureOptOuts, activityAnalysisPauses] = await Promise.all([
    db.select().from(botFeatureOptOuts).where(eq(botFeatureOptOuts.did, did)),
    db
      .select()
      .from(nagiActivityAnalysisPauses)
      .where(eq(nagiActivityAnalysisPauses.did, did))
      .orderBy(asc(nagiActivityAnalysisPauses.startedAt)),
  ]);
  return { featureOptOuts, activityAnalysisPauses };
}

/**
 * 移行中だけ、AppView の行を space へ書く形で返す。移行中は書き込みを止めているので、
 * ここで返した内容と space に書いた内容のあいだに AppView 側の更新は入らない。
 */
export async function exportPrivateData(
  did: string,
  scope: unknown = "all",
): Promise<ExportPrivateDataView> {
  const row = await loadPrivateStorage(did);
  if (scope === "settings") {
    // 移行済みで、設定（#421）をまだ移していない人だけ。表の書き込みは止めないので、書き出してから
    // 照合するまでに設定が変わったら、照合の食い違いで気づいて書き直してもらう。
    if (storageMode(row) !== "space" || settingsInSpace(row))
      throw new ApiError(409, "not_migrating", "Settings are not waiting to move");
    return { records: toPrivateSettingsRecords(await loadSettingsRows(did)) };
  }
  if (scope !== "all" && scope !== undefined)
    throw new ApiError(400, "invalid_request", "Invalid scope");
  if (storageMode(row) !== "migrating")
    throw new ApiError(409, "not_migrating", "Begin the migration first");
  return { records: toPrivateSpaceRecords(await loadPrivateRows(did)) };
}
