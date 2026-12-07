import {
  db,
  nagiActors,
  nagiEmojis,
  nagiPosts,
  nagiProfiles,
  nagiReactions,
} from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM, NAGI, type ReactionSenderView } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { config, perApiInstance } from "../config.js";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import { operatorVisibility } from "./mutes.js";
import { searchPostVisibility } from "./timeline.js";
import { reportableReaction } from "./reportActions.js";
import { emojiView, resolveEmoji } from "../services/emoji.js";
import {
  REPORT_REASONS,
  sendReport,
  type ReportNotice,
  type ReportReason,
} from "../services/reports/notify.js";

/**
 * 1人あたり1時間に送れる件数。誤操作の連打と、運営チャンネルを埋める嫌がらせの両方を止める。
 * プロセスごとのメモリで数えるので、並べた API の本数で割る（#274）。
 */
const RATE_LIMIT = perApiInstance(10);
const RATE_WINDOW_MS = 60 * 60_000;
const COMMENT_MAX = 1000;

export type PostReportInput = {
  uri: string;
  /** 付いていればリアクションの通報（この投稿にこの人が付けたリアクション）。 */
  reactorDid?: string;
  reason: ReportReason;
  comment: string;
};

/** カスタム絵文字そのものの通報（MOD-08）。 */
export type EmojiReportInput = {
  emoji: string;
  reason: ReportReason;
  comment: string;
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

/** 送信枠が1つ空くまでの残りミリ秒。いちばん古い送信が窓から外れる時刻まで。 */
export function reportRetryAfterMs(did: string, now = Date.now()): number {
  const sent = (recent.get(did) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (sent.length < RATE_LIMIT) return 0;
  return Math.max(0, Math.min(...sent) + RATE_WINDOW_MS - now);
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
    .select({ uri: nagiPosts.uri, did: nagiPosts.did, text: nagiPosts.text })
    .from(nagiPosts)
    .where(and(
      eq(nagiPosts.uri, uri),
      isNull(nagiPosts.deletedAt),
      searchPostVisibility(viewerDid),
      operatorVisibility(viewerDid),
    ))
    .limit(1);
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
    );
  }
  const post = await visiblePost(input.uri, viewerDid);
  if (!post) throw new ApiError(404, "not_found", "Post not found");
  let notice: ReportNotice;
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
        and(
          eq(nagiReactions.subjectUri, post.uri),
          eq(nagiReactions.did, input.reactorDid),
          reportableReaction,
        ),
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
  }
  return deliver(viewerDid, notice);
}

async function deliver(
  viewerDid: string,
  notice: ReportNotice,
): Promise<Record<string, never>> {
  if (!takeReportSlot(viewerDid))
    throw rateLimitedError(
      "rate_limited",
      "Too many reports. Please try again later.",
      reportRetryAfterMs(viewerDid),
    );
  try {
    await sendReport(notice);
  } catch (error) {
    console.error("[ERROR][report] failed to deliver report:", error);
    throw new ApiError(502, "upstream_unavailable", "Could not deliver the report");
  }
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
    .where(and(
      eq(nagiReactions.subjectUri, post.uri),
      ne(nagiReactions.did, viewerDid),
      reportableReaction,
    ))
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
