import {
  db,
  nagiActors,
  nagiEmojis,
  nagiMutes,
  nagiPosts,
  nagiProfiles,
} from "@bsky-affirmative-bot/database";
import type { MutedContentView } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { viewerIsAdult } from "../services/ageAssurance.js";
import { emojiColumns, emojiView, type EmojiRow } from "../services/emoji.js";
import { adultContentVisibility, operatorVisibility, searchPostVisibility } from "./postVisibility.js";

const actorViewOf = (
  did: string,
  row?: { handle: string | null; displayName: string | null; avatarCid: string | null },
) => ({
  did,
  handle: row?.handle ?? did,
  ...(row?.displayName ? { displayName: row.displayName } : {}),
  ...(row?.avatarCid
    ? { avatar: `/api/blob/${encodeURIComponent(did)}/${row.avatarCid}` }
    : {}),
});

/**
 * ミュートした投稿・リアクション・絵文字の一覧（設定画面、MOD-06）。認証した本人の分しか
 * 組み立てないこと。投稿は本文の冒頭、リアクションは送り手と投稿、絵文字は絵文字を添える。
 */
export async function getMutedContentViews(ownerDid: string): Promise<MutedContentView[]> {
  const rows = (
    await db
      .select({
        subjectType: nagiMutes.subjectType,
        subject: nagiMutes.subject,
        createdAt: nagiMutes.createdAt,
      })
      .from(nagiMutes)
      .where(
        and(
          eq(nagiMutes.muterDid, ownerDid),
          inArray(nagiMutes.subjectType, ["post", "reaction", "emoji"]),
        ),
      )
      .orderBy(desc(nagiMutes.createdAt))
  ).map((row) => {
    // reaction の subject は "<送り手DID> <投稿URI>"。
    const [reactorDid, postUri] = row.subjectType === "reaction" ? row.subject.split(" ") : ["", ""];
    return {
      subjectType: row.subjectType as MutedContentView["subjectType"],
      subject: row.subject,
      reactorDid,
      postUri: row.subjectType === "reaction" ? postUri : row.subject,
      createdAt: row.createdAt,
    };
  });
  const postUris = [...new Set(rows.flatMap((r) => (r.subjectType === "emoji" ? [] : [r.postUri])))];
  const emojiUris = rows.flatMap((r) => (r.subjectType === "emoji" ? [r.subject] : []));
  const isAdult = postUris.length ? await viewerIsAdult(ownerDid) : false;
  const [posts, emojis] = await Promise.all([
    postUris.length
      ? db
          .select({ uri: nagiPosts.uri, did: nagiPosts.did, text: nagiPosts.text })
          .from(nagiPosts)
          .where(and(
            inArray(nagiPosts.uri, postUris),
            isNull(nagiPosts.deletedAt),
            searchPostVisibility(ownerDid),
            operatorVisibility(ownerDid),
            ...adultContentVisibility(isAdult),
          ))
      : Promise.resolve([] as { uri: string; did: string; text: string }[]),
    emojiUris.length
      ? db.select(emojiColumns).from(nagiEmojis).where(inArray(nagiEmojis.uri, emojiUris))
      : Promise.resolve([] as EmojiRow[]),
  ]);
  const actorDids = [
    ...new Set([
      ...posts.map((p) => p.did),
      ...rows.flatMap((r) => (r.subjectType === "reaction" ? [r.reactorDid] : [])),
    ]),
  ];
  const actorRows = actorDids.length
    ? await db
        .select({
          did: nagiActors.did,
          handle: nagiActors.handle,
          displayName: nagiProfiles.displayName,
          avatarCid: nagiProfiles.avatarCid,
        })
        .from(nagiActors)
        .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
        .where(inArray(nagiActors.did, actorDids))
    : [];
  const actorByDid = new Map(actorRows.map((r) => [r.did, r]));
  const postByUri = new Map(posts.map((p) => [p.uri, p]));
  const emojiByUri = new Map(emojis.map((e) => [e.uri, e]));
  return rows.map((row): MutedContentView => {
    const post = postByUri.get(row.postUri);
    const emoji = emojiByUri.get(row.subject);
    const emojiViewValue = emoji ? emojiView(emoji) : null;
    return {
      subjectType: row.subjectType,
      subject: row.subject,
      ...(row.subjectType === "reaction"
        ? { reactor: actorViewOf(row.reactorDid, actorByDid.get(row.reactorDid)) }
        : {}),
      ...(post && (row.subjectType === "post" || post.did === ownerDid)
        ? {
            post: {
              author: actorViewOf(post.did, actorByDid.get(post.did)),
              text: [...post.text].slice(0, 80).join(""),
            },
          }
        : {}),
      ...(row.subjectType === "emoji"
        ? emojiViewValue
          ? { emoji: emojiViewValue }
          : emoji
            ? { emojiName: emoji.name }
            : {}
        : {}),
      createdAt: row.createdAt.toISOString(),
    };
  });
}
