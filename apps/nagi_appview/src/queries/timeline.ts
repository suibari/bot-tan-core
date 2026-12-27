import { orderThreadReplies } from "./threadOrder.js";
import {
  db,
  nagiActors,
  nagiBotReplyJobs,
  nagiModerationDecisions,
  nagiPostScores,
  nagiPosts,
  nagiProfiles,
  outsideActivityAnalysisPauses,
} from "@bsky-affirmative-bot/database";
import {
  NAGI,
  type ConversationView,
  type FeedItem,
  type PostView,
  replyGateAllows,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  mapColumnsInSQLToAlias,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { config } from "../config.js";
import { postVideoView } from "./postVideo.js";
import { getCurrentTitles, getSuperPositiveLevels } from "./badges.js";
import { getZenkatsuChiefDids } from "./zenkatsu.js";
import {
  EMPTY_MUTES,
  loadMutes,
  muteVisibility,
  sibNotMuted,
  type MuteSet,
} from "./mutes.js";
import { getNewsQuoteViews } from "./positiveNews.js";
import { getReactionViews } from "./reactions.js";
import { OPERATOR_BLUR_LABEL, operatorActionsFor } from "./reportActions.js";
import { parseContentWarning } from "../util/contentWarning.js";
import { ADULT_LABELS } from "../services/moderation/index.js";
import { viewerIsAdult } from "../services/ageAssurance.js";
import { loadPrivateListMemberDids } from "./privateList.js";
import { postHasAnyTag } from "./tags.js";
import { crosspostView } from "./crosspost.js";
import { isQuotablePostUri, trilinesView } from "./trilines.js";
import { getTrilinesLikedMap } from "../services/trilinesLikes.js";
import { getRadioQuoteViews } from "./radioShares.js";
import {
  ADULT_LABELS_ARRAY,
  activeAuthorVisibility,
  adultContentVisibility,
  inactiveAccountStatus,
  operatorVisibility,
  searchPostVisibility,
} from "./postVisibility.js";
export { ADULT_LABELS_ARRAY, adultContentVisibility, searchPostVisibility } from "./postVisibility.js";
export const encodeCursor = (date: Date, uri: string) =>
  Buffer.from(JSON.stringify([date.toISOString(), uri])).toString("base64url");
export const decodeCursor = (cursor?: string): [Date, string] | undefined => {
  try {
    const [d, u] = JSON.parse(Buffer.from(cursor!, "base64url").toString());
    return [new Date(d), u];
  } catch {
    return undefined;
  }
};
export const postSelection = {
  post: nagiPosts,
  actor: nagiActors,
  profile: nagiProfiles,
  score: nagiPostScores.score,
  botReplyUri: nagiPostScores.botReplyUri,
};
/**
 * ホームのルート著者の DID 集合を text[] として1回だけ束縛する。
 * 素の配列を埋めるとレコード構成子に展開されて壊れる（mutedActorsParam と同じ理由）。
 */
const homeActorsParam = (actorDids: string[]) =>
  sql`${sql.param(actorDids)}::text[]`;

/**
 * ホームに載せる会話は、本人・botたん・非公開リストのメンバーが立てたスレッド。
 * 最新活動順には返信者を問わず候補に含める。ルートの著者・削除・こっそりを
 * スレッドルート行で判定する（ルート投稿の coalesce は自分自身を指す）。
 * こっそりは本人の投稿も含め、プロフィール以外には出さない。
 */
export function homeTimelineVisibility(
  actorDids: string[],
  rootFilters: SQL[] = [],
): SQL {
  const visibility = rootFilters.map(
    (filter) => sql`and ${mapColumnsInSQLToAlias(filter, "thread_root")}`,
  );
  return sql`exists (
    select 1 from nagi.posts as thread_root
    where thread_root.uri = coalesce(${nagiPosts.replyRootUri}, ${nagiPosts.uri})
      and thread_root.deleted_at is null
      and thread_root.did = any(${homeActorsParam(actorDids)})
      and not thread_root.kossori
      ${sql.join(visibility, sql` `)}
  )`;
}

/**
 * プロフィール用のこっそり可視性。本人のプロフィールでのみ viewerDid を渡す。
 * ルート未取り込みの返信は残すが、削除済みルートのこっそり値も参照して秘匿する。
 */
export function kossoriVisibility(viewerDid?: string): SQL {
	const viewerMatch = viewerDid
		? sql`${nagiPosts.did} = ${viewerDid}`
		: sql`false`;
	const threadRootViewerMatch = viewerDid
		? sql`thread_root.did = ${viewerDid}`
		: sql`false`;
	return sql`
    case
      when ${nagiPosts.replyRootUri} is null
        then not ${nagiPosts.kossori} or ${viewerMatch}
      else not exists (
        select 1
        from nagi.posts as thread_root
        where thread_root.uri = ${nagiPosts.replyRootUri}
          and thread_root.kossori
          and not (${threadRootViewerMatch})
      )
    end
  `;
}

/** 共有フィードは本人分も除外する。検索では本人分を許可する。 */
export function sharedFeedVisibility(): SQL {
  return searchPostVisibility();
}

/** 未成年ビューアが見てはいけない行か。SQL を通らない経路の最後の砦。 */
export function isAdultOnlyRow(post: typeof nagiPosts.$inferSelect): boolean {
  if (post.moderationVersion === null) return true;
  return [...post.moderationLabels, ...post.selfLabels].some((label) =>
    (ADULT_LABELS as readonly string[]).includes(label),
  );
}

/**
 * my Nagi の「リストの動き」用。1人1件の最新ルート投稿を選ぶ経路なので、返信は候補に
 * 入れない（スレッド単位の最新活動順で見せるホームTLとは意味が違う）。
 */
export function homeRootVisibility(
  _homeDid: string,
  actorDids: string[],
): SQL[] {
  return [
    isNull(nagiPosts.replyParentUri),
    inArray(nagiPosts.did, actorDids),
    eq(nagiPosts.kossori, false),
  ];
}
export type PostRow = {
  post: typeof nagiPosts.$inferSelect;
  actor: typeof nagiActors.$inferSelect | null;
  profile: typeof nagiProfiles.$inferSelect | null;
  score: number | null;
  botReplyUri: string | null;
};
export async function fetchPostRows(uris: string[]): Promise<PostRow[]> {
  if (!uris.length) return [];
  return db
    .select(postSelection)
    .from(nagiPosts)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiPosts.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiPosts.did))
    .leftJoin(nagiPostScores, eq(nagiPostScores.postUri, nagiPosts.uri))
    .where(inArray(nagiPosts.uri, uris));
}
/**
 * ミュート著者の投稿を落とす。mutes は呼び出し側が明示的に渡したときだけ効く（既定は空）＝
 * スレッド詳細・プロフィールはミュート非適用という仕様どおり、渡さなければ素通しになる。
 */
const dropMutedRows = (rows: PostRow[], mutes: MuteSet) =>
  mutes.actors.length
    ? rows.filter((r) => !mutes.actors.includes(r.post.did))
    : rows;
export async function hydratePostViews(
  rows: PostRow[],
  viewerDid?: string,
  quoteDepth = 0,
  mutes: MuteSet = EMPTY_MUTES,
): Promise<PostView[]> {
  // SQL 側でも落としているが、スレッド・ブックマーク・通知など経路が多いので
  // hydrate でも必ず落とす。未成年に成人向けを渡さないことをここ1箇所で担保する。
  if (!(await viewerIsAdult(viewerDid)))
    rows = rows.filter((r) => !isAdultOnlyRow(r.post));
  const uris = rows.map((r) => r.post.uri);
  const [reactions, operatorPosts, trilinesLiked] = await Promise.all([
    getReactionViews(uris, viewerDid),
    operatorActionsFor("post", uris),
    // 3行日記の TriLinesAt の♡有無。Constellation への照会はキャッシュ付きで、失敗しても空で返る。
    getTrilinesLikedMap(
      rows.filter(({ post }) => !post.deletedAt).map(({ post }) => post.uri),
    ).catch(() => new Map<string, boolean>()),
  ]);
  const dids = rows.map((r) => r.post.did);
  const [levels, titles, chiefs] = await Promise.all([
    getSuperPositiveLevels(dids),
    getCurrentTitles(dids),
    getZenkatsuChiefDids(dids),
  ]);
  const deletedUris = rows
    .filter(({ post }) => Boolean(post.deletedAt))
    .map(({ post }) => post.uri);
  const rejectionReasons = new Map<
    string,
    "moderation-policy" | "processing-failed"
  >();
  if (deletedUris.length) {
    const decisions = await db
      .select({
        uri: nagiModerationDecisions.uri,
        decision: nagiModerationDecisions.decision,
      })
      .from(nagiModerationDecisions)
      .where(inArray(nagiModerationDecisions.uri, deletedUris));
    for (const row of decisions) {
      if (row.decision === "reject-policy")
        rejectionReasons.set(row.uri, "moderation-policy");
      else if (row.decision === "reject-invalid")
        rejectionReasons.set(row.uri, "processing-failed");
    }
  }
  const rootUris = [
    ...new Set(
      rows.flatMap(({ post }) =>
        post.replyRootUri ? [post.replyRootUri] : [],
      ),
    ),
  ];
  const threadRoots = rootUris.length
    ? new Map(
        (
          await db
            .select({
              uri: nagiPosts.uri,
              cid: nagiPosts.cid,
              kossori: nagiPosts.kossori,
            })
            .from(nagiPosts)
            .where(
              and(
                inArray(nagiPosts.uri, rootUris),
                isNull(nagiPosts.deletedAt),
              ),
            )
        ).map((root) => [root.uri, root]),
      )
    : new Map<string, { uri: string; cid: string; kossori: boolean }>();
  const views = rows.map(({ post, actor, profile, score }) => {
    // API-19: 運営が全体非表示にした投稿は、作者本人以外には表示対象外の印として返す。
    const operatorAction = operatorPosts.get(post.uri);
    const operatorHidden = operatorAction === "hide";
    // 投稿者のアカウントが停止・凍結中（#330）。本人を含め、誰にも中身を見せない。
    const accountStatus =
      post.did === config.botDid ? undefined : inactiveAccountStatus(actor);
    const hiddenFromViewer =
      (operatorHidden && post.did !== viewerDid) || Boolean(accountStatus);
    const deleted = Boolean(post.deletedAt) || hiddenFromViewer;
    const recordReply = (post.recordJson as any)?.reply;
    const record = post.recordJson as any;
    const contentWarning = !deleted
      ? parseContentWarning(post.text)
      : { status: "none" as const };
    const threadRoot = post.replyRootUri
      ? threadRoots.get(post.replyRootUri)
      : undefined;
    // こっそりは返信レコードの値ではなくルートが所有する。
    // 参照先を解決できない返信は、意図しない共有TL露出を避けるため非共有側に倒す。
    const threadKossori = post.replyRootUri
      ? threadRoot
        ? threadRoot.kossori
        : true
      : post.kossori;
    const images =
      !deleted && Array.isArray(post.embedImages)
        ? post.embedImages.flatMap((item: any) => {
            const cid = item?.image?.ref?.$link;
            if (typeof cid !== "string" || typeof item?.alt !== "string")
              return [];
            return [
              {
                url: `/api/blob/${encodeURIComponent(post.did)}/${encodeURIComponent(cid)}`,
                alt: item.alt,
                ...(item.contentWarning === true
                  ? { contentWarning: true }
                  : {}),
                ...(item.aspectRatio ? { aspectRatio: item.aspectRatio } : {}),
              },
            ];
          })
        : undefined;
    const video = !deleted ? postVideoView(post.did, post.embedVideo) : undefined;
    const linkCards =
      !deleted && Array.isArray((post.recordJson as any)?.linkCards)
        ? (post.recordJson as any).linkCards.flatMap((card: any) => {
            if (
              typeof card?.uri !== "string" ||
              typeof card?.title !== "string"
            )
              return [];
            const cid = card.thumb?.ref?.$link;
            return [
              {
                uri: card.uri,
                title: card.title,
                ...(typeof card.description === "string"
                  ? { description: card.description }
                  : {}),
                ...(typeof cid === "string"
                  ? {
                      thumb: `/api/blob/${encodeURIComponent(post.did)}/${encodeURIComponent(cid)}`,
                    }
                  : {}),
              },
            ];
          })
        : undefined;
    return {
      uri: post.uri,
      cid: post.cid,
      author: {
        did: post.did,
        handle: actor?.handle ?? post.did,
        ...(accountStatus
          ? { accountStatus }
          : {
              displayName: profile?.displayName ?? undefined,
              description: profile?.description ?? undefined,
              avatar: profile?.avatarCid
                ? `/api/blob/${encodeURIComponent(post.did)}/${profile.avatarCid}`
                : undefined,
              superPositiveLevel: levels.get(post.did),
              currentTitle: titles.get(post.did),
              ...(chiefs.has(post.did) ? { zenkatsuChief: true } : {}),
            }),
        isBot: post.did === config.botDid,
      },
      text: deleted ? "" : post.text,
      facets: deleted ? undefined : ((post.facets as PostView["facets"]) ?? undefined),
      ...(contentWarning.status === "valid"
        ? { contentWarning: contentWarning.range }
        : {}),
      langs: (post.langs as string[] | null) ?? undefined,
      selfLabels: post.selfLabels.length ? post.selfLabels : undefined,
      ...(() => {
        // 運営の全体ぼかしは、自動判定のラベルと同じ警告の形で出す（MOD-07）。
        const labels =
          operatorAction === "blur"
            ? [...post.moderationLabels, OPERATOR_BLUR_LABEL]
            : post.moderationLabels;
        return labels.length ? { moderationLabels: labels } : {};
      })(),
      ...(operatorHidden && !hiddenFromViewer ? { operatorHidden: true } : {}),
      createdAt: post.recordCreatedAt.toISOString(),
      indexedAt: post.indexedAt.toISOString(),
      edited: post.edited || undefined,
      reply: post.replyParentUri
        ? {
            root: {
              uri: post.replyRootUri ?? post.replyParentUri,
              cid:
                recordReply?.root?.cid ??
                threadRoot?.cid ??
                recordReply?.parent?.cid ??
                "",
            },
            parent: {
              uri: post.replyParentUri,
              cid: recordReply?.parent?.cid ?? "",
            },
          }
        : undefined,
      images: images?.length ? images : undefined,
      video,
      linkCards: linkCards?.length ? linkCards : undefined,
      reactions: hiddenFromViewer ? [] : (reactions.get(post.uri) ?? []),
      isBot: post.did === config.botDid,
      isAffirmation: (score ?? -1) >= config.affirmationThreshold,
      ...(record?.cwRestricted === true ? { cwRestricted: true } : {}),
      ...(record?.article === true ? { article: true } : {}),
      ...(!deleted ? trilinesView(post.uri, record, trilinesLiked.get(post.uri)) : {}),
      ...(!deleted && !post.kossori ? crosspostView(post.did, record, viewerDid) : {}),
      ...(!deleted &&
      !replyGateAllows(record?.replyGate, post.did, viewerDid ?? "", config.botDid)
        ? { replyDisabled: true }
        : {}),
      kossori: post.kossori || undefined,
      threadKossori: threadKossori || undefined,
      deleted: deleted || undefined,
      ...(accountStatus
        ? { unavailableReason: "account-inactive" as const }
        : hiddenFromViewer
        ? { unavailableReason: "operator-hidden" as const }
        : deleted && rejectionReasons.has(post.uri)
          ? { unavailableReason: rejectionReasons.get(post.uri)! }
          : {}),
    };
  });
  if (quoteDepth >= 3) return views;
  const quoteUris = [
    ...new Set(
      rows.flatMap(({ post }) =>
        !post.deletedAt && isQuotablePostUri(post.quoteUri)
          ? [post.quoteUri!]
          : [],
      ),
    ),
  ];
  const newsRefs = rows.flatMap(({ post }) =>
    post.quoteUri?.split("/")[3] === NAGI.news && post.quoteCid
      ? [{ uri: post.quoteUri, cid: post.quoteCid }]
      : [],
  );
  const radioRefs = rows.flatMap(({ post }) =>
    !post.deletedAt && post.quoteUri?.split("/")[3] === NAGI.radio && post.quoteCid
      ? [{ uri: post.quoteUri, cid: post.quoteCid }]
      : [],
  );
  const [newsViews, radioViews] = await Promise.all([
    getNewsQuoteViews(newsRefs, mutes.actors),
    getRadioQuoteViews(radioRefs, mutes.actors),
  ]);
  if (!quoteUris.length && !newsRefs.length && !radioRefs.length) return views;
  // 引用元がミュート著者なら引用カードだけを落とす（引用している投稿自体は残す）。
  const quoteRows = quoteUris.length
    ? dropMutedRows(await fetchPostRows(quoteUris), mutes)
    : [];
  const quoteViews = quoteRows.length
    ? await hydratePostViews(quoteRows, viewerDid, quoteDepth + 1, mutes)
    : [];
  const quoteByUri = new Map(quoteViews.map((view) => [view.uri, view]));
  return views.map((view, index) => {
    const quoteUri = rows[index].post.quoteUri;
    const quote = quoteUri ? quoteByUri.get(quoteUri) : undefined;
    const post = rows[index].post;
    const quotedNews =
      post.quoteUri && post.quoteCid
        ? newsViews.get(`${post.quoteUri}|${post.quoteCid}`)
        : undefined;
    const quotedRadio =
      post.quoteUri && post.quoteCid
        ? radioViews.get(`${post.quoteUri}|${post.quoteCid}`)
        : undefined;
    // 表示対象外（運営の全体非表示を含む）の投稿には引用カードも付けない。
    if (view.deleted) return view;
    return {
      ...view,
      ...(quote ? { quote: { kind: "post" as const, post: quote } } : {}),
      ...(quotedNews
        ? { quote: { kind: "news" as const, news: quotedNews } }
        : {}),
      ...(quotedRadio
        ? { quote: { kind: "radio" as const, radio: quotedRadio } }
        : {}),
    };
  });
}
type BotReplyJob = { state: string; replyUri: string | null };
/** 元投稿 uri → botたん返信ジョブ（state/replyUri）。返信の indexed 済み判定・待機表示に使う。 */
export async function fetchBotReplyJobs(
  sourceUris: string[],
): Promise<Map<string, BotReplyJob>> {
  if (!sourceUris.length) return new Map();
  const jobs = await db
    .select({
      sourceUri: nagiBotReplyJobs.sourceUri,
      state: nagiBotReplyJobs.state,
      replyUri: nagiBotReplyJobs.replyUri,
    })
    .from(nagiBotReplyJobs)
    .where(inArray(nagiBotReplyJobs.sourceUri, sourceUris));
  return new Map(
    jobs.map((j) => [j.sourceUri, { state: j.state, replyUri: j.replyUri }]),
  );
}
export async function buildFeedItems(
  rows: PostRow[],
  viewerDid?: string,
  groupBotReplies = true,
  includeReplyParents = false,
  mutes: MuteSet = EMPTY_MUTES,
): Promise<FeedItem[]> {
  const jobByUri =
    groupBotReplies && rows.length
      ? await fetchBotReplyJobs(rows.map((r) => r.post.uri))
      : new Map<string, BotReplyJob>();
  const replyUris = new Set<string>();
  const parentUris = new Set<string>();
  for (const row of rows) {
    const replyUri = jobByUri.get(row.post.uri)?.replyUri ?? row.botReplyUri;
    if (groupBotReplies && replyUri) replyUris.add(replyUri);
    if (includeReplyParents && row.post.replyParentUri)
      parentUris.add(row.post.replyParentUri);
  }
  // 返信先がミュート著者なら replyParent を付けない（bot返信は bot 宛なので影響しない）。
  const relatedRows = dropMutedRows(
    await fetchPostRows([...new Set([...replyUris, ...parentUris])]),
    mutes,
  );
  const views = await hydratePostViews(
    [...rows, ...relatedRows],
    viewerDid,
    0,
    mutes,
  );
  const viewByUri = new Map(views.map((v) => [v.uri, v]));
  return rows.map((row) => {
    let view = viewByUri.get(row.post.uri)! as FeedItem;
    const replyParent = row.post.replyParentUri
      ? viewByUri.get(row.post.replyParentUri)
      : undefined;
    if (replyParent) view = { ...view, replyParent };
    if (!groupBotReplies) return view;
    const job = jobByUri.get(row.post.uri);
    const replyUri = job?.replyUri ?? row.botReplyUri ?? undefined;
    const reply = replyUri ? viewByUri.get(replyUri) : undefined;
    if (reply && !reply.deleted)
      return { ...view, botReply: reply, botReplyState: "posted" };
    // A freshly posted reply can still be in Jetstream flight, so it remains
    // pending until the reply record is available to hydrate.
    // Absence of a job row never yields "pending" so old posts don't spin forever.
    if (job?.state === "failed") return { ...view, botReplyState: "failed" };
    if (job)
      return {
        ...view,
        botReplyState: job.state === "processing" ? "processing" : "pending",
      };
    return view;
  });
}
/** スレッドキー = coalesce(replyRootUri, uri)。代表述語と揃える。 */
const threadKeyOf = (post: {
  uri: string;
  replyRootUri: string | null;
}): string => post.replyRootUri ?? post.uri;

type TimelineOrderPost = {
  uri: string;
  did: string;
  replyRootUri: string | null;
  replyParentUri: string | null;
  indexedAt: Date;
};

/**
 * DBが返す代表行にも同じ順序規則を適用する安全網。botのトップレベル投稿は活動だが、
 * 自動返信はスレッドを押し上げない。同時刻はURI降順でカーソルと同じ順序へ固定する。
 */
export function orderThreadRepresentatives<
  T extends { post: TimelineOrderPost },
>(rows: T[], botDid = config.botDid): T[] {
  const latest = new Map<string, T>();
  const compare = (a: T, b: T) => {
    const time = a.post.indexedAt.getTime() - b.post.indexedAt.getTime();
    return time !== 0
      ? time
      : a.post.uri === b.post.uri
        ? 0
        : a.post.uri > b.post.uri
          ? 1
          : -1;
  };
  for (const row of rows) {
    if (row.post.did === botDid && row.post.replyParentUri) continue;
    const key = threadKeyOf(row.post);
    const current = latest.get(key);
    if (!current || compare(row, current) > 0) latest.set(key, row);
  }
  return [...latest.values()].sort((a, b) => compare(b, a));
}

/**
 * プロフィールの filter は、group モードでは「表示候補の投稿」ではなく
 * 「どのスレッドをプロフィールに含めるか」を決める。代表はその後の最新活動から選ぶ。
 */
export function profileThreadMatch(
  actorDid: string,
  filter: "posts" | "replies" | "media" | undefined,
): SQL {
  const match =
    filter === "replies"
      ? sql`candidate.reply_parent_uri is not null`
      : filter === "media"
        ? sql`(jsonb_array_length(coalesce(candidate.embed_images, '[]'::jsonb)) > 0 or candidate.embed_video is not null)`
        : sql`candidate.reply_parent_uri is null`;
  return sql`exists (
    select 1 from nagi.posts as candidate
    where coalesce(candidate.reply_root_uri, candidate.uri)
        = coalesce(${nagiPosts.replyRootUri}, ${nagiPosts.uri})
      and candidate.deleted_at is null
      and candidate.did = ${actorDid}
      and ${match}
  )`;
}
/**
 * 指定スレッド(ルートURI)群に属する非削除投稿を全部引く。bot返信も含む（バブルにするため）。
 * ミュート著者の投稿はここで落とすので、バブルからその発言だけが抜け、totalCount/hiddenCount も
 * 自動的に整合する。ルートがミュートならルート行自体が引けず、呼び出し側でスレッドごと落ちる。
 * ホームとおすすめでは、運営非表示・停止中の著者・年齢制限もバブル選出前に判定する。
 * タグミュートの適用は代表選出時のまま。
 */
async function fetchThreadRows(
  threadKeys: string[],
  mutes: MuteSet,
  visibilityFilters: SQL[],
): Promise<PostRow[]> {
  if (!threadKeys.length) return [];
  return db
    .select(postSelection)
    .from(nagiPosts)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiPosts.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiPosts.did))
    .leftJoin(nagiPostScores, eq(nagiPostScores.postUri, nagiPosts.uri))
    .where(
      and(
        isNull(nagiPosts.deletedAt),
        ...(mutes.actors.length
          ? [notInArray(nagiPosts.did, mutes.actors)]
          : []),
        ...visibilityFilters,
        or(
          inArray(nagiPosts.replyRootUri, threadKeys),
          inArray(nagiPosts.uri, threadKeys),
        ),
      ),
    );
}
/**
 * 選ばれたスレッドを、ルートと枝順の末尾3バブル（bot返信を含む）に組み立てる。
 * botたん返信がまだ indexed されていない代表には awaitingBotReply を載せる。
 */
export async function buildConversationItems(
  reps: PostRow[],
  viewerDid?: string,
  mutes: MuteSet = EMPTY_MUTES,
  sharedVisibility?: { isAdult: boolean },
): Promise<FeedItem[]> {
  if (!reps.length) return [];
  const visibilityFilters = sharedVisibility
    ? [operatorVisibility(), activeAuthorVisibility(), ...adultContentVisibility(sharedVisibility.isAdult)]
    : [];
  const threadKeys = [...new Set(reps.map((r) => threadKeyOf(r.post)))];
  const threadRows = await fetchThreadRows(threadKeys, mutes, visibilityFilters);
  // スレッドキーごとに投稿を集める（createdAt昇順・uriタイブレークで安定ソート）。
  const byThread = new Map<string, PostRow[]>();
  for (const row of threadRows) {
    const key = threadKeyOf(row.post);
    const list = byThread.get(key) ?? [];
    if (!byThread.has(key)) byThread.set(key, list);
    list.push(row);
  }
  const cmp = (a: PostRow, b: PostRow) => {
    const t =
      a.post.recordCreatedAt.getTime() - b.post.recordCreatedAt.getTime();
    return t !== 0 ? t : a.post.uri < b.post.uri ? -1 : 1;
  };
  // ルートからの返信ホップ数(=depth)。中間が畳まれても正しい深さを出すため、スレッド全体で計算。
  const parentByUri = new Map(
    threadRows.map((r) => [r.post.uri, r.post.replyParentUri]),
  );
  const depthFrom = (rootUri: string, uri: string): number => {
    let d = 0;
    let cur: string | null | undefined = uri;
    const seen = new Set<string>();
    while (cur && cur !== rootUri && !seen.has(cur)) {
      seen.add(cur);
      cur = parentByUri.get(cur);
      d++;
      if (d > 64) break; // 壊れた/循環参照の保険
    }
    return d;
  };
  // 表示対象をまとめて1回でハイドレート。
  const displayRows = new Map<string, PostRow>();
  const plan = new Map<
    string,
    { bubbleUris: string[]; bubbleDepths: number[]; total: number }
  >();
  for (const key of threadKeys) {
    const list = (byThread.get(key) ?? []).slice().sort(cmp);
    const root = list.find((r) => r.post.uri === key);
    // ルート削除済み/ルート著者ミュートのスレッドはここで落ちる（＝会話ごと非表示）。
    // どちらも getTimeline の filters で SQL 段階から除外済みなので、ここは安全網。
    if (!root || (sharedVisibility && root.post.kossori)) continue;
    // スレッド画面と同じ枝ごとの並びを使う。時系列のままだと、
    // 別の枝への返信が直前のバブルへの返信に見える。
    const nonRoot = orderThreadReplies(
      key,
      list.filter((r) => r.post.uri !== key),
      (r) => ({
        uri: r.post.uri,
        parentUri: r.post.replyParentUri,
        time: r.post.recordCreatedAt.getTime(),
      }),
    );
    const bubbles = nonRoot.slice(-3);
    plan.set(key, {
      bubbleUris: bubbles.map((r) => r.post.uri),
      bubbleDepths: bubbles.map((r) => depthFrom(key, r.post.uri)),
      total: list.length,
    });
    for (const r of [root, ...bubbles]) displayRows.set(r.post.uri, r);
  }
  // indexedAt で選んだ代表が枝順で末尾3件に入らない場合も、フィードの位置に必要。
  for (const rep of reps) {
    const row = sharedVisibility
      ? byThread.get(threadKeyOf(rep.post))?.find((r) => r.post.uri === rep.post.uri)
      : rep;
    if (row) displayRows.set(row.post.uri, row);
  }
  const views = await hydratePostViews(
    [...displayRows.values()],
    viewerDid,
    0,
    mutes,
  );
  const viewByUri = new Map(views.map((v) => [v.uri, v]));
  const jobByUri = await fetchBotReplyJobs(reps.map((r) => r.post.uri));
  return reps.flatMap((rep) => {
    const key = threadKeyOf(rep.post);
    const p = plan.get(key);
    const root = viewByUri.get(key);
    const repView = viewByUri.get(rep.post.uri);
    if (!p || !root || (sharedVisibility && (!repView || repView.deleted || root.deleted)))
      return [];
    const bubbles = p.bubbleUris.flatMap((uri, i) => {
      const post = viewByUri.get(uri);
      return post && !(sharedVisibility && post.deleted) ? [{ post, depth: p.bubbleDepths[i] }] : [];
    });
    const hiddenCount = Math.max(0, p.total - 1 - bubbles.length);
    // botたん返信が既にスレッド投稿として存在するなら待機表示は出さない。
    const job = jobByUri.get(rep.post.uri);
    const replyUri = job?.replyUri ?? rep.botReplyUri ?? undefined;
    const awaitingBotReply =
      replyUri && byThread.get(key)?.some((r) => r.post.uri === replyUri)
        ? undefined
        : job?.state === "failed"
          ? ("failed" as const)
          : job
            ? job.state === "processing"
              ? ("processing" as const)
              : ("pending" as const)
            : undefined;
    const conversation: ConversationView = {
      threadRootUri: key,
      root,
      bubbles,
      hiddenCount,
      totalCount: p.total,
      ...(awaitingBotReply ? { awaitingBotReply } : {}),
    };
    return [{ ...(repView ?? root), conversation }];
  });
}

/**
 * 検索順位を変えず、ルート一致だけを会話表示へ広げる。途中返信の一致は返信タブと同じく
 * 返信元付きの単独カードにする。同じスレッドの複数投稿が一致した場合も検索結果として残す。
 */
export async function buildSearchFeedItems(
  rows: PostRow[],
  viewerDid?: string,
  mutes: MuteSet = EMPTY_MUTES,
): Promise<FeedItem[]> {
  if (!rows.length) return [];
  const roots = rows.filter((row) => !row.post.replyParentUri);
  const replies = rows.filter((row) => row.post.replyParentUri);
  const [rootItems, replyItems] = await Promise.all([
    buildConversationItems(roots, viewerDid, mutes),
    buildFeedItems(replies, viewerDid, true, true, mutes),
  ]);
  const byUri = new Map(
    [...rootItems, ...replyItems].map((item) => [item.uri, item]),
  );
  return restoreSearchResultOrder(rows, byUri);
}

/** 検索用の並びは会話のハイドレート順に影響されず、元のSQL順位をそのまま維持する。 */
export function restoreSearchResultOrder<T extends { uri: string }>(
  rows: Array<{ post: { uri: string } }>,
  byUri: ReadonlyMap<string, T>,
): T[] {
  return rows.flatMap((row) => {
    const item = byUri.get(row.post.uri);
    return item ? [item] : [];
  });
}
/**
 * getTimeline の可視性・絞り込み条件。**カーソル条件と並び順は含まない。**
 *
 * 全肯定フィードの「動的枠」（personalizedFeed.ts）が、時系列側とまったく同じ条件で
 * 候補を引くために切り出してある。こっそり・ミュート・成人向け・bot返信除外のどれか1つでも
 * ズレると、隠れているべき投稿が動的枠から漏れる。**条件をコピーして2箇所に持たないこと。**
 */
export function timelineVisibilityFilters(
  opts: TimelineFilterOptions,
  ctx: {
    mutes: MuteSet;
    muteActors: boolean;
    muteTags: boolean;
    isAdult: boolean;
    homeActors?: string[];
  },
): any[] {
  const filters: any[] = [isNull(nagiPosts.deletedAt)];
  if (opts.actorDid) {
    if (opts.group)
      filters.push(profileThreadMatch(opts.actorDid, opts.filter));
    else filters.push(eq(nagiPosts.did, opts.actorDid));
  }
  if (opts.tag) filters.push(postHasAnyTag([opts.tag]));
  if (opts.affirmation) {
    // スコアの閾値では絞らない。「その日いちばんスコアの高い1件」を選ぶ方式にしたので、
    // 閾値で母数を削ると、閾値に届かない日はその人の投稿が丸ごと消えるだけになる。
    // 候補は「botたんがスコアを付けた投稿」＝肯定された投稿。
    filters.push(isNotNull(nagiPostScores.score));
    // 1人1日1投稿。多投稿の人がTLを占有せず、その日の代表作だけが並ぶ。
    filters.push(dailyBestPerAuthor(opts.viewerDid, ctx.isAdult));
  }
  if (!opts.group || !opts.actorDid) {
    if (opts.filter === "posts") filters.push(isNull(nagiPosts.replyParentUri));
    if (opts.filter === "replies")
      filters.push(isNotNull(nagiPosts.replyParentUri));
    if (opts.filter === "media")
      filters.push(
        sql`(jsonb_array_length(coalesce(${nagiPosts.embedImages}, '[]'::jsonb)) > 0 or ${nagiPosts.embedVideo} is not null)`,
      );
  }
  // 運営が全体非表示にした投稿は一覧に出さない（API-19）。作者本人には自分のプロフィールと
  // スレッドで内容を見せる。共有フィードの条件には閲覧者の DID を入れない（こっそりと同じ方針）。
  const operatorFilter = operatorVisibility(
    opts.actorDid && opts.actorDid === opts.viewerDid ? opts.viewerDid : undefined,
  );
  filters.push(operatorFilter);
  // 停止・凍結中のアカウントの投稿は一覧に出さない（#330）。
  const activeAuthorFilter = activeAuthorVisibility();
  filters.push(activeAuthorFilter);
  // ミュート（投稿者・スレッドルート著者・タグ）。条件の組み立ては検索と共通。
  const muteFilters = muteVisibility(ctx.mutes, {
    actors: ctx.muteActors,
    tags: ctx.muteTags,
    exceptTag: opts.tag,
  });
  filters.push(...muteFilters);
  // group/共有TLでは bot返信を代表候補から外し、会話バブルとして元投稿にまとめる。
  // group でないプロフィール返信タブでは bot本人の返信も検索対象なので残す。
  if (opts.group || !opts.actorDid)
    filters.push(
      or(ne(nagiPosts.did, config.botDid), isNull(nagiPosts.replyParentUri)),
    );
  // こっそりは返信ごとではなくスレッドルートが所有する。
  // ルート未解決時に非共有へ倒すのは、壊れた参照によって
  // 本来こっそりだった返信を共有TLへ露出させないため。
  if (!opts.actorDid && !opts.homeDid) {
    filters.push(opts.tag ? searchPostVisibility(opts.viewerDid) : sharedFeedVisibility());
  } else if (!opts.homeDid) {
    filters.push(
      kossoriVisibility(
        opts.actorDid === opts.viewerDid ? opts.viewerDid : undefined,
      ),
    );
  }
  // 会話グループ化: 同スレッドに自分より後の共有可視投稿(=非削除・非bot返信)が無い投稿=代表
  // だけを残す。これで1スレッド1回・最新活動順になる。cursor/orderBy はそのまま代表に効く。
  // ホームのメンバー判定とこっそり判定はスレッドルートに対する条件なので、代表選出では繰り返さない。
  // 未成年には成人向け・判定待ちを SQL 段階で落とす。hydrate 側でも落とすが、
  // ページングの件数がずれないようにここで先に外す。
  const adultFilters = adultContentVisibility(ctx.isAdult);
  if (opts.homeDid) {
    filters.push(
      homeTimelineVisibility(ctx.homeActors!, [
        operatorFilter,
        activeAuthorFilter,
        ...adultFilters,
      ]),
    );
  }
  if (opts.group) {
    // ホームでは、一覧に出せない返信が最新でも、表示できる1つ前の投稿を代表にする。
    const homeActivityVisibility = opts.homeDid
      ? and(operatorFilter, ...muteFilters, ...adultFilters)
      : undefined;
    filters.push(latestThreadActivity(ctx.mutes, ctx.muteActors, homeActivityVisibility));
  }
  filters.push(...adultFilters);
  return filters;
}

/** timelineVisibilityFilters が見る範囲だけを切り出した getTimeline の引数。 */
export type TimelineFilterOptions = {
  viewerDid?: string;
  affirmation?: boolean;
  actorDid?: string;
  tag?: string;
  filter?: "posts" | "replies" | "media";
  group?: boolean;
  homeDid?: string;
};

export type GetTimelineOptions = {
  limit: number;
  cursor?: string;
  viewerDid?: string;
  affirmation?: boolean;
  actorDid?: string;
  /** タグ検索(/search): この小文字タグを含む投稿だけを出す。呼び出し側で小文字化済みであること。 */
  tag?: string;
  filter?: "posts" | "replies" | "media";
  /**
   * 会話グループ化。各スレッドの最新の可視な人間投稿だけを代表として1回だけ返し、
   * buildConversationItems で会話ブロックに畳む。プロフィールの filter は対象スレッド判定に使う。
   */
  group?: boolean;
  /** 検索結果: 順位は維持し、ルート一致だけを会話表示へ広げる。 */
  searchResults?: boolean;
  /**
   * 本人向けホーム。本人・botたん・本人の非公開リストのメンバーが立てた公開スレッドを、
   * 返信者を問わず最新活動順に並べる。
   */
  homeDid?: string;
  /** 呼び出し側が既に引いている場合に渡す。省略時は viewerDid から自分で引く。 */
  mutes?: MuteSet;
};

/**
 * getTimeline と getTimelineSince が共有する、可視性の条件とハイドレートの準備。
 * 位置の条件と並び順だけが呼び出し側で違う。除外の条件を2箇所に持たないためにまとめてある。
 */
async function timelineQuery(opts: Omit<GetTimelineOptions, "limit" | "cursor">) {
  const mutes = opts.mutes ?? (await loadMutes(opts.viewerDid));
  const homeActors = opts.homeDid
    ? [
        opts.homeDid,
        config.botDid,
        ...(await loadPrivateListMemberDids(opts.homeDid)),
      ]
    : undefined;
  // ミュートの適用範囲: プロフィールフィード(actorDid)は「自分で開いた」ので一切適用しない。
  // タグ TL も同じ理由で開いたタグのミュートだけは外す（muteVisibility の exceptTag）。
  const muteActors = !opts.actorDid && mutes.actors.length > 0;
  const muteTags = !opts.actorDid && mutes.tags.length > 0;
  // ハイドレート側(バブル・引用・返信元)へ渡す実効ミュート。適用外の経路では空になるので、
  // プロフィールフィードでは SQL だけでなく後段の絞り込みも一切効かない。
  const appliedMutes: MuteSet = {
    actors: muteActors ? mutes.actors : [],
    tags: muteTags ? mutes.tags : [],
  };
  const isAdult = await viewerIsAdult(opts.viewerDid);
  const filters = timelineVisibilityFilters(opts, {
    mutes,
    muteActors,
    muteTags,
    isAdult,
    homeActors,
  });
  const select = (where: any[], order: SQL[], limit: number) =>
    db
      .select(postSelection)
      .from(nagiPosts)
      .leftJoin(nagiActors, eq(nagiActors.did, nagiPosts.did))
      .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiPosts.did))
      .leftJoin(nagiPostScores, eq(nagiPostScores.postUri, nagiPosts.uri))
      .where(and(...filters, ...where))
      .orderBy(...order)
      .limit(limit);
  /** 新しい順に並んだ行を、代表の整列（group）をかけてから FeedItem にする。 */
  const render = (rows: PostRow[]) => {
    const page = opts.group ? orderThreadRepresentatives(rows) : rows;
    return {
      page,
      items: opts.group
        ? buildConversationItems(
            page,
            opts.viewerDid,
            appliedMutes,
            opts.homeDid ? { isAdult } : undefined,
          )
        : opts.searchResults
          ? buildSearchFeedItems(page, opts.viewerDid, appliedMutes)
          : buildFeedItems(
              page,
              opts.viewerDid,
              true,
              opts.filter === "replies",
              appliedMutes,
            ),
    };
  };
  return { select, render };
}

export async function getTimeline(opts: GetTimelineOptions) {
  const query = await timelineQuery(opts);
  const point = decodeCursor(opts.cursor);
  const rows = await query.select(
    point
      ? [
          or(
            lt(nagiPosts.indexedAt, point[0]),
            and(eq(nagiPosts.indexedAt, point[0]), lt(nagiPosts.uri, point[1])),
          ),
        ]
      : [],
    [desc(nagiPosts.indexedAt), desc(nagiPosts.uri)],
    opts.limit + 1,
  );
  const { page, items } = query.render(rows.slice(0, opts.limit));
  const [built, botActor] = await Promise.all([items, getBotActor()]);
  const last = page.at(-1)?.post;
  return {
    items: built,
    botActor,
    cursor:
      rows.length > opts.limit && last
        ? encodeCursor(last.indexedAt, last.uri)
        : undefined,
    hasMore: rows.length > opts.limit,
  };
}

/**
 * おるすばんbotたん（#423）の材料。ホームTLとまったく同じ可視性（こっそり・ミュート・運営の非表示・
 * 停止中の作者・成人向け）で、範囲 (after, until] の投稿（ミリ秒単位）を古い順に返す。limit を超えたら新しい側の limit 件。本人と botたんの投稿、
 * 作者がアクティビティ解析を止めていた期間の投稿は外す。
 * 会話の代表選出はかけない（要約側で人 × 話題にまとめ直すため）。
 */
export async function selectHomeDigestCandidates(opts: {
  viewerDid: string;
  after: Date;
  until: Date;
  limit: number;
}): Promise<PostRow[]> {
  const query = await timelineQuery({ viewerDid: opts.viewerDid, homeDid: opts.viewerDid });
  // 上限を超えたときは新しい側を残す（古い側から読むと、上限を超えた後の投稿が要約に一度も入らない）。
  const rows = await query.select(
    [
      // 範囲はミリ秒で切る。indexed_at はマイクロ秒まで持つが、範囲の端として保存・返却する時刻は
      // ミリ秒（Date）なので、同じミリ秒の行を「端と同じ時刻」として扱わないと、端の行が次の範囲にも入る。
      gte(nagiPosts.indexedAt, new Date(opts.after.getTime() + 1)),
      lt(nagiPosts.indexedAt, new Date(opts.until.getTime() + 1)),
      ne(nagiPosts.did, opts.viewerDid),
      ne(nagiPosts.did, config.botDid),
      // 作者がアクティビティ解析を止めていた期間の投稿は、要約の材料にしない（#407）。TL には出る。
      outsideActivityAnalysisPauses(nagiPosts.did, nagiPosts.recordCreatedAt),
    ],
    [desc(nagiPosts.indexedAt), desc(nagiPosts.uri)],
    opts.limit,
  );
  return rows.reverse();
}

/**
 * 保存済みの要約に載った投稿のうち、いまも閲覧者のホームで見えるものを FeedItem にして返す。
 * 要約を作った後に消された・こっそりにされた・リストから外れた・ミュートした投稿を、表示のたびに落とす。
 */
export async function hydrateHomeDigestPosts(viewerDid: string, uris: string[]): Promise<Map<string, FeedItem>> {
  if (!uris.length) return new Map();
  const query = await timelineQuery({ viewerDid, homeDid: viewerDid });
  const rows = await query.select([inArray(nagiPosts.uri, uris)], [asc(nagiPosts.indexedAt)], uris.length);
  const items = await query.render(rows).items;
  return new Map(items.map((item) => [item.uri, item]));
}

/** 位置トークン（`since`）の上限。cursor と同じ形なので長さはここまでで足りる。 */
const MAX_POSITION_TOKEN_LENGTH = 1024;
/** `trailing`（位置以前に添えるカード）の上限。 */
export const MAX_SINCE_TRAILING = 20;

/**
 * 位置トークンを厳密に読む。cursor と同じ base64url(JSON [indexedAt, uri]) の形。
 * 読めなければ undefined（呼び出し側で 400 にする。既存の cursor のように黙って無視しない）。
 */
export function parseFeedPosition(raw: unknown): [Date, string] | undefined {
  if (typeof raw !== "string" || !raw || raw.length > MAX_POSITION_TOKEN_LENGTH)
    return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString());
    if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
    const [indexedAt, uri] = parsed;
    if (typeof indexedAt !== "string" || typeof uri !== "string") return undefined;
    const date = new Date(indexedAt);
    if (Number.isNaN(date.getTime()) || !uri.startsWith("at://")) return undefined;
    return [date, uri];
  } catch {
    return undefined;
  }
}

/**
 * 位置の比較はミリ秒単位で行う。indexed_at はマイクロ秒まで持つが、利用者に返す
 * indexedAt（＝クライアントが保存する位置）はミリ秒の ISO 文字列なので、
 * 同じミリ秒の行を「位置と同じ時刻」として uri で比べないと、保存した行そのものが
 * 「より新しい」側へ漏れる。範囲の条件にして (indexed_at, uri) の索引を使えるようにする。
 */
function positionConditions([at, uri]: [Date, string]) {
  const start = new Date(at.getTime());
  const end = new Date(at.getTime() + 1);
  const sameMillisecond = and(gte(nagiPosts.indexedAt, start), lt(nagiPosts.indexedAt, end));
  return {
    newer: or(gte(nagiPosts.indexedAt, end), and(sameMillisecond, gt(nagiPosts.uri, uri))),
    atOrBefore: or(lt(nagiPosts.indexedAt, start), and(sameMillisecond, lte(nagiPosts.uri, uri))),
  };
}

/**
 * 位置（since）より新しいカードを、古い順に limit 件返す（FEED-14 の「前回の続きへ」）。
 * 距離によらず1往復で位置の直上に届く。可視性・ミュート・こっそり・会話の代表の選び方は
 * getTimeline と同じ条件（timelineQuery）を使う。
 *
 * - items: 位置より新しいカード。古い順。
 * - newerCursor / hasNewer: さらに新しいカードがあるとき、続きを取る位置トークン（since に渡す）。
 * - trailing: 位置以前（位置ちょうどを含む）のカード。新しい順。境目の下の文脈に使う。
 * - cursor / hasMore: trailing より古い続き。通常の cursor としてそのまま使える。
 */
export async function getTimelineSince(
  opts: Omit<GetTimelineOptions, "cursor"> & { since: [Date, string]; trailing: number },
) {
  const query = await timelineQuery(opts);
  const { newer, atOrBefore } = positionConditions(opts.since);
  const [newerRows, olderRows] = await Promise.all([
    query.select([newer], [asc(nagiPosts.indexedAt), asc(nagiPosts.uri)], opts.limit + 1),
    query.select([atOrBefore], [desc(nagiPosts.indexedAt), desc(nagiPosts.uri)], opts.trailing + 1),
  ]);
  // 代表の整列（orderThreadRepresentatives）は新しい順を返すので、古い順へ戻す。
  const ascending = query.render(newerRows.slice(0, opts.limit).reverse());
  const trailing = query.render(olderRows.slice(0, opts.trailing));
  const [newerItems, trailingItems, botActor] = await Promise.all([
    ascending.items,
    trailing.items,
    getBotActor(),
  ]);
  const newest = ascending.page[0]?.post;
  const oldest = trailing.page.at(-1)?.post;
  const hasNewer = newerRows.length > opts.limit;
  const hasMore = olderRows.length > opts.trailing;
  return {
    items: newerItems.reverse(),
    newerCursor: hasNewer && newest ? encodeCursor(newest.indexedAt, newest.uri) : undefined,
    hasNewer,
    trailing: trailingItems,
    cursor: hasMore
      ? oldest
        ? encodeCursor(oldest.indexedAt, oldest.uri)
        : encodeCursor(opts.since[0], opts.since[1])
      : undefined,
    hasMore,
    botActor,
  };
}

/**
 * 全肯定TLの代表選出。**1人1日1投稿**にし、その日いちばんスコアの高いものを残す。
 *
 * 並び順は時系列のままなので、`latestThreadActivity` と同じ「自分より良い兄弟が居なければ
 * 代表」という NOT EXISTS で書く。ページをまたいでも代表が変わらないため、
 * keyset ページング（indexed_at, uri）をそのまま使える。
 *
 * 「日」は **indexed_at の JST 日付**で切る。record_created_at はレコード側の申告値なので、
 * 日付を散らせば1日1投稿の制限をすり抜けられてしまう。
 *
 * 兄弟の条件は本体のフィルタと揃える必要がある。**見えない投稿に代表を取らせると、
 * その日のその人の投稿が丸ごと消える**（穴があく）ため:
 * - こっそりはスレッドルートが所有するので、本体と同じ case 式で判定する
 * - 未成年ビューアに隠す投稿も代表になれない
 * - 削除済み・botの返信はそもそも全肯定TLに出ないので争わせない
 *
 * スコアの閾値は見ない（本体でも見ていない）。post_scores との join があるので、
 * 候補は自動的に「botたんがスコアを付けた投稿」に限られる。
 *
 * ミュートは考慮しない。著者ごと消えるので、その人の投稿は1件も出ず穴にならない。
 */
export function dailyBestPerAuthor(_viewerDid: string | undefined, isAdult: boolean): SQL {
  const adultFilter = isAdult
    ? sql``
    : sql`
          and best.moderation_version is not null
          and not (best.moderation_labels && ${ADULT_LABELS_ARRAY})
          and not (best.self_labels && ${ADULT_LABELS_ARRAY})`;
  return sql`
      not exists (
        select 1
          from nagi.posts as best
          join nagi.post_scores as best_score on best_score.post_uri = best.uri
         where best.did = ${nagiPosts.did}
           and best.deleted_at is null
           and (best.did <> ${config.botDid} or best.reply_parent_uri is null)
           and (best.indexed_at at time zone 'Asia/Tokyo')::date
             = (${nagiPosts.indexedAt} at time zone 'Asia/Tokyo')::date
           and case
                 when best.reply_root_uri is null
                   then not best.kossori
                 else coalesce((
                   select not best_root.kossori
                     from nagi.posts as best_root
                    where best_root.uri = best.reply_root_uri
                      and best_root.deleted_at is null
                 ), false)
               end${adultFilter}
           and (
             best_score.score > ${nagiPostScores.score}
             or (best_score.score = ${nagiPostScores.score}
                 and best.indexed_at > ${nagiPosts.indexedAt})
             or (best_score.score = ${nagiPostScores.score}
                 and best.indexed_at = ${nagiPosts.indexedAt}
                 and best.uri > ${nagiPosts.uri})
           )
      )
    `;
}

/** getTimeline の代表選出SQL。純粋なSQL断片として順序仕様の回帰テストにも使う。 */
export function latestThreadActivity(
  mutes: MuteSet,
  muteActors: boolean,
  homeActivityVisibility?: SQL,
): SQL {
  const siblingVisibility = homeActivityVisibility
    ? sql` and ${mapColumnsInSQLToAlias(homeActivityVisibility, "sib")}`
    : sibNotMuted(mutes, muteActors);
  return sql`
      not exists (
        select 1 from nagi.posts as sib
        where coalesce(sib.reply_root_uri, sib.uri)
            = coalesce(${nagiPosts.replyRootUri}, ${nagiPosts.uri})
          and sib.deleted_at is null
          and (sib.did <> ${config.botDid} or sib.reply_parent_uri is null)${siblingVisibility}
          and ${activeAuthorVisibility(sql`sib.did`)}
          and (
            sib.indexed_at > ${nagiPosts.indexedAt}
            or (sib.indexed_at = ${nagiPosts.indexedAt} and sib.uri > ${nagiPosts.uri})
          )
      )
    `;
}

export async function getBotActor(): Promise<FeedItem["author"]> {
  const [actor, profile] = await Promise.all([
    db
      .select()
      .from(nagiActors)
      .where(eq(nagiActors.did, config.botDid))
      .limit(1),
    db
      .select()
      .from(nagiProfiles)
      .where(eq(nagiProfiles.did, config.botDid))
      .limit(1),
  ]);
  return {
    did: config.botDid,
    handle: actor[0]?.handle ?? config.botDid,
    displayName: profile[0]?.displayName ?? "Botたん",
    avatar: profile[0]?.avatarCid
      ? `/api/blob/${encodeURIComponent(config.botDid)}/${profile[0].avatarCid}`
      : undefined,
    isBot: true,
  };
}
