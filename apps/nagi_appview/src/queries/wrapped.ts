import {
  buildWrappedStats,
  db,
  isActivityAnalysisPaused,
  loadWrappedMaterial,
  nagiActors,
  nagiProfiles,
  nagiWrappedResults,
} from "@bsky-affirmative-bot/database";
import { NAGI, type ActorView, type WrappedPersonView, type WrappedView } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  WRAPPED_MIN_YEAR,
  isWrappedSnapshotTaken,
  wrappedWeight,
  displayEmoji,
  wrappedYear,
  type WrappedBuzzword,
  type WrappedStats,
} from "@bsky-affirmative-bot/shared-configs";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { seasonPreviewYear } from "../services/seasonPreview.js";
import { fetchWrappedPreviewGeneration } from "../services/wrappedPreviewGeneration.js";
import { loadMutes } from "./mutes.js";
import { getBotActor } from "./timeline.js";

/** 受け付けるふりかえりの年。省略は直近（1月は前年）。 */
export function parseWrappedYear(value: unknown, now = new Date()): number {
  const latest = wrappedYear(now);
  if (value === undefined || value === "") return latest;
  const year = Number(value);
  if (!Number.isInteger(year) || year < WRAPPED_MIN_YEAR || year > latest)
    throw new ApiError(400, "invalid_request", "Invalid year");
  return year;
}

/** SEASON-17: actors の行があり active なアカウントだけを公開する。 */
async function isActiveActor(did: string): Promise<boolean> {
  const [row] = await db
    .select({ status: nagiActors.status })
    .from(nagiActors)
    .where(eq(nagiActors.did, did))
    .limit(1);
  return row?.status === "active";
}

async function loadActor(did: string): Promise<ActorView> {
  const [row] = await db
    .select({ handle: nagiActors.handle, displayName: nagiProfiles.displayName, avatarCid: nagiProfiles.avatarCid })
    .from(nagiActors)
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
    .where(eq(nagiActors.did, did))
    .limit(1);
  return {
    did,
    handle: row?.handle ?? did,
    ...(row?.displayName ? { displayName: row.displayName } : {}),
    ...(row?.avatarCid ? { avatar: `/api/blob/${encodeURIComponent(did)}/${row.avatarCid}` } : {}),
  };
}

function avatarUrl(did: string, cid: string | null | undefined): string | undefined {
  return cid ? `/api/blob/${encodeURIComponent(did)}/${cid}` : undefined;
}

/**
 * よく関わった人（SEASON-05・13）。順位と回数は固定した集計のまま、名前とアバターは今のものを使う。
 * 閲覧者がミュートした相手と、もう使われていないアカウントは除き、補充はしない。
 */
async function loadWrappedPeople(
  people: Array<{ did: string; count: number }>,
  viewerDid: string,
): Promise<WrappedPersonView[]> {
  if (!people.length) return [];
  const [rows, mutes] = await Promise.all([
    db
      .select({
        did: nagiActors.did,
        handle: nagiActors.handle,
        status: nagiActors.status,
        displayName: nagiProfiles.displayName,
        avatarCid: nagiProfiles.avatarCid,
      })
      .from(nagiActors)
      .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
      .where(inArray(nagiActors.did, people.map((p) => p.did))),
    loadMutes(viewerDid),
  ]);
  const actors = new Map(rows.filter((r) => r.status === "active").map((r) => [r.did, r]));
  const visible = people.filter((p) => actors.has(p.did) && !mutes.actors.includes(p.did));
  const max = Math.max(0, ...visible.map((p) => p.count));
  return visible.map(({ did, count }) => {
    const row = actors.get(did)!;
    const avatar = avatarUrl(did, row.avatarCid);
    return {
      actor: {
        did,
        handle: row.handle ?? did,
        ...(row.displayName ? { displayName: row.displayName } : {}),
        ...(avatar ? { avatar } : {}),
        ...(did === config.botDid ? { isBot: true } : {}),
      },
      weight: wrappedWeight(count, max),
      count,
    };
  });
}

/**
 * 代表ポストの AT-URI として出してよい形か。本人の Nagi の投稿（at://<本人の DID>/com.suibari.nagi.post/<rkey>）だけ。
 * 材料は本人の公開投稿なので、それ以外の形は壊れた保存値として落とす。
 */
function isOwnPostUri(value: unknown, did: string): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return (
    value.startsWith("at://") &&
    parts.length === 5 &&
    parts[2] === did &&
    parts[3] === NAGI.post &&
    /^[A-Za-z0-9._:~-]{1,512}$/.test(parts[4])
  );
}

/**
 * 保存した流行語大賞のうち、形の正しいものだけ。postUri は本人の投稿の AT-URI のときだけ付け、
 * 無い（代表ポストを持つ前の結果）・形の正しくないものは落として言葉と一言だけを返す。
 */
function toBuzzwords(value: unknown, did: string): WrappedBuzzword[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { term, comment, postUri } = (item ?? {}) as Partial<Record<keyof WrappedBuzzword, unknown>>;
    if (typeof term !== "string" || !term || typeof comment !== "string" || !comment) return [];
    return [{ term, comment, ...(isOwnPostUri(postUri, did) ? { postUri } : {}) }];
  });
}

/**
 * 保存した集計を応答の形にする（SEASON-05）。
 * 気分（週ごと）と時間帯ごとの件数、絵文字の回数、よく関わった人は本人にだけ返す。
 * シェア向けには、絵文字の大きさの段階（weight）だけを返す。
 * 流行語大賞（SEASON-25）は本人にもシェア向けにも同じものを返し、回数は誰にも返さない。
 * 頻度だけの言葉の順位（stats.words）は総評の材料にだけ使い、応答には載せない。
 */
export function toWrappedView(input: {
  year: number;
  actor: ActorView;
  owner: boolean;
  row?: {
    state: string;
    stats: unknown;
    review: string | null;
    reviewLang: string | null;
    sharedAt: Date | null;
    buzzwords?: unknown;
  };
  /** 本人向けのよく関わった人。本人以外の応答には渡さない。 */
  people?: WrappedPersonView[];
  /** 流行語大賞の一言に添える botたんのアバター（SEASON-25）。 */
  botActor?: ActorView;
}): WrappedView {
  const { row, owner } = input;
  const shared = !!row?.sharedAt;
  if (row?.state === "empty") return { year: input.year, actor: input.actor, status: "empty", shared: false };
  if (!row || (row.state !== "ready" && row.state !== "failed"))
    return { year: input.year, actor: input.actor, status: "preparing", shared };
  const stats = row.stats as WrappedStats;
  const buzzwords = toBuzzwords(row.buzzwords, input.actor.did);
  const maxEmoji = Math.max(0, ...stats.emojis.map((e) => e.count));
  return {
    year: input.year,
    actor: input.actor,
    status: "ready",
    shared,
    from: stats.from,
    to: stats.to,
    ...(owner
      ? {
          weeks: stats.weeks.map(({ start, median, q1, q3 }) =>
            median === undefined ? { start } : { start, median, q1, q3 },
          ),
          hours: stats.hours,
          ...(stats.weekdays ? { weekdays: stats.weekdays } : {}),
          ...(input.people?.length ? { people: input.people } : {}),
        }
      : {}),
    ...(buzzwords.length ? { buzzwords, ...(input.botActor ? { botActor: input.botActor } : {}) } : {}),
    emojis: stats.emojis.map(({ emoji, emojiUri, count }) => ({
      emoji: emojiUri ? emoji : displayEmoji(emoji),
      ...(emojiUri ? { emojiUri } : {}),
      weight: wrappedWeight(count, maxEmoji),
      ...(owner ? { count } : {}),
    })),
    ...(row.review ? { review: row.review } : {}),
    ...(row.reviewLang === "ja" || row.reviewLang === "en" ? { reviewLang: row.reviewLang } : {}),
  };
}

/**
 * ふりかえり。本人には回数込みで返し、本人以外にはシェアしている間だけ回数を除いて返す
 * （SEASON-07）。シェアしていなければ、結果が有るかどうかも漏らさず NotFound にする。
 */
export async function getWrapped(input: {
  did: string;
  year: number;
  viewerDid?: string;
  now?: Date;
  /** 運営者の公開前プレビュー（services/seasonPreview.ts）。運営者本人・公開前でなければ無視する。 */
  preview?: boolean;
  /** プレビューの総評・流行語大賞を作り直す。プレビューとして扱えるときだけ効く。 */
  refresh?: boolean;
}): Promise<WrappedView> {
  const owner = input.viewerDid === input.did;
  // ふりかえりはアクティビティ解析の一部（#407）。止めているあいだは本人にもシェア先にも出さない。
  // シェアの状態は消さないので、再開するとシェアしていた分はまた見える。
  if (await isActivityAnalysisPaused(input.did))
    throw new ApiError(404, "not_found", "Wrapped not found");
  // プレビューは本人の分だけ。他人の did を指定したときは通常の経路（シェアしていなければ 404）。
  const previewYear = owner
    ? seasonPreviewYear("wrapped", {
        preview: !!input.preview,
        viewerDid: input.viewerDid,
        year: input.year,
        ...(input.now ? { now: input.now } : {}),
      })
    : undefined;
  if (previewYear !== undefined) return getWrappedPreview(input.did, previewYear, !!input.refresh);
  const [row] = await db
    .select()
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, input.did), eq(nagiWrappedResults.year, input.year)))
    .limit(1);
  // 使えないアカウントは、シェアしていないときと同じく有無も伝えない（SEASON-17）。
  if (!owner && (!row?.sharedAt || !(await isActiveActor(input.did))))
    throw new ApiError(404, "not_found", "Wrapped not found");
  if (owner && !isWrappedSnapshotTaken(input.year, input.now ?? new Date()))
    throw new ApiError(404, "not_found", "Wrapped not found");
  const stats = row?.stats as WrappedStats | undefined;
  const people =
    owner && row?.state !== "empty" && stats?.people?.length
      ? await loadWrappedPeople(stats.people, input.did)
      : undefined;
  const hasBuzzwords = Array.isArray(row?.buzzwords) && row.buzzwords.length > 0;
  const [actor, botActor] = await Promise.all([
    loadActor(input.did),
    hasBuzzwords ? getBotActor() : Promise.resolve(undefined),
  ]);
  return toWrappedView({ year: input.year, actor, owner, row, people, botActor });
}

/**
 * 運営者の公開前プレビュー（docs/seasonal-preview.md）。AppView は何も書かない。
 *
 * 結果の行があればそれを使う（公開後に出るものと同じ）。まだ無ければ、本番の生成と同じ材料の読み取り
 * （loadWrappedMaterial：こっそり・止めていた期間・削除済み・AppView だけの投稿を除く）と集計
 * （buildWrappedStats）でその場で数えて、すぐ返す。
 *
 * 総評と流行語大賞は nagi_bot_server が本番と同じ生成で仮に書き、そのプロセスのメモリにだけ置く
 * （wrappedPreviewCache.ts）。ここでは状態を聞いて `previewGeneration` に載せるだけで、生成を待たない。
 * 書けるまで・書けなかったときは、総評が書けなかったとき（failed）と同じ「集計だけの ready」にして、
 * クライアントの表示が「まとめているところ」に落ちないようにする。
 */
async function getWrappedPreview(did: string, year: number, refresh: boolean): Promise<WrappedView> {
  const [stored] = await db
    .select()
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)))
    .limit(1);
  let row: NonNullable<Parameters<typeof toWrappedView>[0]["row"]>;
  let generation: Awaited<ReturnType<typeof fetchWrappedPreviewGeneration>> | undefined;
  if (stored && (stored.state === "ready" || stored.state === "failed" || stored.state === "empty")) {
    row = { ...stored, sharedAt: null };
  } else {
    const stats = buildWrappedStats(await loadWrappedMaterial(did, year), year, did);
    generation = stats.postCount ? await fetchWrappedPreviewGeneration({ did, year, refresh }) : undefined;
    row = {
      state: stats.postCount ? "failed" : "empty",
      stats,
      review: generation?.review ?? null,
      reviewLang: generation?.review ? (generation.reviewLang ?? null) : null,
      sharedAt: null,
      buzzwords: generation?.buzzwords ?? null,
    };
  }
  const stats = row.stats as WrappedStats;
  const people = row.state !== "empty" && stats.people?.length ? await loadWrappedPeople(stats.people, did) : undefined;
  const hasBuzzwords = Array.isArray(row.buzzwords) && row.buzzwords.length > 0;
  const [actor, botActor] = await Promise.all([
    loadActor(did),
    hasBuzzwords ? getBotActor() : Promise.resolve(undefined),
  ]);
  return {
    ...toWrappedView({ year, actor, owner: true, row, people, botActor }),
    preview: true,
    ...(generation
      ? {
          previewGeneration: {
            state: generation.state,
            ...(generation.generatedAt ? { generatedAt: generation.generatedAt } : {}),
          },
        }
      : {}),
  };
}

/** シェアする・取り消す。結果ができていないうちはシェアできない。 */
export async function putWrappedShare(did: string, year: number, shared: boolean) {
  // 止めているあいだに新しくシェアしない。取り消し（shared=false）は受け付ける。
  if (shared && (await isActivityAnalysisPaused(did)))
    throw new ApiError(409, "activity_analysis_paused", "Activity analysis is paused");
  const [row] = await db
    .select({ state: nagiWrappedResults.state })
    .from(nagiWrappedResults)
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)))
    .limit(1);
  if (!row || (row.state !== "ready" && row.state !== "failed"))
    throw new ApiError(404, "not_found", "Wrapped not ready");
  await db
    .update(nagiWrappedResults)
    .set({ sharedAt: shared ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(nagiWrappedResults.did, did), eq(nagiWrappedResults.year, year)));
  return { shared };
}

/** プロフィールのボタン用。シェアしている最新の年。 */
export async function getSharedWrappedYear(did: string): Promise<number | undefined> {
  const [row] = await db
    .select({ year: nagiWrappedResults.year })
    .from(nagiWrappedResults)
    .where(
      and(
        eq(nagiWrappedResults.did, did),
        isNotNull(nagiWrappedResults.sharedAt),
        inArray(nagiWrappedResults.state, ["ready", "failed"]),
      ),
    )
    .orderBy(desc(nagiWrappedResults.year))
    .limit(1);
  if (!row || !(await isActiveActor(did))) return undefined;
  return row.year;
}

/** 未読の点用。本人の直近のふりかえりができていればその年。 */
export async function getWrappedReadyYear(did: string, now = new Date()): Promise<number | undefined> {
  const year = wrappedYear(now);
  if (!isWrappedSnapshotTaken(year, now)) return undefined;
  const [row] = await db
    .select({ year: nagiWrappedResults.year })
    .from(nagiWrappedResults)
    .where(
      and(
        eq(nagiWrappedResults.did, did),
        eq(nagiWrappedResults.year, year),
        inArray(nagiWrappedResults.state, ["ready", "failed"]),
      ),
    )
    .limit(1);
  return row?.year;
}
