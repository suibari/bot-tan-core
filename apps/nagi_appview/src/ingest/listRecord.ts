import { db, nagiPrivateListMembers } from "@bsky-affirmative-bot/database";
import { NAGI, parseNagiListRecordUri } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq } from "drizzle-orm";
import { config } from "../config.js";

const listOwner = (uri: unknown) =>
  typeof uri === "string" ? parseNagiListRecordUri(uri)?.ownerDid : undefined;

/**
 * レコードが指す先が、リスト space の内外をまたがないか（FEED-21・POST-15・FEED-22）。
 *
 * - 公開 repo（listOwnerDid なし）の投稿・リアクションは、リスト投稿を返信先・引用・対象にできない。
 * - リスト space の投稿は、ルートなら持ち主だけが書ける。返信はルートも返信先も同じ space の中。
 *   引用は付けられない（リスト限定は引用させない）。
 * - リスト space のリアクションは、同じ space の投稿だけを対象にできる。
 */
export function listRecordRefsAllowed(
  collection: string,
  record: any,
  writerDid: string,
  listOwnerDid: string | undefined,
): boolean {
  if (collection === NAGI.post) {
    const root = listOwner(record?.reply?.root?.uri);
    const parent = listOwner(record?.reply?.parent?.uri);
    const quote =
      record?.embed?.$type === `${NAGI.post}#quote` ? record.embed.record?.uri : undefined;
    if (listOwnerDid === undefined)
      return root === undefined && parent === undefined && listOwner(quote) === undefined;
    if (quote !== undefined) return false;
    if (!record?.reply) return writerDid === listOwnerDid;
    return root === listOwnerDid && parent === listOwnerDid;
  }
  if (collection === NAGI.reaction) {
    const subject = listOwner(record?.subject?.uri);
    return listOwnerDid === undefined ? subject === undefined : subject === listOwnerDid;
  }
  return listOwnerDid === undefined;
}

/**
 * リスト限定のスレッドの通知を、今読める人にだけ送る（API-28）。持ち主・botたん・ホームリストのメンバー。
 * リスト限定でなければ常に true。
 */
export async function listRecipientAllowed(
  tx: Pick<typeof db, "select">,
  listOwnerDid: string | undefined,
  recipientDid: string,
): Promise<boolean> {
  if (listOwnerDid === undefined) return true;
  if (recipientDid === listOwnerDid || recipientDid === config.botDid) return true;
  const rows = await tx
    .select({ memberDid: nagiPrivateListMembers.memberDid })
    .from(nagiPrivateListMembers)
    .where(
      and(
        eq(nagiPrivateListMembers.ownerDid, listOwnerDid),
        eq(nagiPrivateListMembers.memberDid, recipientDid),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
