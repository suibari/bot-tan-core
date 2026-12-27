import { db, nagiActors, nagiOmikujiDraws, nagiProfiles } from "@bsky-affirmative-bot/database";
import type {
  ActorView,
  OmikujiBoardView,
  OmikujiMineView,
  OmikujiPaperView,
  OmikujiView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  OMIKUJI_KNOTS_PER_ROW,
  OMIKUJI_MIN_YEAR,
  isOmikujiDrawSeason,
  omikujiItemByKey,
  omikujiRowCount,
  omikujiYear,
  pickOmikuji,
} from "@bsky-affirmative-bot/shared-configs";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { ApiError } from "../middleware/errors.js";
import { seasonPreviewYear } from "../services/seasonPreview.js";
import { loadMutes } from "./mutes.js";
import type { DbLike } from "./zenkatsu.js";

type DrawRow = typeof nagiOmikujiDraws.$inferSelect;

export function parseOmikujiYear(value: unknown, now = new Date()): number {
  const latest = omikujiYear(now);
  if (value === undefined || value === "") return latest;
  const year = Number(value);
  if (!Number.isInteger(year) || year < OMIKUJI_MIN_YEAR || year > latest)
    throw new ApiError(400, "invalid_request", "Invalid year");
  return year;
}

export function toPaper(row: DrawRow): OmikujiPaperView {
  const lines = Array.isArray(row.itemComments)
    ? (row.itemComments as Array<{ key?: unknown; ja?: unknown; en?: unknown }>)
    : [];
  return {
    year: row.year,
    title: row.title,
    items: row.items.flatMap((key) => {
      const item = omikujiItemByKey(key);
      if (!item) return [];
      const line = lines.find((l) => l.key === key);
      return [
        {
          key,
          labelJa: item.labelJa,
          labelEn: item.labelEn,
          ...(typeof line?.ja === "string" ? { commentJa: line.ja } : {}),
          ...(typeof line?.en === "string" ? { commentEn: line.en } : {}),
        },
      ];
    }),
    ...(row.commentJa ? { commentJa: row.commentJa } : {}),
    ...(row.commentEn ? { commentEn: row.commentEn } : {}),
    commentStatus:
      row.commentState === "ready" ? "ready" : row.commentState === "failed" ? "failed" : "writing",
  };
}

const toMine = (row: DrawRow): OmikujiMineView => ({
  paper: toPaper(row),
  ...(row.slot !== null ? { slot: row.slot } : {}),
  recordSaved: row.recordUri !== null,
  ...(row.tiedAt !== null && row.slot === null ? { removed: true } : {}),
});

const avatarUrl = (did: string, cid: string | null) =>
  cid ? `/api/blob/${encodeURIComponent(did)}/${cid}` : undefined;

function actorOf(row: { did: string; handle: string | null; displayName: string | null; avatarCid: string | null }): ActorView {
  const avatar = avatarUrl(row.did, row.avatarCid);
  return {
    did: row.did,
    handle: row.handle ?? row.did,
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(avatar ? { avatar } : {}),
  };
}

/** 紐の上の結ばれたおみくじ（SEASON-11）。ミュートした相手は名前を伏せる。 */
export async function getOmikujiBoard(year: number, viewerDid?: string, now = new Date()): Promise<OmikujiBoardView> {
  const rows = await db
    .select({
      did: nagiOmikujiDraws.did,
      slot: nagiOmikujiDraws.slot,
      recordUri: nagiOmikujiDraws.recordUri,
      handle: nagiActors.handle,
      status: nagiActors.status,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
    })
    .from(nagiOmikujiDraws)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiOmikujiDraws.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiOmikujiDraws.did))
    .where(and(eq(nagiOmikujiDraws.year, year), isNotNull(nagiOmikujiDraws.slot)))
    .orderBy(asc(nagiOmikujiDraws.slot));
  const { actors: muted } = await loadMutes(viewerDid);
  const knots = rows
    .filter((row) => row.recordUri !== null)
    .map((row) =>
      muted.includes(row.did)
        ? { slot: row.slot!, muted: true }
        : row.status !== "active"
          ? // SEASON-17: 使えないアカウントは紐から外さず、名前を伏せた紙にする。
            { slot: row.slot!, unavailable: true }
          : { slot: row.slot!, actor: actorOf(row) },
    );
  const reservedSlots = rows.filter((row) => row.recordUri === null).map((row) => row.slot!);
  let mine: OmikujiMineView | undefined;
  if (viewerDid) {
    const [row] = await db
      .select()
      .from(nagiOmikujiDraws)
      .where(and(eq(nagiOmikujiDraws.did, viewerDid), eq(nagiOmikujiDraws.year, year)))
      .limit(1);
    if (row) mine = toMine(row);
  }
  return {
    year,
    rows: omikujiRowCount(rows.length),
    knotsPerRow: OMIKUJI_KNOTS_PER_ROW,
    drawOpen: year === omikujiYear(now) && isOmikujiDrawSeason(now),
    knots,
    reservedSlots: viewerDid ? reservedSlots.filter((slot) => slot !== mine?.slot) : reservedSlots,
    ...(mine ? { mine } : {}),
  };
}

/** プレビューのダミーの結び目を置く場所（最初の3段に散らす）。 */
const PREVIEW_DUMMY_SLOTS = [0, 2, 3, 5, 8, 9, 11, 14, 17, 18, 20, 22];

/** 毎回同じダミーになるよう、場所ごとに決まる乱数（mulberry32）。 */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function dummyPaper(year: number, seed: number): OmikujiPaperView {
  const picked = pickOmikuji(seededRandom(year * 1000 + seed));
  return {
    year,
    title: picked.title,
    items: picked.items.flatMap((key) => {
      const item = omikujiItemByKey(key);
      return item ? [{ key, labelJa: item.labelJa, labelEn: item.labelEn }] : [];
    }),
    commentJa: "（プレビュー用のダミーのおみくじです）",
    commentEn: "(A dummy fortune for preview)",
    commentStatus: "ready",
  };
}

/**
 * 運営者の公開前プレビューの紐（docs/seasonal-preview.md）。読み取りだけで、draw の行も控えも作らない。
 * その年の実際の紐（公開前なので普通は空）に、ダミーの結び目と「引いたら出る紙」の見本を重ねて返す。
 * mine は返さない（クライアントが控えの書き込みや結ぶ操作へ進まないように）。drawOpen は常に false。
 */
export async function getOmikujiPreviewBoard(year: number, viewerDid: string, now = new Date()): Promise<OmikujiBoardView> {
  const board = await getOmikujiBoard(year, viewerDid, now);
  const taken = new Set([...board.knots.map((k) => k.slot), ...board.reservedSlots, ...(board.mine?.slot !== undefined ? [board.mine.slot] : [])]);
  const dummies = PREVIEW_DUMMY_SLOTS.filter((slot) => !taken.has(slot)).map((slot) => ({
    slot,
    dummy: true,
    paper: dummyPaper(year, slot),
  }));
  const { mine: _mine, ...rest } = board;
  return {
    ...rest,
    rows: Math.max(board.rows, omikujiRowCount(taken.size + dummies.length)),
    drawOpen: false,
    knots: [...board.knots, ...dummies].sort((a, b) => a.slot - b.slot),
    preview: true,
    previewPaper: dummyPaper(year, 999),
  };
}

/**
 * getOmikujiBoard の入口。preview を指定した運営者が公開前に見ているときだけプレビューの紐を返し、
 * それ以外（運営者以外・ゲスト・公開後・別の年の指定）は preview を無視して通常の経路と同じにする。
 * まだ始まっていない年を開くのはプレビューだけで、通常の経路（parseOmikujiYear）は未来の年を誰にも開かない。
 * プレビューの応答は閲覧者つき（認証済み）なので、route は private, no-store で返す。
 */
export async function getOmikujiBoardForRequest(input: {
  year: unknown;
  preview: boolean;
  viewerDid?: string;
  now?: Date;
}): Promise<OmikujiBoardView> {
  const now = input.now ?? new Date();
  const requested = typeof input.year === "string" && input.year !== "" ? Number(input.year) : undefined;
  const previewYear = seasonPreviewYear("hatsunagi", {
    preview: input.preview,
    viewerDid: input.viewerDid,
    now,
    ...(requested !== undefined ? { year: requested } : {}),
  });
  if (previewYear !== undefined && input.viewerDid) return getOmikujiPreviewBoard(previewYear, input.viewerDid, now);
  return getOmikujiBoard(parseOmikujiYear(input.year, now), input.viewerDid, now);
}

/** 1枚。レコードを消したもの・まだ並んでいないものは NotFound（SEASON-12）。 */
export async function getOmikuji(
  did: string,
  year: number,
  viewerDid?: string,
): Promise<OmikujiView | { muted: true } | { unavailable: true }> {
  const [row] = await db
    .select({
      draw: nagiOmikujiDraws,
      handle: nagiActors.handle,
      status: nagiActors.status,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
    })
    .from(nagiOmikujiDraws)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiOmikujiDraws.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiOmikujiDraws.did))
    .where(and(eq(nagiOmikujiDraws.did, did), eq(nagiOmikujiDraws.year, year)))
    .limit(1);
  if (!row || row.draw.recordUri === null || row.draw.slot === null)
    throw new ApiError(404, "not_found", "Omikuji not found");
  if (viewerDid && viewerDid !== did) {
    const { actors: muted } = await loadMutes(viewerDid);
    if (muted.includes(did)) return { muted: true };
  }
  if (row.status !== "active") return { unavailable: true };
  return {
    ...toPaper(row.draw),
    actor: actorOf({ did, handle: row.handle, displayName: row.displayName, avatarCid: row.avatarCid }),
    slot: row.draw.slot,
    tiedAt: (row.draw.tiedAt ?? row.draw.drawnAt).toISOString(),
  };
}

const closed = () => new ApiError(403, "Closed", "Omikuji is closed");

/** 引く。期間中1人1回で、引いていれば同じ結果を返す（SEASON-09）。 */
export async function drawOmikuji(
  did: string,
  now = new Date(),
  random: () => number = Math.random,
): Promise<{ mine: OmikujiMineView; created: boolean }> {
  const year = omikujiYear(now);
  const existing = await db
    .select()
    .from(nagiOmikujiDraws)
    .where(and(eq(nagiOmikujiDraws.did, did), eq(nagiOmikujiDraws.year, year)))
    .limit(1);
  if (existing[0]) return { mine: toMine(existing[0]), created: false };
  if (!isOmikujiDrawSeason(now)) throw closed();
  const picked = pickOmikuji(random);
  const inserted = await db
    .insert(nagiOmikujiDraws)
    .values({ did, year, title: picked.title, items: picked.items, drawnAt: now, updatedAt: now })
    .onConflictDoNothing()
    .returning();
  if (inserted[0]) return { mine: toMine(inserted[0]), created: true };
  // 同時に2回押された。先に入ったほうを返す。
  const [row] = await db
    .select()
    .from(nagiOmikujiDraws)
    .where(and(eq(nagiOmikujiDraws.did, did), eq(nagiOmikujiDraws.year, year)))
    .limit(1);
  return { mine: toMine(row!), created: false };
}

/** 結ぶ場所を取る。先着で、取られていれば SlotTaken。結んだら変えられない。 */
export async function tieOmikuji(did: string, slot: number, now = new Date()): Promise<OmikujiMineView> {
  const year = omikujiYear(now);
  if (!isOmikujiDrawSeason(now)) throw closed();
  return db.transaction(async (tx) => {
    // 段の数を決めるための数え上げと割り当てを直列にする。
    // 年ごとの advisory lock。ほかの年・ほかの機能とは鍵がぶつからない。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('nagi_omikuji_tie'), ${year}::int)`);
    const [row] = await tx
      .select()
      .from(nagiOmikujiDraws)
      .where(and(eq(nagiOmikujiDraws.did, did), eq(nagiOmikujiDraws.year, year)))
      .limit(1);
    if (!row) throw new ApiError(409, "NotDrawn", "Draw first");
    if (row.slot !== null) {
      if (row.slot === slot) return toMine(row);
      throw new ApiError(409, "AlreadyTied", "Already tied");
    }
    // 結んだあと本人が控えを消した。結び直しはできない（SEASON-09）。
    if (row.tiedAt !== null) throw new ApiError(409, "AlreadyTied", "Already tied");
    const occupied = await tx
      .select({ slot: nagiOmikujiDraws.slot })
      .from(nagiOmikujiDraws)
      .where(and(eq(nagiOmikujiDraws.year, year), isNotNull(nagiOmikujiDraws.slot)));
    const limit = omikujiRowCount(occupied.length) * OMIKUJI_KNOTS_PER_ROW;
    if (!Number.isInteger(slot) || slot < 0 || slot >= limit)
      throw new ApiError(400, "invalid_request", "Invalid slot");
    if (occupied.some((o) => o.slot === slot)) throw new ApiError(409, "SlotTaken", "Slot taken");
    const [updated] = await tx
      .update(nagiOmikujiDraws)
      .set({ slot, tiedAt: now, updatedAt: now })
      .where(and(eq(nagiOmikujiDraws.did, did), eq(nagiOmikujiDraws.year, year), isNull(nagiOmikujiDraws.slot)))
      .returning();
    return toMine(updated!);
  });
}

/**
 * 本人の repo の控えを取り込む。AppView が割り当てた年と場所に一致するものだけを索引する
 * （cardGet と同じく権威ではない）。
 *
 * レコードには紙の写し（title / items / comment*、#439）が載るが、ここでは年と結び目しか読まない。
 * 写しが AppView の紙と食い違っても（本人が書き換えた・解説がまだ無い）弾かず、盤面と紙は
 * omikuji_draws のまま。解説を後から足す更新（同じ rkey の putRecord）は uri が同じなので、
 * cid が変わるだけで結び目はそのまま。
 */
export async function indexOmikujiRecord(
  tx: DbLike,
  input: { uri: string; cid: string; did: string; rkey: string; record: { year: number; slot: number } },
): Promise<{ indexed: boolean; reason?: string }> {
  if (input.rkey !== String(input.record.year)) return { indexed: false, reason: "rkey_mismatch" };
  const [row] = await tx
    .select({ slot: nagiOmikujiDraws.slot })
    .from(nagiOmikujiDraws)
    .where(and(eq(nagiOmikujiDraws.did, input.did), eq(nagiOmikujiDraws.year, input.record.year)))
    .limit(1);
  if (!row) return { indexed: false, reason: "no_such_draw" };
  if (row.slot === null || row.slot !== input.record.slot) return { indexed: false, reason: "slot_mismatch" };
  await tx
    .update(nagiOmikujiDraws)
    .set({ recordUri: input.uri, recordCid: input.cid, updatedAt: new Date() })
    .where(and(eq(nagiOmikujiDraws.did, input.did), eq(nagiOmikujiDraws.year, input.record.year)));
  return { indexed: true };
}

/**
 * 控えが消された。紐から外し、結び目を空ける。引いた記録は残すので、もう一度は引けない。
 */
export async function removeOmikujiRecord(tx: DbLike, uri: string): Promise<void> {
  await tx
    .update(nagiOmikujiDraws)
    .set({ recordUri: null, recordCid: null, slot: null, updatedAt: new Date() })
    .where(eq(nagiOmikujiDraws.recordUri, uri));
}
