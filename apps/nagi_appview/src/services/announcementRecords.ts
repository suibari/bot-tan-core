import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { findPds, xrpc as call } from "./botRepoClient.js";
import {
  announcementRecord,
  announcementSubject,
  type Announcement,
} from "./announcementCatalog.js";

/**
 * リアクション対象のレコードのうち、まだ無いものを botたんの PDS に置く（クライアント仕様 UI-21）。
 * デプロイのたびに走る。あるレコードには触れず、全部あればログインもしない。
 * 置いた id を返す。
 */
export async function placeAnnouncementRecords(
  items: readonly Announcement[],
  { botDid, password, now = Date.now() }: { botDid: string; password?: string; now?: number },
): Promise<string[]> {
  const targets = items.filter((item) => !item.withdrawn && now < Date.parse(item.expiresAt));
  const placed: string[] = [];
  if (!targets.length) return placed;
  const pds = await findPds(botDid);
  let token: string | undefined;
  for (const item of targets) {
    const target = { repo: botDid, collection: NAGI.announcement, rkey: item.id };
    let record = await call(pds, "com.atproto.repo.getRecord", { query: target });
    if (!record) {
      if (!password) throw new Error("NAGI_BOT_APP_PASSWORD がありません");
      token ??= (
        await call(pds, "com.atproto.server.createSession", {
          body: { identifier: botDid, password },
        })
      ).accessJwt as string;
      record = await call(pds, "com.atproto.repo.putRecord", {
        token,
        body: { ...target, record: announcementRecord(item), validate: false, swapRecord: null },
      });
      placed.push(item.id);
    }
    if (record?.cid !== (await announcementSubject(item, botDid)).cid)
      throw new Error(`${item.id}: PDS のレコードが、配信している参照と違います`);
  }
  return placed;
}
