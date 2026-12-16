import { db, nagiAnnouncementPushes } from "@bsky-affirmative-bot/database";
import { eq } from "drizzle-orm";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { listAllSubscriptions } from "../queries/pushSubscriptions.js";
import { loadNotificationPreferences, preferenceFor } from "./notificationPreferences.js";
import { ANNOUNCEMENT_ID } from "./announcementCatalog.js";
import { plainAnnouncementBody } from "./announcementText.js";
import { ensurePushConfigured, sendPush } from "./pushDispatch.js";
import { buildAnnouncementPushPayload } from "./pushPayload.js";

/**
 * 重要なお知らせの Push（クライアント仕様 NOTIFY-13）。
 * 文面は、配信中の `getAnnouncements` から読む。
 * デプロイ前や承認前の文面を送る事故を、配信されているものしか読まないことで防ぐ。
 */

type LocalizedText = { ja: string; en: string };
export type PushableAnnouncement = {
  id: string;
  importance: "normal" | "important";
  publishedAt: string;
  expiresAt: string;
  title: LocalizedText;
  body: LocalizedText;
};

const isText = (value: unknown): value is LocalizedText => {
  const { ja, en } = (value ?? {}) as Record<string, unknown>;
  return typeof ja === "string" && Boolean(ja) && typeof en === "string" && Boolean(en);
};

/** 送ってよいお知らせを、本文の記号を外して取り出す。送れないときは理由を投げる。 */
export function pickPushable(
  source: unknown,
  id: string,
  now = new Date(),
): PushableAnnouncement {
  const items = (source as { announcements?: unknown } | null)?.announcements;
  if (!Array.isArray(items)) throw new Error("getAnnouncements の形が不正です");
  const item = items.find((entry) => entry?.id === id) as PushableAnnouncement | undefined;
  if (!item || !ANNOUNCEMENT_ID.test(id))
    throw new Error(`お知らせ ${id} は公開されていません（未デプロイか取り下げ済み）`);
  if (item.importance !== "important") throw new Error("Push できるのは重要なお知らせだけです");
  if (!isText(item.title) || !isText(item.body)) throw new Error("題か本文がありません");
  const publishedAt = Date.parse(item.publishedAt);
  const expiresAt = Date.parse(item.expiresAt);
  // NaN との比較は false になるので、日時が壊れていても送らない。
  if (!(publishedAt <= now.getTime() && now.getTime() < expiresAt))
    throw new Error("公開期間の外です");
  return {
    ...item,
    body: { ja: plainAnnouncementBody(item.body.ja), en: plainAnnouncementBody(item.body.en) },
  };
}

export async function fetchPushable(origin: string, id: string): Promise<PushableAnnouncement> {
  const response = await fetch(new URL(`/xrpc/${NAGI.getAnnouncements}`, origin), {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`お知らせを読めません（${response.status}）`);
  return pickPushable(await response.json(), id);
}

type Subscription = Awaited<ReturnType<typeof listAllSubscriptions>>[number];

/**
 * 端末ごとに1通にまとめる。同じ端末を複数アカウントが購読していても内容は同じなので、
 * 設定で止めていないアカウントが1つでもあれば、その1件だけへ送る。
 */
export async function selectDevices(
  subscriptions: Subscription[],
  wantsPush: (did: string) => Promise<boolean>,
): Promise<Subscription[]> {
  const answers = new Map<string, boolean>();
  const devices = new Map<string, Subscription>();
  for (const sub of subscriptions) {
    if (devices.has(sub.endpoint)) continue;
    let wants = answers.get(sub.recipientDid);
    if (wants === undefined) {
      wants = await wantsPush(sub.recipientDid);
      answers.set(sub.recipientDid, wants);
    }
    if (wants) devices.set(sub.endpoint, sub);
  }
  return [...devices.values()];
}

const wantsAnnouncementPush = async (did: string) =>
  preferenceFor(await loadNotificationPreferences(did), "announcement").push;

/** 送信済みの印を付ける。既にあれば false。途中で落ちても付いたままにし、二重に送らない。 */
export async function claimAnnouncementPush(id: string): Promise<boolean> {
  const rows = await db
    .insert(nagiAnnouncementPushes)
    .values({ announcementId: id })
    .onConflictDoNothing()
    .returning({ id: nagiAnnouncementPushes.announcementId });
  return rows.length > 0;
}

const BATCH_SIZE = 50;

/**
 * mode:
 * - dry-run: 送らず、対象の端末数だけを返す。
 * - test: onlyDid の端末だけへ送る。台帳には残さない。
 * - send: 全員へ送る。1つのお知らせにつき1回だけ。
 */
export async function pushAnnouncement(
  announcement: PushableAnnouncement,
  options: { mode: "dry-run" | "send" } | { mode: "test"; onlyDid: string },
): Promise<{ devices: number; accepted: number; expired: number; failed: number }> {
  const all = await listAllSubscriptions();
  const devices = await selectDevices(
    options.mode === "test" ? all.filter((sub) => sub.recipientDid === options.onlyDid) : all,
    wantsAnnouncementPush,
  );
  const result = { devices: devices.length, accepted: 0, expired: 0, failed: 0 };
  if (options.mode === "dry-run") return result;
  if (!ensurePushConfigured()) throw new Error("Push が無効です。VAPID の鍵と NODE_ENV=production を確かめてください");
  if (options.mode === "send" && !(await claimAnnouncementPush(announcement.id)))
    throw new Error(`お知らせ ${announcement.id} は送信済みです`);
  for (let offset = 0; offset < devices.length; offset += BATCH_SIZE) {
    const sent = await Promise.all(
      devices
        .slice(offset, offset + BATCH_SIZE)
        .map((sub) =>
          sendPush(sub, sub.recipientDid, "announcement", () =>
            JSON.stringify(buildAnnouncementPushPayload(announcement, sub.locale)),
          ),
        ),
    );
    for (const status of sent) result[status] += 1;
  }
  if (options.mode === "send")
    await db
      .update(nagiAnnouncementPushes)
      .set({ finishedAt: new Date() })
      .where(eq(nagiAnnouncementPushes.announcementId, announcement.id));
  return result;
}
