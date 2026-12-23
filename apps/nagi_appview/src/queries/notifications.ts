import {
  db,
  getBusinessCardCandidate,
  nagiActors,
  nagiCardGets,
  nagiEmojis,
  nagiNotifications,
  nagiProfiles,
  nagiReactionNoticeLedger,
  nagiReactions,
  nagiZenkatsuCards,
  nagiZenkatsuSubmissions,
} from "@bsky-affirmative-bot/database";
import {
  getThemeDef,
  resolveCardDef,
} from "@bsky-affirmative-bot/shared-configs";
import {
  NAGI,
  type CardView,
  type NotificationCardSubject,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  and,
  asc,
  countDistinct,
  desc,
  eq,
  inArray,
  isNull,
  lte,
  max,
  notInArray,
  sql,
} from "drizzle-orm";
import { emojiView } from "../services/emoji.js";
import { fetchPostRows, hydratePostViews } from "./timeline.js";
import { diaryView, fetchDiaryRows } from "./diaries.js";
import { loadMutes } from "./mutes.js";
import {
  loadNotificationPreferences,
  notificationListFilter,
} from "../services/notificationPreferences.js";
import { giftLedgerIdOf, loadGiftCards } from "./cardBoard.js";
import { operatorHiddenEmojis } from "./reportActions.js";
import { businessCardCandidateView } from "../services/businessCard.js";

/**
 * ミュート相手からの通知を除く条件。行は残すので、ミュートを解除すれば過去分も復活する。
 * 未読数(getUnreadCount)と必ず同じ条件を使うこと。片方だけだとバッジと一覧が食い違う。
 */
const muteFilter = (mutedActors: string[]) =>
  mutedActors.length
    ? [notInArray(nagiNotifications.actorDid, mutedActors)]
    : [];

/**
 * 通報の措置で隠したものの通知を除く（MOD-06・API-19）。未読数と必ず同じ条件を使うこと。
 * - 運営が全体非表示にしたリアクション（送り手・投稿の組）と、本人がミュートしたリアクション
 * - 運営が全体非表示にした投稿・本人がミュートした投稿が理由の通知（自分の投稿は除く）
 */
const reportActionFilter = (did: string) => [
  sql`not (${nagiNotifications.type} = 'reaction' and exists (
    select 1 from nagi.operator_actions as operator_action
    where operator_action.target_type = 'reaction'
      and operator_action.target_key = ${nagiNotifications.actorDid} || ' ' || ${nagiNotifications.subjectUri}
  ))`,
  sql`not (${nagiNotifications.type} = 'reaction' and exists (
    select 1 from nagi.mutes as content_mute
    where content_mute.muter_did = ${did}
      and content_mute.subject_type = 'reaction'
      and content_mute.subject = ${nagiNotifications.actorDid} || ' ' || ${nagiNotifications.subjectUri}
  ))`,
  sql`(${nagiNotifications.actorDid} = ${did} or not exists (
    select 1 from nagi.operator_actions as operator_action
    where operator_action.target_type = 'post'
      and operator_action.action = 'hide'
      and operator_action.target_key = ${nagiNotifications.reasonUri}
  ))`,
  sql`not exists (
    select 1 from nagi.mutes as content_mute
    where content_mute.muter_did = ${did}
      and content_mute.subject_type = 'post'
      and content_mute.subject = ${nagiNotifications.reasonUri}
  )`,
];

/** Push の前に、通報の措置で一覧から隠れる通知かを確かめる（一覧と同じ条件）。 */
export async function hiddenByReportActions(did: string, notificationId: string) {
  const [row] = await db
    .select({ id: nagiNotifications.id })
    .from(nagiNotifications)
    .where(
      and(
        eq(nagiNotifications.id, notificationId),
        eq(nagiNotifications.recipientDid, did),
        ...reportActionFilter(did),
      ),
    )
    .limit(1);
  return !row;
}

/** 規格外・削除済み Bluemoji の既存リアクション通知は存在しないものとして扱う。 */
const validReactionNotification = sql`
  (${nagiNotifications.type} <> 'reaction' or exists (
    select 1
    from nagi.reactions reaction
    left join nagi.emojis emoji on emoji.uri = reaction.emoji_uri
    where reaction.uri = ${nagiNotifications.reasonUri}
      and (reaction.emoji_uri is null or emoji.uri is not null)
  ))
`;

/**
 * 名刺の候補の通知（#406）は、いまの候補を指しているものだけを出す。選んだ・置き換わった・名刺を
 * 止めた候補の通知は消しているが、作る側と選ぶ側がすれ違ったときの取り残しもここで落とす。
 * 未読数と必ず同じ条件を使うこと。
 */
const currentCardCandidateNotification = sql`
  (${nagiNotifications.type} <> 'cardCandidate' or exists (
    select 1 from nagi.actor_card_candidates candidate
    where candidate.did = ${nagiNotifications.recipientDid}
      and ${nagiNotifications.reasonUri} = 'at://' || candidate.did || '/card-candidate/' || candidate.id::text
      and not exists (
        select 1 from affirmative_bot.feature_opt_outs opt_out
        where opt_out.did = candidate.did and opt_out.feature = 'businessCard'
      )
  ))
`;

/**
 * その通知がポストを指しているか。日記(diary)・名刺更新(analysis)・年表更新(chronicle)・
 * 感情グラフ(mood)の subjectUri は
 * ポストの URI ではないので、引き当ての対象からも返り値からも外す。
 */
const hasPost = (type: (typeof nagiNotifications.$inferSelect)["type"]) =>
  type !== "diary" &&
  type !== "analysis" &&
  type !== "gift" &&
  type !== "emoji" &&
  type !== "chronicle" &&
  type !== "mood" &&
  type !== "advent" &&
  type !== "cardCandidate";

/**
 * 一覧で1件にまとめる単位。リアクションは取り込み時に group_key を持ち、
 * それ以外（と group_key 導入前の行）は自分の id だけで1件になる。
 */
const groupKeyOf = sql<string>`coalesce(${nagiNotifications.groupKey}::text, ${nagiNotifications.id}::text)`;

export async function getNotifications(did: string, limit: number) {
  const [mutes, preferences] = await Promise.all([
    loadMutes(did),
    loadNotificationPreferences(did),
  ]);
  // JS 側で後から filter すると1ページの件数が減るので、必ず SQL で落とす。
  const visible = and(
    eq(nagiNotifications.recipientDid, did),
    validReactionNotification,
    currentCardCandidateNotification,
    ...muteFilter(mutes.actors),
    ...reportActionFilter(did),
    ...notificationListFilter(preferences),
  );
  // limit は「まとめた後の件数」で数える。行で数えると、まとめた分だけ1ページが短くなる。
  const latestAt = max(nagiNotifications.createdAt);
  const heads = await db
    .select({ key: groupKeyOf })
    .from(nagiNotifications)
    .where(visible)
    .groupBy(groupKeyOf)
    .orderBy(desc(latestAt))
    .limit(limit);
  const keys = heads.map((head) => head.key);
  const allRows = keys.length
    ? await db
        .select({
          notification: nagiNotifications,
          actor: nagiActors,
          profile: nagiProfiles,
        })
        .from(nagiNotifications)
        .leftJoin(nagiActors, eq(nagiActors.did, nagiNotifications.actorDid))
        .leftJoin(
          nagiProfiles,
          eq(nagiProfiles.did, nagiNotifications.actorDid),
        )
        .where(and(visible, inArray(groupKeyOf, keys)))
        .orderBy(asc(nagiNotifications.createdAt))
    : [];
  const groups = groupNotificationRows(keys, allRows);
  // 投稿や日記の引き当ては代表行（グループで最新の行）だけで足りる。
  const rows = groups.map((group) => group.at(-1)!);
  const postRows = await fetchPostRows([
    ...new Set(
      rows.flatMap(({ notification }) =>
        // 日記と分析はポストではないので post の引き直し対象から外す。
        hasPost(notification.type)
          ? [
              notification.type === "reply"
                ? notification.reasonUri
                : notification.subjectUri,
            ]
          : [],
      ),
    ),
  ]);
  const diaryRows = await fetchDiaryRows([
    ...new Set(
      rows.flatMap(({ notification }) =>
        notification.type === "diary" ? [notification.subjectUri] : [],
      ),
    ),
  ]);
  // 日記の通知先は日記の subject 本人なので実質いつも読めるが、経路を分けずに同じ判定を通す。
  const diaryByUri = new Map(
    diaryRows.flatMap((row) => {
      const view = diaryView(row, did);
      return view ? [[row.uri, view] as const] : [];
    }),
  );
  // ゼンカツの提出とドローの控えは投稿ではないので、post には入らない。
  // ここを足さないと「リアクションされた」とだけ出て、何にされたのか分からなくなる。
  const cardSubjectByUri = await fetchCardSubjects([
    ...new Set(
      rows.flatMap(({ notification }) => {
        const collection = notification.subjectUri.split("/")[3];
        return collection === NAGI.zenkatsu || collection === NAGI.cardGet
          ? [notification.subjectUri]
          : [];
      }),
    ),
  ]);
  // おすそわけボードの「届きました」。subject は台帳の行を指す（PDS レコードではない）。
  const giftCards = await loadGiftCards([
    ...new Set(
      rows.flatMap(({ notification }) => {
        const id =
          notification.type === "gift"
            ? giftLedgerIdOf(notification.subjectUri)
            : undefined;
        return id ? [id] : [];
      }),
    ),
  ]);
  for (const { notification } of rows) {
    if (notification.type !== "gift") continue;
    const id = giftLedgerIdOf(notification.subjectUri);
    const card = id ? giftCards.get(id) : undefined;
    if (card)
      cardSubjectByUri.set(notification.subjectUri, {
        uri: notification.subjectUri,
        type: "gift",
        cards: [card],
      });
  }
  // 名刺の候補は1人1件なので、候補の通知があるときだけ1回引く。
  const cardCandidate = rows.some(({ notification }) => notification.type === "cardCandidate")
    ? await getBusinessCardCandidate(did)
    : undefined;
  const posts = await hydratePostViews(postRows, did);
  const postByUri = new Map(posts.map((post) => [post.uri, post]));
  // リアクション通知の reasonUri はリアクションレコードの URI。押された絵文字は
  // そこにしか無いので引き直す。
  const reactionUris = [
    ...new Set(
      allRows.flatMap(({ notification }) =>
        notification.type === "reaction" ? [notification.reasonUri] : [],
      ),
    ),
  ];
  const reactionRows = reactionUris.length
    ? await db
        .select({
          uri: nagiReactions.uri,
          emoji: nagiReactions.emoji,
          emojiUri: nagiReactions.emojiUri,
          emojiItem: nagiEmojis,
        })
        .from(nagiReactions)
        .leftJoin(nagiEmojis, eq(nagiEmojis.uri, nagiReactions.emojiUri))
        .where(inArray(nagiReactions.uri, reactionUris))
    : [];
  const operatorEmojis = await operatorHiddenEmojis(
    reactionRows.flatMap((r) => (r.emojiUri ? [r.emojiUri] : [])),
  );
  const reactionByUri = new Map(
    reactionRows.flatMap((r) => {
      const view = r.emojiItem ? emojiView(r.emojiItem) : null;
      const bluemoji =
        view && operatorEmojis.has(view.uri) ? { ...view, operatorHidden: true } : view;
      if (r.emojiUri && !bluemoji) return [];
      return [
        [r.uri, { emoji: r.emoji, ...(bluemoji ? { bluemoji } : {}) }] as const,
      ];
    }),
  );
  return {
    items: groups.map((group) => {
      const { notification: n, actor, profile } = group.at(-1)!;
      const reactions =
        n.type === "reaction"
          ? group.flatMap(({ notification }) => {
              const reaction = reactionByUri.get(notification.reasonUri);
              return reaction ? [reaction] : [];
            })
          : [];
      // 1行でも未読ならグループごと未読。既読の時刻は最後に読んだ行のもの。
      const readAt = group.some(({ notification }) => !notification.readAt)
        ? null
        : group
            .map(({ notification }) => notification.readAt!)
            .reduce((a, b) => (a > b ? a : b));
      return {
        ...n,
        readAt,
      actor: {
        did: n.actorDid,
        handle: actor?.handle ?? n.actorDid,
        displayName: profile?.displayName ?? undefined,
        avatar: profile?.avatarCid
          ? `/api/blob/${encodeURIComponent(n.actorDid)}/${profile.avatarCid}`
          : undefined,
      },
      post: hasPost(n.type)
        ? postByUri.get(n.type === "reply" ? n.reasonUri : n.subjectUri)
        : undefined,
      diary: n.type === "diary" ? diaryByUri.get(n.subjectUri) : undefined,
      // 古いクライアント向けに、単数形には最後に押された1つを入れる。
      reaction: reactions.at(-1),
      reactions: n.type === "reaction" ? reactions : undefined,
      cardSubject: cardSubjectByUri.get(n.subjectUri),
      businessCardCandidate:
        n.type === "cardCandidate" && cardCandidate
          ? businessCardCandidateView(cardCandidate)
          : undefined,
      };
    }),
    hasMore: heads.length === limit,
  };
}

/**
 * まとめる単位ごとに行を集める。並びは heads の順（最新の行が新しい順）、
 * グループ内は古い順。groupKeyOf と同じ規則でキーを作ること。
 */
export function groupNotificationRows<
  T extends {
    notification: { id: string; groupKey: string | null };
  },
>(keys: string[], rows: T[]): T[][] {
  const byKey = new Map<string, T[]>(keys.map((key) => [key, []]));
  for (const row of rows) {
    const key = row.notification.groupKey ?? row.notification.id;
    byKey.get(key)?.push(row);
  }
  return [...byKey.values()].filter((group) => group.length > 0);
}
export async function getUnreadCount(did: string) {
  const [mutes, preferences] = await Promise.all([
    loadMutes(did),
    loadNotificationPreferences(did),
  ]);
  // 一覧と同じく、まとめた単位で数える。行で数えるとバッジだけ多くなる。
  const [row] = await db
    .select({ value: countDistinct(groupKeyOf) })
    .from(nagiNotifications)
    .where(
      and(
        eq(nagiNotifications.recipientDid, did),
        isNull(nagiNotifications.readAt),
        validReactionNotification,
        currentCardCandidateNotification,
        ...muteFilter(mutes.actors),
        ...reportActionFilter(did),
        ...notificationListFilter(preferences),
      ),
    );
  return { count: row?.value ?? 0 };
}
export async function updateSeen(did: string, seenAt: Date) {
  const result = await db
    .update(nagiNotifications)
    .set({ readAt: seenAt })
    // created_at はマイクロ秒精度で入るが、API 経由の seenAt は JS Date でミリ秒に
    // 切り捨てられる。同精度で比較しないと最新の1件が取りこぼされ未読のまま残るため、
    // 比較時に created_at をミリ秒へ丸める。
    .where(
      and(
        eq(nagiNotifications.recipientDid, did),
        sql`date_trunc('milliseconds', ${nagiNotifications.createdAt}) <= ${seenAt.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: nagiNotifications.id });
  // 台帳にも同じ条件で既読を残す。リアクションを外すと通知行は消えるので、
  // 付け直したときに「外す前は既読だったか」を知る手段がここしかない。
  // 台帳の notified_at は JS Date から入れるのでミリ秒精度。丸めは要らない。
  await db
    .update(nagiReactionNoticeLedger)
    .set({ readAt: seenAt })
    .where(
      and(
        eq(nagiReactionNoticeLedger.recipientDid, did),
        isNull(nagiReactionNoticeLedger.readAt),
        lte(nagiReactionNoticeLedger.notifiedAt, seenAt),
      ),
    );
  return { updated: result.length };
}

/**
 * 通知が指しているゼンカツ／カードの対象を引く。
 *
 * どちらもユーザー自身の repo にあるレコードなので、宛先の特殊扱いは要らない
 * （botたん の repo に置いていたら、持ち主＝botたん になってしまうところだった）。
 */
async function fetchCardSubjects(
  uris: string[],
): Promise<Map<string, NotificationCardSubject>> {
  if (!uris.length) return new Map();
  const zenkatsuUris = uris.filter((u) => u.split("/")[3] === NAGI.zenkatsu);
  const cardGetUris = uris.filter((u) => u.split("/")[3] === NAGI.cardGet);

  const [submissions, submissionCards, gets] = await Promise.all([
    zenkatsuUris.length
      ? db
          .select()
          .from(nagiZenkatsuSubmissions)
          .where(inArray(nagiZenkatsuSubmissions.uri, zenkatsuUris))
      : Promise.resolve([]),
    zenkatsuUris.length
      ? db
          .select()
          .from(nagiZenkatsuCards)
          .where(inArray(nagiZenkatsuCards.submissionUri, zenkatsuUris))
          .orderBy(asc(nagiZenkatsuCards.position))
      : Promise.resolve([]),
    cardGetUris.length
      ? db.select().from(nagiCardGets).where(inArray(nagiCardGets.uri, cardGetUris))
      : Promise.resolve([]),
  ]);

  const byUri = new Map<string, NotificationCardSubject>();
  const cardsBySubmission = new Map<string, CardView[]>();
  for (const row of submissionCards) {
    const def = resolveCardDef(row.cardVolume, row.cardNumber);
    if (!def) continue;
    const list = cardsBySubmission.get(row.submissionUri) ?? [];
    list.push({ ...def, owned: true });
    cardsBySubmission.set(row.submissionUri, list);
  }
  for (const row of submissions) {
    if (row.deletedAt) continue;
    const theme = getThemeDef(row.themeVolume, row.themeNumber);
    byUri.set(row.uri, {
      uri: row.uri,
      type: "zenkatsu",
      ...(theme ? { themeJa: theme.textJa, themeEn: theme.textEn } : {}),
      cards: cardsBySubmission.get(row.uri) ?? [],
    });
  }
  for (const row of gets) {
    if (row.deletedAt) continue;
    const def = resolveCardDef(row.cardVolume, row.cardNumber);
    if (!def) continue;
    byUri.set(row.uri, {
      uri: row.uri,
      type: "cardGet",
      cards: [{ ...def, owned: true }],
    });
  }
  return byUri;
}
