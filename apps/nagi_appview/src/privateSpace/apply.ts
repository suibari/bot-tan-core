import {
  db,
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
  nagiTagFavorites,
  putDiaryDayPreferences,
} from "@bsky-affirmative-bot/database";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { BOOKMARK_FOLDER_LIMIT, BOOKMARK_LIMIT } from "../queries/bookmarks.js";
import { DRAFT_LIMIT } from "../queries/drafts.js";
import { PRIVATE_LIST_LIMIT } from "../queries/privateList.js";
import { refreshBlueskyPushRecipient } from "../services/blueskyPush.js";
import { loadPrivateStorage, storageMode, type StorageRow } from "./guard.js";
import type { ParsedPrivateRecord } from "./records.js";

/**
 * space から取り込んだ1人分のレコードで、AppView のテーブル（読み取り用のコピー）を置き換える。
 *
 * space が正本なので、space に無い行は消す。従来の API が入口で守っていた上限
 * （非公開リスト200人・フォルダ100・ブックマーク1万・下書き30）は、space には本人が
 * いくらでも書けるので、ここで新しいものから順に上限まで取る。
 *
 * 下書きとフォルダの id は全ユーザで一意の UUID。他人の行と同じ id を持ち込まれても
 * 他人の行を上書きしないよう、その id のレコードは飛ばす。
 */

type Of<K extends ParsedPrivateRecord["kind"]> = Extract<ParsedPrivateRecord, { kind: K }>;

const newestFirst = <T>(items: T[], at: (item: T) => Date) =>
  [...items].sort((a, b) => at(b).getTime() - at(a).getTime());

export type ApplyResult = { applied: number; skipped: number };

export async function applySpaceSnapshot(
  expected: StorageRow,
  records: ParsedPrivateRecord[],
): Promise<ApplyResult | undefined> {
  const { did } = expected;
  const of = <K extends ParsedPrivateRecord["kind"]>(kind: K) =>
    records.filter((record): record is Of<K> => record.kind === kind);
  const single = <K extends ParsedPrivateRecord["kind"]>(kind: K) => of(kind)[0];
  let skipped = 0;
  let applied = 0;

  const notification = single("notificationPreferences");
  const notificationBefore = await db
    .select({ preferences: nagiNotificationPreferences.preferences })
    .from(nagiNotificationPreferences)
    .where(eq(nagiNotificationPreferences.did, did))
    .limit(1);

  const appliedToCurrentSpace = await db.transaction(async (tx) => {
    // 従来の書き込み API と同じロック。取り込みの途中に AppView 側の書き込みが割り込まないようにする。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${did}))`);
    const current = await loadPrivateStorage(did, tx);
    if (
      !current ||
      storageMode(current) !== "space" ||
      current.notifyToken !== expected.notifyToken ||
      current.changedAt.getTime() !== expected.changedAt.getTime()
    ) return false;

    // ミュート
    const mutes = new Map(of("mute").map((m) => [`${m.subjectType}\u0000${m.subject}`, m]));
    await tx.delete(nagiMutes).where(eq(nagiMutes.muterDid, did));
    if (mutes.size) {
      await tx
        .insert(nagiMutes)
        .values([...mutes.values()].map((m) => ({
          muterDid: did,
          subjectType: m.subjectType,
          subject: m.subject,
          createdAt: m.createdAt,
        })))
        .onConflictDoNothing();
      applied += mutes.size;
    }

    // 非公開リスト
    const members = newestFirst(of("listMember"), (m) => m.createdAt);
    const keptMembers = members.slice(0, PRIVATE_LIST_LIMIT);
    skipped += members.length - keptMembers.length;
    await tx.delete(nagiPrivateListMembers).where(eq(nagiPrivateListMembers.ownerDid, did));
    if (keptMembers.length) {
      await tx
        .insert(nagiPrivateListMembers)
        .values(keptMembers.map((m) => ({ ownerDid: did, memberDid: m.memberDid, createdAt: m.createdAt })))
        .onConflictDoNothing();
      applied += keptMembers.length;
    }

    // フォルダとブックマーク（ブックマークはフォルダの削除で cascade されるので先に消す必要はない）
    const folderRecords = of("bookmarkFolder");
    const foreignFolders = await foreignIds(tx, "folder", did, folderRecords.map((f) => f.id));
    const folders = newestFirst(
      folderRecords.filter((f) => !foreignFolders.has(f.id)),
      (f) => f.createdAt,
    )
      .reverse()
      .slice(0, BOOKMARK_FOLDER_LIMIT);
    skipped += folderRecords.length - folders.length;
    // 既定フォルダは1人1つ（一意索引）。複数あれば最も古いものだけを既定にする。
    let hasDefault = false;
    const folderRows = folders.map((f) => {
      const isDefault = f.isDefault && !hasDefault;
      if (isDefault) hasDefault = true;
      return { id: f.id, ownerDid: did, name: f.name, isDefault, createdAt: f.createdAt, updatedAt: f.updatedAt };
    });
    await tx.delete(nagiBookmarks).where(eq(nagiBookmarks.ownerDid, did));
    await tx.delete(nagiBookmarkFolders).where(eq(nagiBookmarkFolders.ownerDid, did));
    if (folderRows.length) {
      await tx.insert(nagiBookmarkFolders).values(folderRows);
      applied += folderRows.length;
    }
    const folderIds = new Set(folderRows.map((f) => f.id));
    const bookmarkRecords = of("bookmark");
    const bookmarks = newestFirst(
      bookmarkRecords.filter((b) => folderIds.has(b.folderId)),
      (b) => b.createdAt,
    ).slice(0, BOOKMARK_LIMIT);
    skipped += bookmarkRecords.length - bookmarks.length;
    if (bookmarks.length) {
      await tx
        .insert(nagiBookmarks)
        .values(bookmarks.map((b) => ({
          ownerDid: did,
          folderId: b.folderId,
          subjectUri: b.subjectUri,
          subjectType: b.subjectType,
          createdAt: b.createdAt,
        })))
        .onConflictDoNothing();
      applied += bookmarks.length;
    }

    // 下書き
    const draftRecords = of("draft");
    const foreignDrafts = await foreignIds(tx, "draft", did, draftRecords.map((d) => d.id));
    const drafts = newestFirst(
      draftRecords.filter((d) => !foreignDrafts.has(d.id)),
      (d) => d.updatedAt,
    ).slice(0, DRAFT_LIMIT);
    skipped += draftRecords.length - drafts.length;
    await tx.delete(nagiDrafts).where(eq(nagiDrafts.ownerDid, did));
    if (drafts.length) {
      await tx.insert(nagiDrafts).values(drafts.map((d) => ({
        id: d.id,
        ownerDid: did,
        content: d.content,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      })));
      applied += drafts.length;
    }

    // 1人1件の設定
    const language = single("languagePreferences");
    await tx.delete(nagiLanguagePreferences).where(eq(nagiLanguagePreferences.did, did));
    if (language) {
      await tx.insert(nagiLanguagePreferences).values({
        did,
        postLanguage: language.preferences.post,
        translationLanguage: language.preferences.translation,
        translationProvider: language.preferences.provider,
        autoTranslate: language.preferences.autoTranslate,
        updatedAt: language.updatedAt,
      });
      applied++;
    }
    const moderation = single("moderationPreferences");
    await tx.delete(nagiModerationPreferences).where(eq(nagiModerationPreferences.did, did));
    if (moderation) {
      await tx.insert(nagiModerationPreferences).values({ did, ...moderation.preferences, updatedAt: moderation.updatedAt });
      applied++;
    }
    await tx.delete(nagiNotificationPreferences).where(eq(nagiNotificationPreferences.did, did));
    if (notification) {
      await tx.insert(nagiNotificationPreferences).values({
        did,
        preferences: notification.preferences,
        updatedAt: notification.updatedAt,
      });
      applied++;
    }
    const bookmarkPreference = single("bookmarkPreferences");
    await tx.delete(nagiBookmarkPreferences).where(eq(nagiBookmarkPreferences.did, did));
    if (bookmarkPreference) {
      const lastFolderId =
        bookmarkPreference.lastFolderId && folderIds.has(bookmarkPreference.lastFolderId)
          ? bookmarkPreference.lastFolderId
          : null;
      await tx.insert(nagiBookmarkPreferences).values({ did, lastFolderId, updatedAt: bookmarkPreference.updatedAt });
      applied++;
    }
    const emoji = single("emojiFavorites");
    await tx.delete(nagiEmojiFavorites).where(eq(nagiEmojiFavorites.did, did));
    if (emoji) {
      await tx.insert(nagiEmojiFavorites).values({ did, choices: emoji.choices, updatedAt: emoji.updatedAt });
      applied++;
    }
    const tags = single("tagFavorites");
    await tx.delete(nagiTagFavorites).where(eq(nagiTagFavorites.did, did));
    if (tags) {
      await tx.insert(nagiTagFavorites).values({ did, tags: tags.tags, updatedAt: tags.updatedAt });
      applied++;
    }
    const tabs = single("feedTabs");
    await tx.delete(nagiFeedTabs).where(eq(nagiFeedTabs.did, did));
    if (tabs) {
      await tx.insert(nagiFeedTabs).values({ did, tabs: tabs.tabs, updatedAt: tabs.updatedAt });
      applied++;
    }
    return true;
  });
  if (!appliedToCurrentSpace) return undefined;

  // 日記の区切りは履歴（いつから効くか）を伴うので、専用の保存処理を通す。値が変わったときだけ。
  // 自動検出のタイムゾーンは AppView が正本なので触らない。
  const diaryDay = single("diaryDay");
  const desired = {
    manualTimezone: diaryDay?.manualTimezone ?? null,
    startHour: diaryDay?.startHour ?? null,
  };
  const [diaryRow] = await db
    .select({
      manualTimezone: nagiDiaryDayPreferences.manualTimezone,
      startHour: nagiDiaryDayPreferences.startHour,
    })
    .from(nagiDiaryDayPreferences)
    .where(eq(nagiDiaryDayPreferences.did, did))
    .limit(1);
  if (
    (diaryRow?.manualTimezone ?? null) !== desired.manualTimezone ||
    (diaryRow?.startHour ?? null) !== desired.startHour
  ) {
    await putDiaryDayPreferences(did, desired);
  }
  if (diaryDay) applied++;

  // Bluesky の通知の Push の宛先は通知設定から決まる。変わったときだけ作り直す。
  if (JSON.stringify(notificationBefore[0]?.preferences ?? null) !== JSON.stringify(notification?.preferences ?? null)) {
    await refreshBlueskyPushRecipient(did).catch((error) =>
      console.error("[bluesky-push] refresh recipient failed", error),
    );
  }
  return { applied, skipped };

  // 関数宣言の巻き上げで、上の transaction から使う。
  async function foreignIds(
    tx: Pick<typeof db, "select">,
    kind: "folder" | "draft",
    ownerDid: string,
    ids: string[],
  ): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const rows =
      kind === "folder"
        ? await tx
            .select({ id: nagiBookmarkFolders.id })
            .from(nagiBookmarkFolders)
            .where(and(inArray(nagiBookmarkFolders.id, ids), ne(nagiBookmarkFolders.ownerDid, ownerDid)))
        : await tx
            .select({ id: nagiDrafts.id })
            .from(nagiDrafts)
            .where(and(inArray(nagiDrafts.id, ids), ne(nagiDrafts.ownerDid, ownerDid)));
    return new Set(rows.map((row) => row.id));
  }
}
