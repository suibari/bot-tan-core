import {
  db,
  embeddingProfile,
  nagiActors,
  nagiEmojis,
  nagiProfiles,
} from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_ITEM,
  type EmojiAuthorView,
  type EmojiCardView,
  type EmojiGuideItem,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, asc, eq, isNotNull, ne, not, sql } from "drizzle-orm";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { inactiveAccountStatus } from "../queries/postVisibility.js";
import { listedEmoji, suggestableEmoji, vectorParam } from "./emoji.js";
import { guideColumns, guideItem, type GuideRow } from "./emojiExplanations.js";

/** 似た絵文字の数の上限（2026-12-22 オーナー決定）。lexicon の maxLength と同じ。 */
export const EMOJI_CARD_SIMILAR_LIMIT = 5;
/**
 * 似た絵文字を何件まで引いてから絞るか。同じ人が同じ名前で登録し直した絵文字（:nope_2: が2つ、など）は
 * 埋め込みがほぼ同じで上位を占めるので、1つにまとめた後でも5個残るよう多めに引く。
 */
const SIMILAR_CANDIDATES = 20;

function parseUri(raw: unknown): string {
  const uri = typeof raw === "string" ? raw : "";
  if (!uri.startsWith("at://") || uri.split("/")[3] !== BLUEMOJI_ITEM)
    throw new ApiError(400, "invalid_request", "Invalid Bluemoji URI");
  return uri;
}

/**
 * 作者のクレジット（2026-12-22 オーナー決定、nagi_client API-37）。返すのは did・handle・表示名・アバター・
 * 状態だけで、自己紹介・称号・レベルなどは返さない。
 * - 停止・凍結中（#330）：did と accountStatus だけ。停止中の人の名前や顔を新たに出さない。
 * - actors の行が無い・handle 未解決（解決ワーカーは handle に did を入れて待つ）：did だけ。
 *   削除済みのアカウントはデータごと消えるので（deleteAccountData）、絵文字ごと見つからなくなる。
 */
export async function loadEmojiAuthor(did: string): Promise<EmojiAuthorView> {
  const [row] = await db
    .select({
      handle: nagiActors.handle,
      status: nagiActors.status,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
    })
    .from(nagiActors)
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
    .where(eq(nagiActors.did, did))
    .limit(1);
  if (!row) return { did };
  // botたんは status を変えない（accountStatus.ts）が、他の経路にそろえて判定から外す。
  const accountStatus = did === config.botDid ? undefined : inactiveAccountStatus(row);
  if (accountStatus) return { did, accountStatus };
  if (row.status !== "active" || !row.handle || row.handle === did) return { did };
  return {
    did,
    handle: row.handle,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(row.avatarCid
      ? { avatar: `/api/blob/${encodeURIComponent(did)}/${row.avatarCid}` }
      : {}),
  };
}

/**
 * 意味の近い絵文字（#381）。絵文字の埋め込みどうしの距離が emojiSimilarDistMax 未満のものを、近い順に
 * 5個まで返す。自分自身と、同じ人が同じ名前で登録した別の絵文字（作り直し）は除き、同じ人の同じ名前は
 * 1つにまとめる。判定が allow で全体非表示でないもの（suggestableEmoji、API-17・API-19・API-20）のうち、
 * 作者が直近に活動しているもの（listedEmoji、#426）だけ。
 * 距離は返さない。近いものが無ければ空。
 */
export async function findSimilarEmojis(target: {
  uri: string;
  did: string;
  name: string;
  embedding: number[] | null;
}): Promise<EmojiGuideItem[]> {
  const distMax = embeddingProfile().emojiSimilarDistMax;
  if (!target.embedding || distMax < 0) return [];
  const distance = sql<number>`(${nagiEmojis.embedding} <=> ${vectorParam(target.embedding)})`;
  const rows: GuideRow[] = await db
    .select(guideColumns)
    .from(nagiEmojis)
    .where(
      and(
        listedEmoji,
        isNotNull(nagiEmojis.embedding),
        ne(nagiEmojis.uri, target.uri),
        not(and(eq(nagiEmojis.did, target.did), eq(nagiEmojis.name, target.name))!),
        sql`${distance} < ${distMax}`,
      ),
    )
    .orderBy(distance, asc(nagiEmojis.uri))
    .limit(SIMILAR_CANDIDATES);
  const seen = new Set<string>();
  const items: EmojiGuideItem[] = [];
  for (const row of rows) {
    const key = `${row.did}\n${row.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(...guideItem(row));
    if (items.length >= EMOJI_CARD_SIMILAR_LIMIT) break;
  }
  return items;
}

/**
 * えもじずかんの「くわしく」1枚分（getEmojiCard、#381、nagi_client API-37）。絵文字・作者・解説・似た絵文字を
 * 1回で返す。指定した絵文字が無い・判定が allow でない・全体非表示なら 404。解説の条件は getEmojiExplanations と
 * 同じ（作者が停止・凍結中なら解説は返さない）。回数・順位・距離は返さない。
 * ミュートは本人の設定なので、認証なしで呼ぶこの API では除かず、クライアントが除く（PROFILE-05）。
 */
export async function getEmojiCard(raw: unknown): Promise<EmojiCardView> {
  const uri = parseUri(raw);
  const [target] = await db
    .select({ ...guideColumns, embedding: nagiEmojis.embedding })
    .from(nagiEmojis)
    .where(and(eq(nagiEmojis.uri, uri), suggestableEmoji))
    .limit(1);
  const { embedding, ...row } = target ?? {};
  const [item] = target ? guideItem(row as GuideRow) : [];
  if (!target || !item) throw new ApiError(404, "not_found", "Emoji not found");
  const [author, similar] = await Promise.all([
    loadEmojiAuthor(target.did),
    findSimilarEmojis({ uri, did: target.did, name: target.name, embedding: embedding ?? null }),
  ]);
  return {
    emoji: item.emoji,
    author,
    ...(item.explanation ? { explanation: item.explanation } : {}),
    similar,
  };
}
