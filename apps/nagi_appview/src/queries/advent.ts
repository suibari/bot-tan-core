import {
  db,
  nagiActors,
  nagiAdventCards,
  nagiAdventOrnaments,
  nagiAdventReadStates,
  nagiPosts,
  nagiProfiles,
} from "@bsky-affirmative-bot/database";
import type {
  ActorView,
  AdventCalendarView,
  AdventCardView,
  AdventOrnamentView,
  AdventPresentMessage,
  AdventPresentView,
  AdventReadState,
  PutAdventReadInput,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  ADVENT_DAYS,
  adventOpenedDay,
  adventPublishAt,
  adventYear,
  isAdventDay,
} from "@bsky-affirmative-bot/shared-configs";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { loadMutes } from "./mutes.js";

/** 受け付ける年の範囲。初回は 2026 年。 */
const ADVENT_MIN_YEAR = 2026;

const avatarUrl = (did: string, cid: string | null | undefined) =>
  cid ? `/api/blob/${encodeURIComponent(did)}/${cid}` : undefined;

export function parseAdventYear(value: unknown, now = new Date()): number {
  if (value === undefined || value === "") return adventYear(now);
  const year = Number(value);
  if (!Number.isInteger(year) || year < ADVENT_MIN_YEAR || year > adventYear(now))
    throw new ApiError(400, "invalid_request", "Invalid year");
  return year;
}

/**
 * アドベントカレンダー。公開時刻を過ぎたカードだけを返す（未公開の行は存在も漏らさない）。
 *
 * 名前とアバターは現在のプロフィールを優先し、引けなければ選んだ時点の控えを使う。
 * 元のポストが消えていても、カードは控えのまま残す（カレンダーに空欄を作らない）。
 * 書いた人のアカウントが使えない日は中身を返さず、unavailableDays で示す（SEASON-15）。
 */
export async function getAdventCalendar(
  year: number,
  now = new Date(),
  viewerDid?: string,
): Promise<AdventCalendarView> {
  const rows = await db
    .select({
      card: nagiAdventCards,
      handle: nagiActors.handle,
      actorStatus: nagiActors.status,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
      postUri: nagiPosts.uri,
    })
    .from(nagiAdventCards)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiAdventCards.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiAdventCards.did))
    .leftJoin(
      nagiPosts,
      and(eq(nagiPosts.uri, nagiAdventCards.postUri), isNull(nagiPosts.deletedAt)),
    )
    .where(and(
      eq(nagiAdventCards.year, year),
      lte(nagiAdventCards.publishAt, now),
      sql`not exists (
        select 1 from nagi.operator_actions action
        where action.target_type = 'post' and action.target_key = ${nagiAdventCards.postUri}
      )`,
    ))
    .orderBy(asc(nagiAdventCards.day));
  // SEASON-03: ミュートした相手のカードは中身を返さず、日付だけを伏せた日として返す。
  // 使えないアカウントと重なる日もミュートとして扱う。
  const { actors: mutedActors } = await loadMutes(viewerDid);
  const muted = (row: (typeof rows)[number]) =>
    row.card.did !== null && mutedActors.includes(row.card.did);
  // SEASON-15/16: 全データ削除の抜け殻と、actors の行が無いか停止・削除されたアカウント。
  const unavailable = (row: (typeof rows)[number]) =>
    row.card.withdrawnAt !== null || row.actorStatus !== "active";
  const mutedDays = rows.filter(muted).map((row) => row.card.day);
  const unavailableDays = rows
    .filter((row) => !muted(row) && unavailable(row))
    .map((row) => row.card.day);

  const cards: AdventCardView[] = rows
    .filter((row) => !muted(row) && !unavailable(row))
    .map(({ card, ...row }) => {
      // 抜け殻でない行は検査制約で本人の列がそろっている。
      const did = card.did!;
      const live = row.displayName !== null;
      return {
        year,
        day: card.day,
        actor: {
          did,
          handle: (live && row.handle) || card.handle!,
          displayName: (live && row.displayName) || card.displayName!,
          avatar: avatarUrl(did, live ? row.avatarCid : card.avatarCid),
        },
        ...(row.postUri ? { postUri: row.postUri } : {}),
        titleJa: card.titleJa!,
        titleEn: card.titleEn!,
        commentJa: card.commentJa!,
        commentEn: card.commentEn!,
        publishedAt: card.publishAt.toISOString(),
      };
    });

  const openedDay = adventOpenedDay(year, now);
  const ornaments =
    openedDay >= ADVENT_DAYS ? await loadAdventOrnaments(year, mutedActors) : undefined;
  // プレゼントカードは、カードに選ばれていない対象者だけ（SEASON-20）。
  const present =
    ornaments && viewerDid ? await loadOwnPresent(year, viewerDid) : undefined;
  return {
    year,
    openedDay,
    ...(openedDay < ADVENT_DAYS
      ? { nextOpenAt: adventPublishAt(year, openedDay + 1).toISOString() }
      : {}),
    cards,
    ...(viewerDid ? { mutedDays } : {}),
    unavailableDays,
    ...(ornaments ? { ornaments } : {}),
    ...(present ? { present } : {}),
  };
}

/**
 * みんなの飾り（SEASON-18・19）。アカウントが使える人だけを、位置の順で返す。
 * 取り込んだ順に返すと対象になった時刻の手がかりになるため。
 *
 * 飾りは1人1つ（#431）。カードに選ばれた人はその日の番号付きの飾りがあるので、ここには含めない。
 * 残る人はみなプレゼントカードの対象者で、その飾りからプレゼントを開ける。
 *
 * 選ばれた人（cards）と等価に、人の情報とプレゼントの文面はゲストにも付ける（Bluesky でシェアされた
 * ページをゲストが開くため。#431 追加決定）。ゲストの応答は共有キャッシュに載るが、閲覧者によらない内容だけ。
 * ログイン中の閲覧者がミュートした相手にだけ、どちらも付けない（API-15）。
 * 公開されるのは「12月に Nagi に来ていた」ことだけで、何をしたか・内容・件数は出さない。
 * 個別の文面は公開投稿のある人だけにある（nagi_bot_server の nagiAdventPresents.ts）。
 * 公開 URL の値（present_token）は本人のものも含めてここでは返さない。本人には応答の present で返す。
 */
async function loadAdventOrnaments(
  year: number,
  mutedActors: readonly string[],
): Promise<AdventOrnamentView[]> {
  const rows = await db
    .select({
      did: nagiAdventOrnaments.did,
      x: nagiAdventOrnaments.x,
      y: nagiAdventOrnaments.y,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
      ...presentColumns,
    })
    .from(nagiAdventOrnaments)
    .innerJoin(
      nagiActors,
      and(eq(nagiActors.did, nagiAdventOrnaments.did), eq(nagiActors.status, "active")),
    )
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiAdventOrnaments.did))
    .where(and(eq(nagiAdventOrnaments.year, year), notPicked))
    .orderBy(asc(nagiAdventOrnaments.y), asc(nagiAdventOrnaments.x), asc(nagiAdventOrnaments.did));
  return rows.map((row) => {
    if (mutedActors.includes(row.did)) return { x: row.x, y: row.y };
    const message = presentMessage(row);
    return {
      x: row.x,
      y: row.y,
      actor: ornamentActor(row),
      present: message ? { message } : {},
    };
  });
}

function ornamentActor(row: {
  did: string;
  handle: string;
  displayName: string | null;
  avatarCid: string | null;
}): ActorView {
  return {
    did: row.did,
    handle: row.handle,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(row.avatarCid ? { avatar: avatarUrl(row.did, row.avatarCid) } : {}),
  };
}

/** その年のカードに選ばれていない（運営が伏せたカードや公開前のカードも「選ばれた」に数える）。 */
const notPicked = sql`not exists (
  select 1 from nagi.advent_cards card
  where card.year = ${nagiAdventOrnaments.year} and card.did = ${nagiAdventOrnaments.did}
)`;

const presentColumns = {
  titleJa: nagiAdventOrnaments.presentTitleJa,
  titleEn: nagiAdventOrnaments.presentTitleEn,
  commentJa: nagiAdventOrnaments.presentCommentJa,
  commentEn: nagiAdventOrnaments.presentCommentEn,
};

/** botたんが書いた個別の文面（SEASON-23）。欠けていれば定型文の意味なので付けない。 */
function presentMessage(row: {
  titleJa: string | null;
  titleEn: string | null;
  commentJa: string | null;
  commentEn: string | null;
}): AdventPresentMessage | undefined {
  const { titleJa, titleEn, commentJa, commentEn } = row;
  return titleJa && titleEn && commentJa && commentEn
    ? { titleJa, titleEn, commentJa, commentEn }
    : undefined;
}

async function loadOwnPresent(
  year: number,
  did: string,
): Promise<{ token: string; message?: AdventPresentMessage } | undefined> {
  const [row] = await db
    .select({ token: nagiAdventOrnaments.presentToken, ...presentColumns })
    .from(nagiAdventOrnaments)
    .where(
      and(eq(nagiAdventOrnaments.year, year), eq(nagiAdventOrnaments.did, did), notPicked),
    )
    .limit(1);
  if (!row) return undefined;
  const message = presentMessage(row);
  return { token: row.token, ...(message ? { message } : {}) };
}

/** プレゼントカードの公開 URL の値。英数字と - _ だけの 22 文字（128 ビット）。 */
export function parseAdventPresentToken(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(value))
    throw new ApiError(400, "invalid_request", "Invalid token");
  return value;
}

/**
 * プレゼントカード（SEASON-20・21）。公開 URL と OGP 画像のために閲覧者を伴わずに返す。
 * 値が無い・25日の公開前・カードに選ばれた人・アカウントが使えない人は、区別せず見つからない扱い。
 * 個別の文面があれば message で返す（本人の画面と共有画像で同じ文面にするため）。
 */
export async function getAdventPresent(
  token: string,
  now = new Date(),
): Promise<AdventPresentView> {
  const [row] = await db
    .select({
      year: nagiAdventOrnaments.year,
      did: nagiAdventOrnaments.did,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
      ...presentColumns,
    })
    .from(nagiAdventOrnaments)
    .innerJoin(
      nagiActors,
      and(eq(nagiActors.did, nagiAdventOrnaments.did), eq(nagiActors.status, "active")),
    )
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiAdventOrnaments.did))
    .where(
      and(
        eq(nagiAdventOrnaments.presentToken, token),
        notPicked,
      ),
    )
    .limit(1);
  if (!row || adventOpenedDay(row.year, now) < ADVENT_DAYS)
    throw new ApiError(404, "not_found", "Present not found");
  const message = presentMessage(row);
  return { year: row.year, actor: ornamentActor(row), ...(message ? { message } : {}) };
}

export async function getAdventReadState(
  did: string,
  now = new Date(),
): Promise<AdventReadState | undefined> {
  const year = adventYear(now);
  const [row] = await db
    .select()
    .from(nagiAdventReadStates)
    .where(and(eq(nagiAdventReadStates.did, did), eq(nagiAdventReadStates.year, year)))
    .limit(1);
  if (!row) return undefined;
  return { year, lastSeenDay: row.lastSeenDay, openedDays: [...row.openedDays].sort((a, b) => a - b) };
}

export function parseAdventReadInput(
  input: unknown,
  now = new Date(),
): PutAdventReadInput | undefined {
  if (input === undefined) return undefined;
  const invalid = () => new ApiError(400, "invalid_request", "Invalid adventRead");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const { year, lastSeenDay, openedDay } = input as Record<string, unknown>;
  if (year !== adventYear(now)) throw invalid();
  const opened = adventOpenedDay(year, now);
  // まだ開いていない日は既読にも開封済みにもできない。
  if (
    lastSeenDay !== undefined &&
    (!Number.isInteger(lastSeenDay) || (lastSeenDay as number) < 0 || (lastSeenDay as number) > opened)
  )
    throw invalid();
  if (openedDay !== undefined && (!isAdventDay(openedDay) || openedDay > opened)) throw invalid();
  return {
    year,
    ...(lastSeenDay !== undefined ? { lastSeenDay: lastSeenDay as number } : {}),
    ...(openedDay !== undefined ? { openedDay } : {}),
  };
}

/** 既読の日は前にしか進めない。開封済みの日は足すだけ。 */
export async function putAdventReadState(did: string, input: PutAdventReadInput) {
  const lastSeenDay = input.lastSeenDay ?? 0;
  const opened = input.openedDay ? [input.openedDay] : [];
  await db
    .insert(nagiAdventReadStates)
    .values({ did, year: input.year, lastSeenDay, openedDays: opened })
    .onConflictDoUpdate({
      target: [nagiAdventReadStates.did, nagiAdventReadStates.year],
      set: {
        lastSeenDay: sql`GREATEST(${nagiAdventReadStates.lastSeenDay}, ${lastSeenDay})`,
        openedDays: opened.length
          ? sql`(select coalesce(array_agg(distinct d order by d), '{}') from unnest(array_cat(${nagiAdventReadStates.openedDays}, ARRAY[${opened[0]}]::integer[])) as d)`
          : sql`${nagiAdventReadStates.openedDays}`,
        updatedAt: sql`now()`,
      },
    });
}
