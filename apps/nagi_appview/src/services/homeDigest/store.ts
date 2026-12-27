import {
  botFeatureEnabledFor,
  db,
  isBotFeatureEnabled,
  loadDiaryDayHistory,
  nagiActivityCutoff,
  nagiHomeDigestStates,
  nagiHomeDigests,
  nagiPrivateListMembers,
  nagiRecentlyActive,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import { localParts } from "@bsky-affirmative-bot/shared-configs";
import { and, eq, exists, gte, lt, or, sql } from "drizzle-orm";
import { ApiError } from "../../middleware/errors.js";
import { deliverPush } from "../pushDispatch.js";
import { buildHomeDigestPushPayload } from "../pushPayload.js";
import { loadNotificationPreferences, preferenceFor } from "../notificationPreferences.js";
import { digestSummarySentence } from "@bsky-affirmative-bot/bot-brain/home-digest-summary";
import { buildHomeDigestItems, loadHomeDigestCandidates } from "./build.js";
import { hydrateHomeDigestPosts } from "../../queries/timeline.js";
import type { FeedItem } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  shouldBuildDigest,
  type HomeDigestSection,
  type HomeDigestStoredItem,
} from "./select.js";

/**
 * おるすばんbotたん（#423）の保存・更新・「見た」・Push。
 *
 * - **範囲は「最後に見たところから今まで」全部**（home_digest_states.seen_until）。3時間ごとに区切らない。
 *   「見た」は、ホームTLを開いた（recordHomeView）か、要約の「わかった」を押したこと。
 * - 1人1件。まだ見ていない要約は、新しい投稿が来たら同じ範囲の始まりのまま作り直す（30分に1回まで）。
 *   id はそのまま、範囲の終わり（coveredUntil）だけが進むので、開かないあいだの投稿は全部たまる。
 * - 要約を作った後にホームを開いたら、その要約は「届いた」扱いにして作り直さない（見ている最中に中身を変えない）。
 *   最後に開いてから SESSION_GAP_MS たったら消し、次はその時点から数える。
 * - 「わかった」は表示した要約の digestId と coveredUntil を送る。作り直されていたら 409。
 * - Push は、前の Push の後に一度もホームを見ていなければ送らない（無視されたら続けて送らない）。
 *   それに加えて1日1回まで（閲覧者のタイムゾーン）、1:00〜6:59 は7時以降へ回す。文面は決まった1文。
 */

/** 開いている要約を作り直す間隔の下限。開くたびに中身が入れ替わると目次として読めない。 */
export const REBUILD_THROTTLE_MS = 30 * 60_000;
/** ホームを開いてからこの時間、次に開かなければ「見終わった」とみなし、届いた要約を消す。 */
export const SESSION_GAP_MS = 30 * 60_000;
/** ホームを開いた記録は、この間隔より細かくは書かない（ページを読むたびに書かない）。 */
const VIEW_WRITE_INTERVAL_MS = 60_000;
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

/**
 * ホームTLを開いた（getHomeTimeline の先頭か since を読んだ）。ここまでの投稿は見たことにする。
 * 機能を止めている人の分は書かない。API プロセスから呼ぶので、メモリには何も持たない。
 */
export async function recordHomeView(viewerDid: string, now: Date = new Date()): Promise<void> {
  if (!(await isBotFeatureEnabled(viewerDid, "homeDigest"))) return;
  await db
    .insert(nagiHomeDigestStates)
    .values({ viewerDid, seenUntil: now, seenAt: now })
    .onConflictDoUpdate({
      target: nagiHomeDigestStates.viewerDid,
      set: {
        seenUntil: sql`greatest(${nagiHomeDigestStates.seenUntil}, excluded.seen_until)`,
        seenAt: sql`greatest(${nagiHomeDigestStates.seenAt}, excluded.seen_at)`,
      },
      setWhere: lt(nagiHomeDigestStates.seenAt, new Date(now.getTime() - VIEW_WRITE_INTERVAL_MS)),
    });
}

export type HomeDigestRunResult =
  | "disabled"
  | "unseen"
  | "waiting"
  | "delivered"
  | "throttled"
  | "unchanged"
  | "created"
  | "updated";

/** 1人ぶんを進める。ワーカーから1人ずつ呼ぶ。 */
export async function runHomeDigestForViewer(viewerDid: string, now: Date = new Date()): Promise<HomeDigestRunResult> {
  if (!(await isBotFeatureEnabled(viewerDid, "homeDigest"))) return "disabled";
  const state = await loadState(viewerDid);
  // 機能を入れてからまだホームを開いていない人。どこから数えるかが無いので作らない。
  if (!state) return "unseen";
  let open = await getOpenHomeDigest(viewerDid);
  if (open && state.seenAt > open.updatedAt) {
    // 要約を作った後にホームを開いた（見た、または見ずに流した）。見ている最中は変えず、
    // 開かなくなってから消す。次の要約は seen_until（開いた時点）から数える。
    if (now.getTime() - state.seenAt.getTime() < SESSION_GAP_MS) return "delivered";
    await db.delete(nagiHomeDigests).where(eq(nagiHomeDigests.id, open.id));
    open = undefined;
  }
  let result: HomeDigestRunResult;
  if (open && now.getTime() - open.updatedAt.getTime() < REBUILD_THROTTLE_MS) {
    result = "throttled";
  } else {
    const rangeStart = open?.coveredFrom ?? state.seenUntil;
    const until = new Date(now.getTime() - COMMIT_MARGIN_MS);
    const candidates = await loadHomeDigestCandidates(viewerDid, rangeStart, until);
    const newest = candidates.rows.at(-1)?.post.indexedAt;
    if (open && (!newest || newest <= open.coveredUntil)) {
      result = "unchanged";
    } else if (!open && !shouldBuildDigest({ now, seenAt: state.seenAt, unread: candidates.rows.length })) {
      result = "waiting";
    } else {
      const items = await buildHomeDigestItems(viewerDid, candidates, {
        previous: open ? parseStoredItems(open.items) : [],
        now,
      });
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

/**
 * まだ Push を決めていない要約があれば、条件を満たすときに1回だけ送る。
 * 送らないと決めたとき（前の Push を無視されている・同じ日に送った・設定で止めている）も pushedAt を入れ、
 * その要約ではもう考えない。深夜だけは決めずに朝まで待つ。
 */
export async function maybePushHomeDigest(viewerDid: string, now: Date = new Date()): Promise<void> {
  const open = await getOpenHomeDigest(viewerDid);
  if (!open || open.pushedAt) return;
  const state = await loadState(viewerDid);
  if (!state) return;
  const markPushed = () =>
    db.update(nagiHomeDigests).set({ pushedAt: now }).where(eq(nagiHomeDigests.id, open.id));
  // 前の Push の後に一度もホームを見ていない＝無視された。続けては送らない（要約は作り、開いたら見られる）。
  if (state.lastPushedAt && state.seenAt <= state.lastPushedAt) {
    await markPushed();
    return;
  }
  const history = await loadDiaryDayHistory(viewerDid);
  const timeZone = history.at(-1)?.timezone ?? "Asia/Tokyo";
  const local = localParts(now, timeZone);
  if (QUIET_HOURS.has(local.hour)) return;
  // 同じ日に2回目は送らない（要約は作る）。
  if (state.lastPushDate === local.date) {
    await markPushed();
    return;
  }
  const preference = preferenceFor(await loadNotificationPreferences(viewerDid), "homeDigest");
  await markPushed();
  if (!preference.push) return;
  await db
    .update(nagiHomeDigestStates)
    .set({ lastPushedAt: now, lastPushDate: local.date })
    .where(eq(nagiHomeDigestStates.viewerDid, viewerDid));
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
      .values({ viewerDid, seenUntil: open.coveredUntil, seenAt: now })
      .onConflictDoUpdate({
        target: nagiHomeDigestStates.viewerDid,
        set: {
          seenUntil: sql`greatest(${nagiHomeDigestStates.seenUntil}, excluded.seen_until)`,
          seenAt: sql`greatest(${nagiHomeDigestStates.seenAt}, excluded.seen_at)`,
        },
      });
  });
}

/** 機能を止めたとき。開いている要約を消す（見た位置は残す。再開したら続きから）。 */
export async function closeHomeDigest(viewerDid: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor.delete(nagiHomeDigests).where(eq(nagiHomeDigests.viewerDid, viewerDid));
}

/** 全データ削除（deleteAccountData）から呼ぶ。 */
export async function deleteHomeDigestData(viewerDid: string, executor: Pick<typeof db, "delete"> = db): Promise<void> {
  await executor.delete(nagiHomeDigests).where(eq(nagiHomeDigests.viewerDid, viewerDid));
  await executor.delete(nagiHomeDigestStates).where(eq(nagiHomeDigestStates.viewerDid, viewerDid));
}

/**
 * 要約を作る対象。Nagi に登録していて、ホームの要約を止めておらず、非公開リストに1人以上いて、
 * 直近1ヶ月に活動した人（2026-12-24 オーナー決定）。
 *
 * 活動は「投稿かリアクションをした（nagiRecentlyActive、ほかの機能と同じ期間）」または
 * 「ホームを開いた（home_digest_states.seen_at）」。読むだけの人ほど要約が要るので、ホームを開いたことも数える。
 * 離れた人への作り直し（Ollama の呼び出し）を続けないための足切りで、結果の行は消さない。戻ってきたら次の巡回で対象に戻る。
 */
export async function listHomeDigestViewers(now?: Date): Promise<string[]> {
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
        or(
          nagiRecentlyActive(nagiRegistrations.did, now),
          exists(
            db
              .select({ one: sql`1` })
              .from(nagiHomeDigestStates)
              .where(
                and(
                  eq(nagiHomeDigestStates.viewerDid, nagiRegistrations.did),
                  gte(nagiHomeDigestStates.seenAt, nagiActivityCutoff(now)),
                ),
              ),
          ),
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
  /**
   * botたんの1文（日本語）。時刻（さっき・昨日の夜…）は返す時点から数え、名前はいまの表示名を使う。
   * 書いた投稿のどれかが見えなくなっていたら返さない（消された投稿の中身を伝えない）。
   */
  summary?: string;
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
export async function getHomeDigestView(viewerDid: string, now: Date = new Date()): Promise<HomeDigestView> {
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
    const summary = summaryFor(item, visible, post, now);
    return [{ ...(item.heavy ? { ...base, author: post.author } : { ...base, post }), ...(summary ? { summary } : {}) }];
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

/** 1文は代表の作者の投稿を書いたもの。その投稿が1つでも見えなくなっていれば出さない。 */
function summaryFor(
  item: HomeDigestStoredItem,
  visible: ReadonlyMap<string, FeedItem>,
  representative: FeedItem,
  now: Date,
): string | undefined {
  if (!item.summary) return undefined;
  const authorDid = item.representativeUri.replace(/^at:\/\//, "").split("/")[0];
  const uris = item.postUris.filter((uri) => uri.replace(/^at:\/\//, "").split("/")[0] === authorDid);
  if (!uris.length || uris.some((uri) => !visible.has(uri))) return undefined;
  const posts = uris.map((uri) => visible.get(uri)!);
  const author = posts[0].author;
  const name = author.displayName || author.handle;
  if (!name || representative.author.did !== authorDid) return undefined;
  return digestSummarySentence(item.summary, {
    authorName: name,
    start: new Date(posts[0].indexedAt),
    end: new Date(posts[posts.length - 1].indexedAt),
    now,
  });
}

const SECTIONS: readonly HomeDigestSection[] = ["diary", "creative", "main"];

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
            ...(item.summary &&
            typeof item.summary.body === "string" &&
            typeof item.summary.ending === "string" &&
            item.summary.body
              ? { summary: { body: item.summary.body, ending: item.summary.ending } }
              : {}),
          },
        ]
      : [],
  );
}
