import { isPainfulMaterial } from "@bsky-affirmative-bot/bot-brain";
import { MemoryService } from "@bsky-affirmative-bot/clients";

/**
 * 気まぐれポストと状況文の材料にする未読返信。つらい話はここで除く（#372）。
 *
 * どちらも、返信の内容を botたん自身の行動として書かせ、全員に公開する。渡してしまうと、
 * 誰かのつらい話が「きょうのわたし」に化ける。**`MemoryService.getUnreadReplies` を直に呼ばないこと。**
 * 除いた返信も未読の消し込み（markRepliesRead）の対象のまま。ログには件数だけを出す。
 */
export async function loadUnreadRepliesForPrompt(
  use: "status" | "whimsical",
  read: () => Promise<string[]> = () => MemoryService.getUnreadReplies(),
): Promise<string[]> {
  const replies = await read();
  const kept = replies.filter((reply) => !isPainfulMaterial(reply));
  if (kept.length < replies.length) {
    console.log(`[INFO][CARE_MATERIAL] use=${use} replies=${replies.length} omitted=${replies.length - kept.length}`);
  }
  return kept;
}
