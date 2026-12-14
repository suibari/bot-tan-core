import { eq } from "drizzle-orm";
import { db, subscribers } from "./db.js";

export interface SubscriberRecord {
  did: string;
  discordId: string | null;
  status: string;
}

export interface SubscriberRegistration {
  /** 今回の呼び出しで行を作ったか。false なら既存の行をそのまま返している。 */
  created: boolean;
  subscriber: SubscriberRecord;
}

/**
 * サブスクライバーを手動で登録する（`pnpm subscriber:add`）。
 *
 * discord_id は NULL、status は 'active' で入れる。本人が後で Discord の登録チャンネルに
 * 投稿すると、discord_bot が discord_id だけを紐付け、active はそのまま残る。
 *
 * 既に同じ DID の行があれば何も書き換えない。`MemoryService.addSubscriber` は
 * 上書き（discord_id を NULL に戻し、inactive を active にする）なので、手動登録には使わない。
 */
export async function registerSubscriberIfAbsent(did: string): Promise<SubscriberRegistration> {
  const inserted = await db.insert(subscribers)
    .values({ did, discord_id: null, status: "active" })
    .onConflictDoNothing({ target: subscribers.did })
    .returning({ did: subscribers.did, discordId: subscribers.discord_id, status: subscribers.status });
  if (inserted[0]) return { created: true, subscriber: inserted[0] };

  const [existing] = await db.select({
    did: subscribers.did,
    discordId: subscribers.discord_id,
    status: subscribers.status,
  })
    .from(subscribers)
    .where(eq(subscribers.did, did))
    .limit(1);
  if (!existing) throw new Error(`Subscriber ${did} conflicted on insert but was not found`);
  return { created: false, subscriber: existing };
}
