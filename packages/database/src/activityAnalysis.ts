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
 * 期間は束ねない。止めるたびに1行で、件数の上限も置かない。space から取り込む期間（replaceActivityAnalysisPauses）は
 * 本人が何件でも書けるので、取り込み側で normalizeActivityAnalysisPauses を通す（#421）。（台帳259 はオーナー判断で、Nagi の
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

/** 止めていた期間。endedAt が null なら今も止めている。 */
export type ActivityAnalysisPausePeriod = { startedAt: Date; endedAt: Date | null };

/**
 * 本人の space から取り込む停止期間の上限（#421）。ほかの非公開データ（非公開リスト200人・下書き30など）と同じく、
 * 本人が space に何件でも書けるので取り込みで上限を設ける。超えた分は落とさずに、古い側から1つに束ねる
 * （normalizeActivityAnalysisPauses）。
 */
export const ACTIVITY_ANALYSIS_PAUSE_LIMIT = 100;

/**
 * 停止期間を整える。重なる・隣り合う期間は1つにまとめ、上限を超えたら古い側から1つに束ねる。
 *
 * 束ねると、そのあいだの止めていなかった時間も止めていた扱いになる。材料が減る方向にだけ倒れるので、
 * 止めていた期間の投稿が解析の材料に戻ることはない（黙って落とすと戻る）。束ねた期間の数は
 * bundled として返し、本人に見せる。
 *
 * 結果は開始の古い順で、終わっていない期間は最後の1つだけになる（一意索引 nagi_activity_analysis_pauses_open_idx）。
 */
export function normalizeActivityAnalysisPauses(
  periods: readonly ActivityAnalysisPausePeriod[],
  limit: number = ACTIVITY_ANALYSIS_PAUSE_LIMIT,
): { periods: ActivityAnalysisPausePeriod[]; bundled: number } {
  const end = (period: ActivityAnalysisPausePeriod) => period.endedAt?.getTime() ?? Number.POSITIVE_INFINITY;
  const sorted = periods
    .filter((period) => period.endedAt === null || period.endedAt.getTime() >= period.startedAt.getTime())
    .map((period) => ({ startedAt: new Date(period.startedAt), endedAt: period.endedAt && new Date(period.endedAt) }))
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const merged: ActivityAnalysisPausePeriod[] = [];
  for (const period of sorted) {
    const last = merged.at(-1);
    if (last && period.startedAt.getTime() <= end(last)) {
      if (end(period) > end(last)) last.endedAt = period.endedAt;
      continue;
    }
    merged.push(period);
  }
  if (merged.length <= limit) return { periods: merged, bundled: 0 };
  const count = merged.length - limit + 1;
  const oldest = merged.slice(0, count);
  const bundle = { startedAt: oldest[0]!.startedAt, endedAt: oldest.at(-1)!.endedAt };
  return { periods: [bundle, ...merged.slice(count)], bundled: count };
}

/** 1人ぶんの停止期間（開始の古い順）。 */
export async function listActivityAnalysisPauses(did: string): Promise<ActivityAnalysisPausePeriod[]> {
  return db
    .select({ startedAt: pauses.startedAt, endedAt: pauses.endedAt })
    .from(pauses)
    .where(eq(pauses.did, did))
    .orderBy(pauses.startedAt);
}

const samePeriods = (a: readonly ActivityAnalysisPausePeriod[], b: readonly ActivityAnalysisPausePeriod[]) =>
  a.length === b.length &&
  a.every(
    (period, index) =>
      period.startedAt.getTime() === b[index]!.startedAt.getTime() &&
      (period.endedAt?.getTime() ?? null) === (b[index]!.endedAt?.getTime() ?? null),
  );

/**
 * 停止期間を、本人の space から取り込んだもの（normalizeActivityAnalysisPauses 済み）で置き換える（#421）。
 * 正本が space の人の取り込みからだけ呼ぶ。本人が space で期間を消す・縮めたときも、そのとおりにする。
 * 同じなら何もしない。いま止めているかの前後を返すので、呼び出し側は止めたときの後始末に使う。
 */
export async function replaceActivityAnalysisPauses(
  did: string,
  periods: readonly ActivityAnalysisPausePeriod[],
): Promise<{ changed: boolean; wasPaused: boolean; isPaused: boolean }> {
  return db.transaction(async (tx) => {
    // setActivityAnalysisEnabled と同じロック。設定画面からの切り替えと重ならないようにする。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`activity_analysis:${did}`}))`);
    const current = await tx
      .select({ startedAt: pauses.startedAt, endedAt: pauses.endedAt })
      .from(pauses)
      .where(eq(pauses.did, did))
      .orderBy(pauses.startedAt);
    const wasPaused = current.some((period) => period.endedAt === null);
    const isPaused = periods.some((period) => period.endedAt === null);
    if (samePeriods(current, periods)) return { changed: false, wasPaused, isPaused };
    await tx.delete(pauses).where(eq(pauses.did, did));
    if (periods.length)
      await tx.insert(pauses).values(
        periods.map((period) => ({ did, startedAt: period.startedAt, endedAt: period.endedAt })),
      );
    return { changed: true, wasPaused, isPaused };
  });
}
