import {
  PROFILE_APP_IDS,
  TRILINES,
  type AttrpgAppView,
  type MeyasuAppView,
  type ProfileAppId,
  type ProfileAppView,
  type TrilinesAppView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  db,
  nagiActorApps,
  nagiActors,
  nagiPosts,
} from "@bsky-affirmative-bot/database";
import { and, desc, eq, gte, isNotNull, isNull, like, sql } from "drizzle-orm";
import { operatorVisibility } from "../queries/postVisibility.js";
import { trilinesView } from "../queries/trilines.js";
import { parseRecordUri } from "../ingest/recordUri.js";
import { resolvePdsUrl } from "../util/pds.js";
import {
  publicRecords,
  type PublicRecordReader,
} from "../util/publicRecords.js";

/**
 * プロフィールの「使っているアプリ」（nagi_client PROFILE-13〜15）。
 *
 * 判定ワーカー（ingest/actorAppsWorker.ts）と中身を返す getProfileApps は、同じ読み方を使う。
 * 「使っている」と「見せられる中身がある」を別々に決めると、アイコンだけ出て開くと空になる。
 */

/** これより前にしか使っていないアプリは出さない。 */
export const APP_ACTIVE_MS = 90 * 24 * 60 * 60_000;
/** 端末の時計のずれとして許す幅。これより未来の日時は信じない（いつまでも「最近」に残るため）。 */
const FUTURE_SLACK_MS = 24 * 60 * 60_000;
const TEXT_LIMIT = 500;

const MEYASUAT = {
  origin: "https://meyasuat.suibari.com",
  answer: "com.suibari.meyasuat.answer",
  config: "com.suibari.meyasuat.config",
  question: "com.suibari.meyasuat.question",
} as const;
const ATTRPG = {
  origin: "https://attrpg.suibari.com",
  character: "com.suibari.attrpg.character",
  result: "com.suibari.attrpg.result",
} as const;

type Actor = { did: string; handle: string; pdsUrl: string };

const recentTime = (value: unknown, now: Date): number | undefined => {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  const age = now.getTime() - time;
  return age > APP_ACTIVE_MS || age < -FUTURE_SLACK_MS ? undefined : time;
};

const cleanText = (value: unknown): string => {
  if (typeof value !== "string") return "";
  const chars = [...value.trim()];
  return chars.length > TEXT_LIMIT
    ? `${chars.slice(0, TEXT_LIMIT).join("")}…`
    : chars.join("");
};

const blobPath = (did: string, blob: any): string | undefined => {
  const cid = blob?.ref?.$link;
  return typeof cid === "string"
    ? `/api/blob/${encodeURIComponent(did)}/${encodeURIComponent(cid)}`
    : undefined;
};

const ANSWER_CANDIDATES = 5;

/**
 * めやすあっとの、公開済みの最新の回答。
 *
 * 読むのは箱の持ち主の answer だけ。未回答の question は、公開 PDS に残っていても使わない。
 * 記名の質問は、めやすあっとの表示と同じく元の質問を確かめ、取り下げられた・回答後に書き換えられた・
 * 確かめられないものは飛ばす。subject と questionRef は質問した人を指すので、返す値に含めない。
 */
export async function readMeyasuat(
  actor: Actor,
  collections: readonly string[],
  now: Date,
  records: PublicRecordReader = publicRecords,
  resolvePds: (did: string) => Promise<URL> = resolvePdsUrl,
): Promise<MeyasuAppView | undefined> {
  // config が無いのは箱を閉じた人。質問箱へのリンクが行き止まりになるので出さない。
  if (
    !collections.includes(MEYASUAT.config) ||
    !collections.includes(MEYASUAT.answer)
  )
    return undefined;
  const candidates = (
    await records.list(actor.pdsUrl, actor.did, MEYASUAT.answer, 20)
  )
    .flatMap(({ value }) => {
      const time = recentTime(value.createdAt, now);
      const messageId = /^\/u\/[^/]+\/m\/([0-9a-fA-F-]{36})$/.exec(
        typeof value.url === "string" && URL.canParse(value.url)
          ? new URL(value.url).origin === MEYASUAT.origin
            ? new URL(value.url).pathname
            : ""
          : "",
      )?.[1];
      return time !== undefined && messageId
        ? [{ value, time, messageId }]
        : [];
    })
    .sort((a, b) => b.time - a.time)
    .slice(0, ANSWER_CANDIDATES);

  const questions = await Promise.all(
    candidates.map(async ({ value }) => {
      if (value.questionRef === undefined) return cleanText(value.question);
      try {
        const ref = parseRecordUri(value.questionRef?.uri);
        if (!ref || ref.collection !== MEYASUAT.question) return "";
        const live = await records.get(
          (await resolvePds(ref.did)).toString(),
          ref.did,
          ref.collection,
          ref.rkey,
        );
        if (!live || live.cid !== value.questionRef.cid) return "";
        return cleanText(live.value.text);
      } catch {
        return "";
      }
    }),
  );
  for (const [index, { value, time, messageId }] of candidates.entries()) {
    const question = questions[index];
    const answer = cleanText(value.answer);
    if (!question || !answer) continue;
    const boxUrl = `${MEYASUAT.origin}/u/${encodeURIComponent(actor.handle)}`;
    return {
      id: "meyasuat",
      boxUrl,
      url: `${boxUrl}/m/${messageId}`,
      question,
      answer,
      createdAt: new Date(time).toISOString(),
    };
  }
  return undefined;
}

/**
 * あっとTRPGの公開キャラと、そのキャラがいた最近の冒険の結果。
 *
 * 非公開キャラは space にあって公開 PDS には出ないが、連れて行った冒険の結果は公開レコードとして
 * 残る。本人の公開キャラがいない結果は、非公開キャラで遊んだことが分かってしまうので使わない。
 */
export async function readAttrpg(
  actor: Actor,
  collections: readonly string[],
  now: Date,
  records: PublicRecordReader = publicRecords,
): Promise<{ view: AttrpgAppView; lastUsed: string } | undefined> {
  if (!collections.includes(ATTRPG.character)) return undefined;
  const [characterRecords, resultRecords] = await Promise.all([
    records.list(actor.pdsUrl, actor.did, ATTRPG.character, 100),
    collections.includes(ATTRPG.result)
      ? records.list(actor.pdsUrl, actor.did, ATTRPG.result, 50)
      : [],
  ]);
  const characters = new Map(
    characterRecords.flatMap(({ uri, value }) => {
      const name = cleanText(value.name);
      const ref = parseRecordUri(uri);
      if (!name || !ref || typeof value.job !== "string") return [];
      return [
        [
          uri,
          {
            time: Math.max(
              recentTime(value.updatedAt, now) ?? 0,
              recentTime(value.createdAt, now) ?? 0,
            ),
            view: {
              name,
              job: value.job.slice(0, 32),
              ...(blobPath(actor.did, value.avatar)
                ? { avatar: blobPath(actor.did, value.avatar) }
                : {}),
              url: `${ATTRPG.origin}/c/${actor.did}/${encodeURIComponent(ref.rkey)}`,
            },
          },
        ] as const,
      ];
    }),
  );
  if (!characters.size) return undefined;

  const latestResult = resultRecords
    .flatMap(({ value }) => {
      const time = recentTime(value.createdAt, now);
      const outcome = value.result;
      if (time === undefined || (outcome !== "clear" && outcome !== "gameover"))
        return [];
      const members: any[] = Array.isArray(value[outcome]) ? value[outcome] : [];
      const own = members.find((member) => characters.has(member?.uri));
      return own
        ? [{ time, outcome, uri: own.uri as string, intro: cleanText(value.intro) }]
        : [];
    })
    .sort((a, b) => b.time - a.time)[0] as
    | { time: number; outcome: "clear" | "gameover"; uri: string; intro: string }
    | undefined;
  const latestCharacter = [...characters.values()].sort(
    (a, b) => b.time - a.time,
  )[0];
  const lastUsed = Math.max(latestResult?.time ?? 0, latestCharacter.time);
  if (!lastUsed) return undefined;
  return {
    lastUsed: new Date(lastUsed).toISOString(),
    view: {
      id: "attrpg",
      character: (latestResult
        ? characters.get(latestResult.uri)!
        : latestCharacter
      ).view,
      ...(latestResult
        ? {
            result: {
              outcome: latestResult.outcome,
              ...(latestResult.intro ? { intro: latestResult.intro } : {}),
              createdAt: new Date(latestResult.time).toISOString(),
            },
          }
        : {}),
    },
  };
}

/**
 * Nagi に公開した最新の3行日記。shareToNagi が true の日記だけが posts に入っている（trilinesCommit）。
 * 閲覧者を見ない口なので、だれに見せてもよいもの（判定済みでラベルが無く、運営が隠していない）に限る。
 */
export function selectLatestDiary(did: string, now: Date) {
  const since = new Date(now.getTime() - APP_ACTIVE_MS);
  return db
    .select({
      uri: nagiPosts.uri,
      createdAt: nagiPosts.recordCreatedAt,
      record: nagiPosts.recordJson,
      images: nagiPosts.embedImages,
    })
    .from(nagiPosts)
    .where(
      and(
        eq(nagiPosts.did, did),
        like(nagiPosts.uri, `at://${did}/${TRILINES.diary}/%`),
        isNull(nagiPosts.deletedAt),
        eq(nagiPosts.kossori, false),
        gte(nagiPosts.recordCreatedAt, since),
        // 未来の日付を書いた日記が、いつまでも「最近」に残らないようにする。
        gte(nagiPosts.indexedAt, since),
        isNotNull(nagiPosts.moderationVersion),
        sql`cardinality(${nagiPosts.moderationLabels}) = 0`,
        sql`cardinality(${nagiPosts.selfLabels}) = 0`,
        operatorVisibility(),
      ),
    )
    .orderBy(desc(nagiPosts.recordCreatedAt), desc(nagiPosts.uri))
    .limit(1);
}

async function readTrilines(
  did: string,
  now: Date,
): Promise<TrilinesAppView | undefined> {
  const [row] = await selectLatestDiary(did, now);
  const lines = row && trilinesView(row.uri, row.record).trilines?.lines;
  if (!lines?.length) return undefined;
  const images = Array.isArray(row.images) ? (row.images as any[]) : [];
  return {
    id: "trilinesat",
    uri: row.uri,
    createdAt: row.createdAt.toISOString(),
    lines: lines.map(({ text, imageIndex }) => {
      const image = imageIndex === undefined ? undefined : images[imageIndex];
      const url = blobPath(did, image?.image);
      return {
        text,
        ...(url ? { image: { url, alt: String(image.alt ?? "") } } : {}),
      };
    }),
  };
}

const loadState = async (did: string) =>
  (
    await db
      .select({ hidden: nagiActorApps.hidden, lastUsed: nagiActorApps.lastUsed })
      .from(nagiActorApps)
      .where(eq(nagiActorApps.did, did))
      .limit(1)
  )[0];

/** getProfile の apps。PDS は読まず、保存済みの判定と取り込み済みの日記だけで決める。 */
export async function getActiveApps(
  did: string,
  now: Date = new Date(),
): Promise<ProfileAppId[]> {
  const [state, [diary]] = await Promise.all([
    loadState(did),
    selectLatestDiary(did, now),
  ]);
  if (state?.hidden) return [];
  return PROFILE_APP_IDS.filter((id) =>
    id === "trilinesat"
      ? !!diary
      : recentTime(state?.lastUsed?.[id], now) !== undefined,
  );
}

/** PDS を読んで、アプリごとの「最後に使った日時」を出す。読めなければ投げる。 */
export async function detectApps(
  actor: Actor,
  now: Date = new Date(),
  records: PublicRecordReader = publicRecords,
  resolvePds: (did: string) => Promise<URL> = resolvePdsUrl,
): Promise<Record<string, string>> {
  const collections = await records.collections(actor.pdsUrl, actor.did);
  const [meyasuat, attrpg] = await Promise.all([
    readMeyasuat(actor, collections, now, records, resolvePds),
    readAttrpg(actor, collections, now, records),
  ]);
  return {
    ...(meyasuat ? { meyasuat: meyasuat.createdAt } : {}),
    ...(attrpg ? { attrpg: attrpg.lastUsed } : {}),
  };
}

const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 500;
type External = { meyasuat?: MeyasuAppView; attrpg?: AttrpgAppView };
const cache = new Map<string, { expiresAt: number; value: Promise<External> }>();

async function readExternal(did: string, now: Date): Promise<External> {
  const [actor] = await db
    .select({
      did: nagiActors.did,
      handle: nagiActors.handle,
      pdsUrl: nagiActors.pdsUrl,
    })
    .from(nagiActors)
    .where(and(eq(nagiActors.did, did), eq(nagiActors.status, "active")))
    .limit(1);
  if (!actor) return {};
  const collections = await publicRecords.collections(actor.pdsUrl, did);
  // 片方の失敗で、もう片方まで消さない。
  const [meyasuat, attrpg] = await Promise.all([
    readMeyasuat(actor, collections, now).catch(() => undefined),
    readAttrpg(actor, collections, now).catch(() => undefined),
  ]);
  return { meyasuat, attrpg: attrpg?.view };
}

/** 短いキャッシュと同時要求の共有で、プロフィールを開くたびに相手の PDS を読むのを防ぐ。 */
function cachedExternal(did: string, now: Date): Promise<External> {
  const cached = cache.get(did);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  cache.delete(did);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  // PDS を読めないのは補助表示が欠けるだけなので、空として扱う。
  const value = readExternal(did, now).catch(() => ({}));
  cache.set(did, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}

/** getProfileApps の中身。getActiveApps が挙げたアプリに限る。 */
export async function getProfileApps(
  did: string,
  now: Date = new Date(),
): Promise<ProfileAppView[]> {
  const active = await getActiveApps(did, now);
  if (!active.length) return [];
  const [trilinesat, external] = await Promise.all([
    active.includes("trilinesat") ? readTrilines(did, now) : undefined,
    active.some((id) => id !== "trilinesat") ? cachedExternal(did, now) : {},
  ]);
  const views = { trilinesat, ...external };
  return active.flatMap((id) => views[id] ?? []);
}

export async function getShowProfileApps(did: string): Promise<boolean> {
  return !(await loadState(did))?.hidden;
}

export async function putShowProfileApps(did: string, show: boolean) {
  await db
    .insert(nagiActorApps)
    .values({ did, hidden: !show })
    .onConflictDoUpdate({
      target: nagiActorApps.did,
      set: { hidden: !show },
    });
}
