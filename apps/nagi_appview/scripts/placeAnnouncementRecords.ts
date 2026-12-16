/**
 * お知らせのリアクション対象のレコードを、botたんの PDS に置く（UI-21）。`scripts/deploy.sh` が毎回走らせる。
 *
 *   pnpm --filter nagi-appview announcement:record
 */
import { approvedAnnouncements } from "../src/services/announcementCatalog.js";
import { placeAnnouncementRecords } from "../src/services/announcementRecords.js";

const botDid = process.env.NAGI_BOT_DID;
if (!botDid) throw new Error("NAGI_BOT_DID がありません");
const placed = await placeAnnouncementRecords(approvedAnnouncements(), {
  botDid,
  password: process.env.NAGI_BOT_APP_PASSWORD,
});
console.log(placed.length ? `置きました: ${placed.join("、")}` : "新しく置くレコードはありません");
