/**
 * 運営の全体措置（API-19・API-20）を一覧し、元に戻す。Discord の通知が流れて
 * 「元に戻す」ボタンが見つからないときに使う。
 *
 * 使い方:
 *   pnpm --filter nagi-appview moderation:actions                                  # 一覧
 *   pnpm --filter nagi-appview moderation:actions --revert post at://did:plc:x/com.suibari.nagi.post/3abc
 *   pnpm --filter nagi-appview moderation:actions --revert reaction "did:plc:reactor at://did:plc:x/com.suibari.nagi.post/3abc"
 *   pnpm --filter nagi-appview moderation:actions --revert emoji_author did:plc:x
 */
import { client } from "@bsky-affirmative-bot/database";
import {
  listOperatorActions,
  revertOperatorAction,
  type OperatorTargetType,
} from "../src/queries/reportActions.js";

const TYPES: OperatorTargetType[] = ["post", "reaction", "emoji", "emoji_author"];
const revertAt = process.argv.indexOf("--revert");

try {
  if (revertAt >= 0) {
    const targetType = process.argv[revertAt + 1] as OperatorTargetType;
    const targetKey = process.argv[revertAt + 2];
    if (!TYPES.includes(targetType) || !targetKey)
      throw new Error(`Usage: --revert <${TYPES.join("|")}> <targetKey>`);
    const reverted = await revertOperatorAction(targetType, targetKey);
    console.log(
      reverted
        ? `[INFO][moderation] reverted ${targetType} ${targetKey}`
        : `[INFO][moderation] no action for ${targetType} ${targetKey}`,
    );
  } else {
    const rows = await listOperatorActions();
    if (!rows.length) console.log("[INFO][moderation] no operator actions");
    for (const row of rows)
      console.log(
        `${row.createdAt.toISOString()}\t${row.targetType}\t${row.action}\t${row.targetKey}\t${row.actor}`,
      );
  }
} finally {
  await client.end();
}
