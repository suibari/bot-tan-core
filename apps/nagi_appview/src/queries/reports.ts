import {
  db,
  nagiActors,
  nagiEmojis,
  nagiPosts,
  nagiProfiles,
  nagiReactions,
} from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM, NAGI, type ReactionSenderView } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { emojiColumns, emojiView, resolveEmoji, type EmojiRow } from "../services/emoji.js";
import { listReportHides, saveReportHide, type ReportHideInput } from "./reportActions.js";
import {
  REPORT_REASONS,
  sendReport,
  type ReportNotice,
  type ReportReason,
} from "../services/reports/notify.js";

/** 1人あたり1時間に送れる件数。誤操作の連打と、運営チャンネルを埋める嫌がらせの両方を止める。 */
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60 * 60_000;
const COMMENT_MAX = 1000;

export type PostReportInput = {
  uri: string;
  /** 付いていればリアクションの通報（この投稿にこの人が付けたリアクション）。 */
  reactorDid?: string;
  reason: ReportReason;
  comment: string;
  /** 通報が届いたら、通報者には対象を表示しない（MOD-06）。 */
  hideForMe?: boolean;
};

/** カスタム絵文字そのものの通報（MOD-08）。 */
export type EmojiReportInput = {
  emoji: string;
  reason: ReportReason;
  comment: string;
  hideForMe?: boolean;
};

/** Nagi Space の Space（member があればその参加者）の通報。存在は確かめられないので受け取ったまま運ぶ。 */
export type SpaceReportInput = {
  space: { id: string; title: string; url: string; hostDid: string; member?: string };
  reason: ReportReason;
  comment: string;
};

export type ReportInput = PostReportInput | EmojiReportInput | SpaceReportInput;

const DID_PATTERN = /^did:[a-z]+:\S+$/;
const SPACE_TITLE_MAX = 100;

function parseReasonAndComment(value: { reason?: unknown; comment?: unknown }) {
  if (!REPORT_REASONS.includes(value.reason as ReportReason))
    throw new ApiError(400, "invalid_request", "reason is invalid");
  const comment = value.comment === undefined ? "" : value.comment;
  if (typeof comment !== "string")
    throw new ApiError(400, "invalid_request", "comment must be a string");
  if ([...comment].length > COMMENT_MAX)
    throw new ApiError(400, "invalid_request", `comment must be ${COMMENT_MAX} characters or fewer`);
  return { reason: value.reason as ReportReason, comment: comment.trim() };
}

function parseHideForMe(value: unknown) {
  if (value === undefined) return {};
  if (typeof value !== "boolean")
    throw new ApiError(400, "invalid_request", "hideForMe must be a boolean");
  return value ? { hideForMe: true } : {};
}

function parseSpaceSubject(space: unknown): SpaceReportInput["space"] {
  const value = (space ?? {}) as Record<string, unknown>;
  const { id, title, url, hostDid, member } = value;
  if (typeof id !== "string" || !id || id.length > 64)
    throw new ApiError(400, "invalid_request", "subject.space.id is invalid");
  if (typeof title !== "string" || [...title].length > SPACE_TITLE_MAX)
    throw new ApiError(400, "invalid_request", "subject.space.title is invalid");
  if (typeof url !== "string" || !/^https?:\/\//.test(url) || url.length > 2048)
    throw new ApiError(400, "invalid_request", "subject.space.url is invalid");
  if (typeof hostDid !== "string" || !DID_PATTERN.test(hostDid))
    throw new ApiError(400, "invalid_request", "subject.space.hostDid must be a DID");
  if (member !== undefined && (typeof member !== "string" || !DID_PATTERN.test(member)))
    throw new ApiError(400, "invalid_request", "subject.space.member must be a DID");
  return { id, title, url, hostDid, ...(member ? { member: member as string } : {}) };
}

/** 入力の検証。対象は Nagi の投稿、投稿に付いたリアクション、Nagi Space の Space とその参加者。 */
export function parseReportInput(body: unknown): ReportInput {
  const value = (body ?? {}) as {
    subject?: { uri?: unknown; reactor?: unknown; space?: unknown; emoji?: unknown };
    reason?: unknown;
    comment?: unknown;
    hideForMe?: unknown;
  };
  const kinds = ["uri", "space", "emoji"].filter(
    (key) => (value.subject as Record<string, unknown> | undefined)?.[key] !== undefined,
  );
  if (kinds.length > 1)
    throw new ApiError(400, "invalid_request", "subject must be one of uri, emoji or space");
  if (value.subject?.space !== undefined) {
    return { space: parseSpaceSubject(value.subject.space), ...parseReasonAndComment(value) };
  }
  if (value.subject?.emoji !== undefined) {
    const emoji = value.subject.emoji;
    const match =
      typeof emoji === "string" ? /^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/.exec(emoji) : null;
    if (match?.[2] !== BLUEMOJI_ITEM)
      throw new ApiError(400, "invalid_request", "subject.emoji must be a Bluemoji URI");
    return {
      emoji: emoji as string,
      ...parseReasonAndComment(value),
      ...parseHideForMe(value.hideForMe),
    };
  }
  const uri = value.subject?.uri;
  if (typeof uri !== "string")
    throw new ApiError(400, "invalid_request", "subject.uri is required");
  const match = /^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
  if (match?.[2] !== NAGI.post)
    throw new ApiError(400, "invalid_request", "subject must be a Nagi post");
  const reactor = value.subject?.reactor;
  if (reactor !== undefined && (typeof reactor !== "string" || !DID_PATTERN.test(reactor)))
    throw new ApiError(400, "invalid_request", "subject.reactor must be a DID");
  return {
    uri,
    ...(reactor ? { reactorDid: reactor as string } : {}),
    ...parseReasonAndComment(value),
    ...parseHideForMe(value.hideForMe),
  };
}

const recent = new Map<string, number[]>();

/** 送信枠を1つ使う。枠が無ければ false。 */
export function takeReportSlot(did: string, now = Date.now()): boolean {
  const sent = (recent.get(did) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (sent.length >= RATE_LIMIT) {
    recent.set(did, sent);
    return false;
  }
  sent.push(now);
  recent.set(did, sent);
  return true;
}

/** テスト用。 */
export function resetReportRateLimit() {
  recent.clear();
}

/**
 * 通報者から見える投稿だけを返す。こっそりスレッドは作者本人と botたんのものなので、
 * それ以外からの通報は存在ごと伏せる（thread.ts と同じ fail closed）。
 */
async function visiblePost(uri: string, viewerDid: string) {
  const [post] = await db
    .select({
      uri: nagiPosts.uri,
      did: nagiPosts.did,
      text: nagiPosts.text,
      replyRootUri: nagiPosts.replyRootUri,
      kossori: nagiPosts.kossori,
    })
    .from(nagiPosts)
    .where(eq(nagiPosts.uri, uri))
    .limit(1);
  if (!post) return undefined;
  const rootUri = post.replyRootUri ?? post.uri;
  const root =
    rootUri === post.uri
      ? post
      : (
          await db
            .select({ did: nagiPosts.did, kossori: nagiPosts.kossori })
            .from(nagiPosts)
            .where(eq(nagiPosts.uri, rootUri))
            .limit(1)
        )[0];
  if (!root) return undefined;
  if (root.kossori && root.did !== viewerDid) return undefined;
  return post;
}

export async function createReport(
  viewerDid: string,
  body: unknown,
): Promise<Record<string, never>> {
  const input = parseReportInput(body);
  if ("space" in input) {
    const { space } = input;
    return deliver(viewerDid, {
      reporterDid: viewerDid,
      reason: input.reason,
      comment: input.comment,
      subjectType: space.member ? "spaceMember" : "space",
      subjectUri: space.url,
      authorDid: space.member ?? space.hostDid,
      authorIsBot: (space.member ?? space.hostDid) === config.botDid,
      content: space.title,
      ...(space.member ? { contextText: `Space ${space.id}（ホスト ${space.hostDid}）` } : {}),
    });
  }
  if ("emoji" in input) {
    const emoji = await resolveEmoji(input.emoji);
    if (!emoji) throw new ApiError(404, "not_found", "Emoji not found");
    return deliver(
      viewerDid,
      {
        reporterDid: viewerDid,
        reason: input.reason,
        comment: input.comment,
        subjectType: "emoji",
        subjectUri: emoji.uri,
        authorDid: emoji.did,
        authorIsBot: emoji.did === config.botDid,
        content: emoji.name,
        emojiAuthorDids: [emoji.did],
        action: { t: "emoji", u: emoji.uri, a: [emoji.did] },
      },
      input.hideForMe ? { subjectType: "emoji", subject: emoji.uri } : undefined,
    );
  }
  const post = await visiblePost(input.uri, viewerDid);
  if (!post) throw new ApiError(404, "not_found", "Post not found");
  let notice: ReportNotice;
  let hide: ReportHideInput | undefined;
  if (!input.reactorDid) {
    notice = {
      reporterDid: viewerDid,
      reason: input.reason,
      comment: input.comment,
      subjectType: "post",
      subjectUri: post.uri,
      authorDid: post.did,
      authorIsBot: post.did === config.botDid,
      content: post.text,
      action: { t: "post", u: post.uri },
    };
    if (input.hideForMe) hide = { subjectType: "post", subject: post.uri };
  } else {
    // 送り手の存在も、投稿の所有者にだけ明かす。照合や送信の前に拒否する。
    if (post.did !== viewerDid)
      throw new ApiError(404, "not_found", "Reaction not found");
    const reactions = await db
      .select({
        uri: nagiReactions.uri,
        emoji: nagiReactions.emoji,
        emojiUri: nagiReactions.emojiUri,
      })
      .from(nagiReactions)
      .where(
        and(eq(nagiReactions.subjectUri, post.uri), eq(nagiReactions.did, input.reactorDid)),
      );
    if (!reactions.length) throw new ApiError(404, "not_found", "Reaction not found");
    // Bluemoji の作者はリアクションした人と別のことがある。候補から外す対象は作者のほう。
    const emojiAuthorDids = [
      ...new Set(reactions.flatMap((reaction) => (reaction.emojiUri ? [reaction.emojiUri.split("/")[2]] : []))),
    ];
    notice = {
      reporterDid: viewerDid,
      reason: input.reason,
      comment: input.comment,
      subjectType: "reaction",
      subjectUri: reactions.map((reaction) => reaction.uri).join("\n"),
      authorDid: input.reactorDid,
      authorIsBot: input.reactorDid === config.botDid,
      content: reactions.map((reaction) => reaction.emoji).join(" "),
      contextText: post.text,
      ...(emojiAuthorDids.length ? { emojiAuthorDids } : {}),
      action: {
        t: "reaction",
        u: post.uri,
        r: input.reactorDid,
        ...(emojiAuthorDids.length ? { a: emojiAuthorDids.slice(0, 3) } : {}),
      },
    };
    if (input.hideForMe)
      hide = { subjectType: "reaction", subject: post.uri, reactorDid: input.reactorDid };
  }
  return deliver(viewerDid, notice, hide);
}

async function deliver(
  viewerDid: string,
  notice: ReportNotice,
  hide?: ReportHideInput,
): Promise<Record<string, never>> {
  if (!takeReportSlot(viewerDid))
    throw new ApiError(429, "rate_limited", "Too many reports. Please try again later.");
  try {
    await sendReport(notice);
  } catch (error) {
    console.error("[ERROR][report] failed to deliver report:", error);
    throw new ApiError(502, "upstream_unavailable", "Could not deliver the report");
  }
  // MOD-06: 通報が運営に届いたときだけ、通報者に対象を見えなくする。
  if (hide) await saveReportHide(viewerDid, hide);
  return {};
}

/** 通報で選べる送り手の上限。運用上の安全のため。超えた分は新しい順で切る。 */
const REACTION_SENDERS_MAX = 100;

/**
 * リアクションの通報で選ぶ送り手の全件（API-16）。表示用の5人の上限とミュートの除外は
 * 効かせない。送り手の存在は投稿の所有者にだけ明かす（createReport と同じ扱い）。
 */
export async function getReactionSenders(
  viewerDid: string,
  uri: string,
): Promise<{ senders: ReactionSenderView[] }> {
  const post = await visiblePost(uri, viewerDid);
  if (!post || post.did !== viewerDid)
    throw new ApiError(404, "not_found", "Post not found");
  const rows = await db
    .select({
      did: nagiReactions.did,
      emoji: nagiReactions.emoji,
      emojiUri: nagiReactions.emojiUri,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
      emojiItem: nagiEmojis,
    })
    .from(nagiReactions)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiReactions.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiReactions.did))
    .leftJoin(nagiEmojis, eq(nagiEmojis.uri, nagiReactions.emojiUri))
    .where(and(eq(nagiReactions.subjectUri, post.uri), ne(nagiReactions.did, viewerDid)))
    .orderBy(desc(nagiReactions.indexedAt), desc(nagiReactions.uri));
  const byDid = new Map<string, ReactionSenderView>();
  for (const row of rows) {
    let sender = byDid.get(row.did);
    if (!sender) {
      if (byDid.size >= REACTION_SENDERS_MAX) continue;
      sender = {
        actor: {
          did: row.did,
          handle: row.handle ?? row.did,
          displayName: row.displayName ?? undefined,
          avatar: row.avatarCid
            ? `/api/blob/${encodeURIComponent(row.did)}/${row.avatarCid}`
            : undefined,
        },
        reactions: [],
      };
      byDid.set(row.did, sender);
    }
    // 表示できない Bluemoji も、通報では名前の文字で選べるように残す。
    const bluemoji = row.emojiItem ? emojiView(row.emojiItem) : null;
    sender.reactions.push({ emoji: row.emoji, ...(bluemoji ? { bluemoji } : {}) });
  }
  return { senders: [...byDid.values()] };
}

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
 * 通報して自分にだけ見えなくしたものの一覧（設定画面、MOD-06）。認証した本人の分しか
 * 組み立てないこと。投稿は本文の冒頭、リアクションは送り手と投稿、絵文字は絵文字を添える。
 */
export async function getReportHides(ownerDid: string) {
  const rows = await listReportHides(ownerDid);
  const postUris = [...new Set(rows.flatMap((r) => (r.subjectType === "emoji" ? [] : [r.subject])))];
  const emojiUris = rows.flatMap((r) => (r.subjectType === "emoji" ? [r.subject] : []));
  const [posts, emojis] = await Promise.all([
    postUris.length
      ? db
          .select({ uri: nagiPosts.uri, did: nagiPosts.did, text: nagiPosts.text })
          .from(nagiPosts)
          .where(inArray(nagiPosts.uri, postUris))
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
  return {
    items: rows.map((row) => {
      const post = postByUri.get(row.subject);
      const emoji = emojiByUri.get(row.subject);
      const emojiViewValue = emoji ? emojiView(emoji) : null;
      return {
        subjectType: row.subjectType,
        subject: row.subject,
        ...(row.subjectType === "reaction"
          ? { reactor: actorViewOf(row.reactorDid, actorByDid.get(row.reactorDid)) }
          : {}),
        ...(post && row.subjectType !== "emoji"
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
    }),
  };
}
