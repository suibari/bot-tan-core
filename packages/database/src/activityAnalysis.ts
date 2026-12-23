import { and, eq, gt, inArray, isNull, lte, notExists, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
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
 * 切り替える。すでにその状態なら何もしない。変わったら true。
 * 止める・再開するは本人の設定（putPreferences）からだけ呼ぶ。
 *
 * 期間は束ねない。止めるたびに1行で、件数の上限も置かない（台帳259 はオーナー判断で、Nagi の
 * 利用登録が無い DID を featureSwitches.ts で弾くことで閉じた。登録者本人の行が増えるのは受け入れる）。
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
    // 同じ開始時刻（did, started_at）の閉じた期間がすでにあるとき（同じミリ秒の OFF→ON→OFF や、
    // 時計が戻って開始＝終了になった期間）は、その行を「now から止めている」として開き直す。
    // 以前は insert を onConflictDoNothing で黙って捨て、止まらないまま true を返していた。
    // 前の期間は [now, ended_at) で新しい期間 [now, ∞) に含まれるので、止めていた扱いの範囲は
    // 新しく止めた分と同じで、ほかの期間を束ねることにはならない。
    // 衝突先の制約に頼らず、ロックの中で先に引く（制約の無い DB でも例外にしない）。
    const reopened = await tx
      .update(pauses)
      .set({ endedAt: null })
      .where(and(eq(pauses.did, did), eq(pauses.startedAt, now)))
      .returning({ did: pauses.did });
    if (reopened.length) return true;
    const inserted = await tx
      .insert(pauses)
      .values({ did, startedAt: now })
      .onConflictDoNothing()
      .returning({ did: pauses.did });
    return inserted.length > 0;
  });
}
