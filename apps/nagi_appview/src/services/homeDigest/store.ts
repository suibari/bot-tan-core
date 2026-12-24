import {
  botFeatureEnabledFor,
  db,
  isBotFeatureEnabled,
  loadDiaryDayHistory,
  nagiHomeDigestStates,
  nagiHomeDigests,
  nagiPrivateListMembers,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import { localParts } from "@bsky-affirmative-bot/shared-configs";
import { and, eq, exists, sql } from "drizzle-orm";
import { ApiError } from "../../middleware/errors.js";
import { deliverPush } from "../pushDispatch.js";
import { buildHomeDigestPushPayload } from "../pushPayload.js";
import { loadNotificationPreferences, preferenceFor } from "../notificationPreferences.js";
import { buildHomeDigestItems, loadHomeDigestCandidates } from "./build.js";
import { hydrateHomeDigestPosts } from "../../queries/timeline.js";
import type { FeedItem } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  digestRangeStart,
  shouldBuildDigest,
  type HomeDigestSection,
  type HomeDigestStoredItem,
} from "./select.js";

/**
 * おるすばんbotたん（#423）の保存・更新・「わかった」・Push。
 *
 * - 1人1件。開いている要約があれば、新しい投稿が来たときに作り直す（REBUILD_THROTTLE_MS に1回まで）。
 *   id はそのまま、範囲の終わり（coveredUntil）だけが進む。
 * - 「わかった」は表示した要約の digestId と coveredUntil を送る。作り直されていたら 409 で返し、
 *   見ていない分まで既読にしない。
 * - Push は1日1回まで（閲覧者のタイムゾーン）、1:00〜6:59 は送らず7時以降へ回す。文面は決まった1文。
 */

/** 開いている要約を作り直す間隔の下限。開くたびに中身が入れ替わると目次として読めない。 */
export const REBUILD_THROTTLE_MS = 30 * 60_000;
/**
 * 要約の範囲の終わりを今より少し前にする。indexed_at は insert の時刻なので、トランザクションが
 * 遅れてコミットされた行が「範囲の内側なのに後から現れる」のを避ける。
 */
const COMMIT_MARGIN_MS = 60_000;
/** Push を送らない時刻（閲覧者のタイムゾーンの時）。 */
const QUIET_HOURS = new Set([1, 2, 3, 4, 5, 6]);

export type HomeDigestRow = typeof nagiHomeDigests.$inferSelect;

export async function getOpenHomeDigest(viewerDid: string): Promise<HomeDigestRow | undefined> {
  const [row] = await db.select().from(nagiHomeDigests).where(eq(nagiHomeDigests.viewerDid, viewerDid)).limit(1);
  return row;
}

async function loadState(viewerDid: string) {
  const [row] = await db
    .select()
    .from(nagiHomeDigestStates)
    .where(eq(nagiHomeDigestStates.viewerDid, viewerDid))
    .limit(1);
  return row;
}

export type HomeDigestRunResult = "disabled" | "waiting" | "throttled" | "unchanged" | "created" | "updated";

/** 1人ぶんを進める。ワーカーから1人ずつ呼ぶ。 */
export async function runHomeDigestForViewer(viewerDid: string, now: Date = new Date()): Promise<HomeDigestRunResult> {
  if (!(await isBotFeatureEnabled(viewerDid, "homeDigest"))) return "disabled";
  const [state, open] = await Promise.all([loadState(viewerDid), getOpenHomeDigest(viewerDid)]);
  let result: HomeDigestRunResult;
  if (open && now.getTime() - open.updatedAt.getTime() < REBUILD_THROTTLE_MS) {
    result = "throttled";
  } else {
    const rangeStart = open?.coveredFrom ?? digestRangeStart(state?.ackedUntil, now);
    const until = new Date(now.getTime() - COMMIT_MARGIN_MS);
    const candidates = await loadHomeDigestCandidates(viewerDid, rangeStart, until);
    const newest = candidates.rows.at(-1)?.post.indexedAt;
    if (open && (!newest || newest <= open.coveredUntil)) {
      result = "unchanged";
    } else if (
      !open &&
      !shouldBuildDigest({ now, ackedAt: state?.ackedAt ?? new Date(0), unread: candidates.rows.length })
    ) {
      result = "waiting";
    } else {
      const items = await buildHomeDigestItems(viewerDid, candidates);
      if (!items.length) {
        result = "waiting";
      } else {
        const coveredUntil = newest!;
        if (open) {
          await db
            .update(nagiHomeDigests)
            .set({ coveredUntil, items, updatedAt: now })
            .where(eq(nagiHomeDigests.id, open.id));
          result = "updated";
        } else {
          await db
            .insert(nagiHomeDigests)
            .values({ viewerDid, coveredFrom: rangeStart, coveredUntil, items, createdAt: now, updatedAt: now })
            .onConflictDoNothing({ target: nagiHomeDigests.viewerDid });
          result = "created";
        }
      }
    }
  }
  await maybePushHomeDigest(viewerDid, now);
  return result;
}

/** まだ Push していない要約があれば、条件を満たすときに1回だけ送る。 */
export async function maybePushHomeDigest(viewerDid: string, now: Date = new Date()): Promise<void> {
  const open = await getOpenHomeDigest(viewerDid);
  if (!open || open.pushedAt) return;
  const history = await loadDiaryDayHistory(viewerDid);
  const timeZone = history.at(-1)?.timezone ?? "Asia/Tokyo";
  const local = localParts(now, timeZone);
  if (QUIET_HOURS.has(local.hour)) return;
  const state = await loadState(viewerDid);
  const markPushed = () =>
    db.update(nagiHomeDigests).set({ pushedAt: now }).where(eq(nagiHomeDigests.id, open.id));
  // 同じ日に2回目は送らない（要約は作る）。
  if (state?.lastPushDate === local.date) {
    await markPushed();
    return;
  }
  const preference = preferenceFor(await loadNotificationPreferences(viewerDid), "homeDigest");
  await markPushed();
  if (!preference.push) return;
  await db
    .insert(nagiHomeDigestStates)
    .values({
      viewerDid,
      // 初回は「わかった」の位置が無い。要約を作った範囲の始まりを仮に入れる（ack で上書きされる）。
      ackedUntil: open.coveredFrom,
      ackedAt: state?.ackedAt ?? new Date(0),
      lastPushDate: local.date,
    })
    .onConflictDoUpdate({ target: nagiHomeDigestStates.viewerDid, set: { lastPushDate: local.date } });
  await deliverPush(viewerDid, "homeDigest", async (locale) => buildHomeDigestPushPayload(open.id, locale));
}

/**
 * 「わかった」。表示した要約（digestId と coveredUntil）が今も同じときだけ受け付け、要約を消して位置を進める。
 * 作り直されていたら 409（クライアントは読み直して見せ直す）。要約が無ければ何もしない。
 */
export async function ackHomeDigest(
  viewerDid: string,
  input: { digestId: string; coveredUntil: string },
  now: Date = new Date(),
): Promise<void> {
  const coveredUntil = new Date(input.coveredUntil);
  if (Number.isNaN(coveredUntil.getTime())) throw new ApiError(400, "invalid_request", "coveredUntil must be a datetime");
  await db.transaction(async (tx) => {
    const [open] = await tx
      .select()
      .from(nagiHomeDigests)
      .where(eq(nagiHomeDigests.viewerDid, viewerDid))
      .for("update")
      .limit(1);
    if (!open) return;
    if (open.id !== input.digestId || open.coveredUntil.getTime() !== coveredUntil.getTime())
      throw new ApiError(409, "home_digest_updated", "The home digest has been updated");
    await tx.delete(nagiHomeDigests).where(eq(nagiHomeDigests.id, open.id));
    await tx
      .insert(nagiHomeDigestStates)
      .values({ viewerDid, ackedUntil: open.coveredUntil, ackedAt: now })
      .onConflictDoUpdate({
        target: nagiHomeDigestStates.viewerDid,
        set: { ackedUntil: open.coveredUntil, ackedAt: now },
      });
  });
}

/** 機能を止めたとき。開いている要約を消す（位置は残す。再開したら続きから）。 */
export async function closeHomeDigest(viewerDid: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor.delete(nagiHomeDigests).where(eq(nagiHomeDigests.viewerDid, viewerDid));
}

/** 全データ削除（deleteAccountData）から呼ぶ。 */
export async function deleteHomeDigestData(viewerDid: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor.delete(nagiHomeDigests).where(eq(nagiHomeDigests.viewerDid, viewerDid));
  await executor.delete(nagiHomeDigestStates).where(eq(nagiHomeDigestStates.viewerDid, viewerDid));
}

/**
 * 要約を作る対象。Nagi に登録していて、ホームの要約を止めておらず、非公開リストに1人以上いる人。
 * 活動期間（nagiRecentlyActive）では絞らない。投稿もリアクションもせず読むだけの人ほど要約が要るため。
 */
export async function listHomeDigestViewers(): Promise<string[]> {
  const rows = await db
    .select({ did: nagiRegistrations.did })
    .from(nagiRegistrations)
    .where(
      and(
        botFeatureEnabledFor(nagiRegistrations.did, "homeDigest"),
        exists(
          db
            .select({ one: sql`1` })
            .from(nagiPrivateListMembers)
            .where(eq(nagiPrivateListMembers.ownerDid, nagiRegistrations.did)),
        ),
      ),
    );
  return rows.map((row) => row.did);
}

/** getHomeDigest の1個。重い開示のグループは本文を返さず、作者と URI だけにする。 */
export type HomeDigestItemView = {
  section: HomeDigestSection;
  uri: string;
  /** いま見えている投稿の数（代表を含む）。 */
  postCount: number;
  authorCount: number;
  heavy: boolean;
  rare: boolean;
  /** 代表の投稿（FeedItem）。heavy のときは無い。 */
  post?: FeedItem;
  /** heavy のときだけ。代表の作者。 */
  author?: FeedItem["author"];
};

export type HomeDigestView = {
  digest?: {
    digestId: string;
    coveredFrom: string;
    coveredUntil: string;
    items: HomeDigestItemView[];
  };
};

/**
 * 開いている要約を返す。載せた投稿は、表示のたびにホームの可視性で絞り直す（hydrateHomeDigestPosts）。
 * 代表が見えなくなったら、同じグループのほかの投稿を代表にする。全部見えなければその1個を落とす。
 * 機能を止めている人には返さない。
 */
export async function getHomeDigestView(viewerDid: string): Promise<HomeDigestView> {
  if (!(await isBotFeatureEnabled(viewerDid, "homeDigest"))) return {};
  const open = await getOpenHomeDigest(viewerDid);
  if (!open) return {};
  const stored = parseStoredItems(open.items);
  const visible = await hydrateHomeDigestPosts(viewerDid, [...new Set(stored.flatMap((item) => item.postUris))]);
  const items = stored.flatMap((item): HomeDigestItemView[] => {
    const uris = item.postUris.filter((uri) => visible.has(uri));
    if (!uris.length) return [];
    const uri = visible.has(item.representativeUri) ? item.representativeUri : uris[0];
    const post = visible.get(uri)!;
    const base = {
      section: item.section,
      uri,
      postCount: uris.length,
      authorCount: new Set(uris.map((u) => visible.get(u)!.author.did)).size,
      heavy: item.heavy,
      rare: item.rare,
    };
    return [item.heavy ? { ...base, author: post.author } : { ...base, post }];
  });
  if (!items.length) return {};
  return {
    digest: {
      digestId: open.id,
      coveredFrom: open.coveredFrom.toISOString(),
      coveredUntil: open.coveredUntil.toISOString(),
      items,
    },
  };
}

const SECTIONS: readonly HomeDigestSection[] = ["toViewer", "diary", "creative", "main"];

/** jsonb を読み戻す。壊れた個は捨てる。 */
export function parseStoredItems(raw: unknown): HomeDigestStoredItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: any) =>
    item &&
    SECTIONS.includes(item.section) &&
    typeof item.representativeUri === "string" &&
    Array.isArray(item.postUris) &&
    item.postUris.every((uri: unknown) => typeof uri === "string")
      ? [
          {
            section: item.section,
            representativeUri: item.representativeUri,
            postUris: item.postUris,
            authorDids: Array.isArray(item.authorDids) ? item.authorDids : [],
            heavy: item.heavy === true,
            rare: item.rare === true,
          },
        ]
      : [],
  );
}
