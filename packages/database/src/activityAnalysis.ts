import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "./db.js";
import { nagiActivityAnalysisPauses } from "./nagiSchema.js";

/**
 * アクティビティ解析の ON/OFF（#407）。判定はこのファイルだけに置き、日記・感情スコア・年表・
 * ふりかえり・関心テーマ・称号の各経路はここの関数を通す。
 *
 * 正本は nagi.activity_analysis_pauses（止めていた期間）。決めたこと:
 * - 止めているあいだは、新しく解析しない（日記・感情スコア・年表・ふりかえり・関心テーマ）。
 * - 止めていた期間に書いた投稿は、再開した後も材料にしない（期間で判定する）。
 * - これまでの記録は消さない。消すのは退会のときだけ。
 *
 * Bluesky の日記（is_diary）は止めない。日記の面の決め方は diaryJobs.ts の decideDiarySurface。
 */

const pauses = nagiActivityAnalysisPauses;
type DidRef = AnyPgColumn | SQL | SQLWrapper;

/** いま止めていない。一覧から止めている人を外すときに使う。 */
export function activityAnalysisActiveNow(did: DidRef): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(pauses)
      .where(and(eq(pauses.did, did as AnyPgColumn), isNull(pauses.endedAt))),
  );
}

/**
 * その投稿が、止めていた期間に書かれたものではない。投稿を材料にする経路で使う。
 * at は投稿の record_created_at の列。日記の窓と同じ時刻で決める。
 *
 * Date を直に渡さない（AGENTS.md「Database timestamp parameters」）。列どうしの比較だけにする。
 */
export function outsideActivityAnalysisPauses(did: DidRef, at: AnyPgColumn | SQL): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(pauses)
      .where(
        and(
          eq(pauses.did, did as AnyPgColumn),
          lte(pauses.startedAt, at as AnyPgColumn),
          or(isNull(pauses.endedAt), gt(pauses.endedAt, at as AnyPgColumn)),
        ),
      ),
  );
}

/** 1人ぶん。止めていれば true。 */
export async function isActivityAnalysisPaused(did: string): Promise<boolean> {
  const [row] = await db
    .select({ did: pauses.did })
    .from(pauses)
    .where(and(eq(pauses.did, did), isNull(pauses.endedAt)))
    .limit(1);
  return row !== undefined;
}

/** まとめて引く。止めている DID の集合。 */
export async function pausedActivityAnalysisDids(dids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(dids)];
  if (!unique.length) return new Set();
  const rows = await db
    .select({ did: pauses.did })
    .from(pauses)
    .where(and(inArray(pauses.did, unique), isNull(pauses.endedAt)));
  return new Set(rows.map((row) => row.did));
}

/**
 * 再開してからこの時間のうちにまた止めたら、新しい行を足さずに前の期間を開き直す（台帳259）。
 * あいだの短い時間に書いた投稿も「止めていた期間」に入る。外す側にしか倒れないので、
 * 止めていた期間の投稿を材料にしない、は崩れない。
 */
export const ACTIVITY_ANALYSIS_PAUSE_MERGE_MS = 5 * 60_000;
/**
 * 1人ぶんの期間の行の上限。超えたら古い期間どうしを1つにまとめる（あいだも止めていた扱い）。
 * 投稿を材料にする経路が投稿ごとにこの表を引くので、際限なく増やさない。
 */
export const ACTIVITY_ANALYSIS_PAUSE_MAX_PERIODS = 50;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** 上限を超えた分、いちばん古い期間へその次からの期間を畳み込む（止めている期間は畳まない）。 */
async function compactPauses(tx: Tx, did: string) {
  const [counted] = await tx.select({ value: count() }).from(pauses).where(eq(pauses.did, did));
  const excess = (counted?.value ?? 0) - ACTIVITY_ANALYSIS_PAUSE_MAX_PERIODS;
  if (excess <= 0) return;
  const oldest = await tx
    .select({ startedAt: pauses.startedAt, endedAt: pauses.endedAt })
    .from(pauses)
    .where(and(eq(pauses.did, did), isNotNull(pauses.endedAt)))
    .orderBy(asc(pauses.startedAt))
    .limit(excess + 1);
  if (oldest.length < 2) return;
  const [first, ...rest] = oldest;
  const last = rest[rest.length - 1]!;
  await tx
    .delete(pauses)
    .where(and(eq(pauses.did, did), inArray(pauses.startedAt, rest.map((row) => row.startedAt))));
  await tx
    .update(pauses)
    .set({ endedAt: last.endedAt! > first.endedAt! ? last.endedAt : first.endedAt })
    .where(and(eq(pauses.did, did), eq(pauses.startedAt, first.startedAt)));
}

/**
 * 切り替える。すでにその状態なら何もしない。変わったら true。
 * 止める・再開するは本人の設定（putPreferences）からだけ呼ぶ。
 *
 * OFF→ON の繰り返しで行を量産しない（台帳259）。再開してすぐ止め直したら前の期間を開き直し、
 * それでも行が上限を超えたら古い期間をまとめる。どちらも止めていた扱いの範囲を広げるだけで、狭めない。
 */
export async function setActivityAnalysisEnabled(
  did: string,
  enabled: boolean,
  now: Date = new Date(),
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // 2つの端末から同時に切り替えても、期間が重ならないようにする。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`activity_analysis:${did}`}))`);
    const [open] = await tx
      .select({ startedAt: pauses.startedAt })
      .from(pauses)
      .where(and(eq(pauses.did, did), isNull(pauses.endedAt)))
      .limit(1);
    if (enabled) {
      if (!open) return false;
      // 時計が戻っても範囲の CHECK に当たらないよう、開始より前にはしない。
      const endedAt = now < open.startedAt ? open.startedAt : now;
      await tx
        .update(pauses)
        .set({ endedAt })
        .where(and(eq(pauses.did, did), isNull(pauses.endedAt)));
      return true;
    }
    if (open) return false;
    const [latest] = await tx
      .select({ startedAt: pauses.startedAt })
      .from(pauses)
      .where(
        and(
          eq(pauses.did, did),
          gte(pauses.endedAt, new Date(now.getTime() - ACTIVITY_ANALYSIS_PAUSE_MERGE_MS)),
        ),
      )
      .orderBy(desc(pauses.endedAt))
      .limit(1);
    if (latest) {
      await tx
        .update(pauses)
        .set({ endedAt: null })
        .where(and(eq(pauses.did, did), eq(pauses.startedAt, latest.startedAt)));
      return true;
    }
    await tx.insert(pauses).values({ did, startedAt: now }).onConflictDoNothing();
    await compactPauses(tx, did);
    return true;
  });
}
