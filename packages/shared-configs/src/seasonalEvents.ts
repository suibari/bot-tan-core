/**
 * Nagi の年末年始の季節イベント（nagi_client の openspec seasonal-events）。
 *
 * - ふりかえり（SEASON-04〜07）: その年の 1/1 0:00〜12/25 24:00（JST）の公開投稿をまとめる。
 *   集計は 12/25 24:00 で固定し、アクティビティのタブは 12/26〜1/31 に出す。
 * - 初凪（SEASON-08〜12）: 1/1〜1/7 におみくじを1人1回引いて紐に結ぶ。メニューは 1/15 まで。
 *
 * どちらも日付の区切りは JST 0:00（カードの 4:00 境界ではない）。
 */

const JST_OFFSET_MS = 9 * 60 * 60_000;

function jst(now: Date) {
  const date = new Date(now.getTime() + JST_OFFSET_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** JST の year/month(1-12)/day 0:00。 */
function jstMidnight(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day) - JST_OFFSET_MS);
}

/** 受け付けるふりかえりの最初の年。 */
export const WRAPPED_MIN_YEAR = 2026;

/** その年のふりかえりの集計の起点（1/1 0:00 JST）。 */
export function wrappedPeriodStart(year: number): Date {
  return jstMidnight(year, 1, 1);
}

/** 集計を固定する時刻（12/25 24:00 JST ＝ 12/26 0:00 JST）。 */
export function wrappedSnapshotAt(year: number): Date {
  return jstMidnight(year, 12, 26);
}

/** タブを閉じる時刻（翌年 2/1 0:00 JST）。 */
export function wrappedTabEndsAt(year: number): Date {
  return jstMidnight(year + 1, 2, 1);
}

/**
 * 12月に開いて年明けまで見せるイベントの参照年（JST）。1月のうちは前年、2月からはその年。
 * 暦年をそのまま使うと、年が明けた瞬間に既読や結果が空になる（#462）。
 */
export function decemberEventYear(now: Date = new Date()): number {
  const { year, month } = jst(now);
  return month === 1 ? year - 1 : year;
}

/** いま見るべきふりかえりの年。1月のうちは前年。 */
export function wrappedYear(now: Date = new Date()): number {
  return decemberEventYear(now);
}

/** アクティビティにふりかえりのタブを出す期間か（12/26〜1/31 JST）。 */
export function isWrappedTabSeason(now: Date = new Date()): boolean {
  const year = wrappedYear(now);
  const t = now.getTime();
  return t >= wrappedSnapshotAt(year).getTime() && t < wrappedTabEndsAt(year).getTime();
}

/** その年の結果を作ってよいか（スナップショットの時刻を過ぎたか）。 */
export function isWrappedSnapshotTaken(year: number, now: Date = new Date()): boolean {
  return now.getTime() >= wrappedSnapshotAt(year).getTime();
}

/** よく使った言葉・絵文字の上位の数（ワードクラウドに出す数）。 */
export const WRAPPED_TOP_WORDS = 30;
export const WRAPPED_TOP_EMOJIS = 15;
/** よく関わった人の上位の数（SEASON-05）。 */
export const WRAPPED_TOP_PEOPLE = 30;
/** ワードクラウドの大きさの段階。シェアした画面で回数を推し量れないよう、重みはこの段階に丸める。 */
export const WRAPPED_WEIGHT_STEPS = 5;

/**
 * 回数から、ワードクラウドの大きさの段階（1〜WRAPPED_WEIGHT_STEPS）を決める。
 * 最大との比の平方根で段階に分ける（上位だけが極端に大きくならないように）。
 */
export function wrappedWeight(count: number, max: number): number {
  if (max <= 0 || count <= 0) return 1;
  return Math.max(1, Math.min(WRAPPED_WEIGHT_STEPS, Math.ceil(Math.sqrt(count / max) * WRAPPED_WEIGHT_STEPS)));
}

/** 初凪の年（JST の暦年）。 */
export function omikujiYear(now: Date = new Date()): number {
  return jst(now).year;
}

/** おみくじを引いて結べる期間か（1/1〜1/7 JST）。 */
export function isOmikujiDrawSeason(now: Date = new Date()): boolean {
  const { month, day } = jst(now);
  return month === 1 && day <= 7;
}

/** メニューに「初凪」を出す期間か（1/1〜1/15 JST）。 */
export function isHatsunagiMenuSeason(now: Date = new Date()): boolean {
  const { month, day } = jst(now);
  return month === 1 && day <= 15;
}

/** 初凪が始まる時刻（その年の 1/1 0:00 JST）。 */
export function hatsunagiStartsAt(year: number): Date {
  return jstMidnight(year, 1, 1);
}

/** 受け付ける初凪の最初の年。 */
export const OMIKUJI_MIN_YEAR = 2027;

/** 紐1段あたりの結び目の数。PC とスマホで同じおみくじが同じ段に並ぶよう固定する。 */
export const OMIKUJI_KNOTS_PER_ROW = 8;
/** 最初に用意する段の数。 */
export const OMIKUJI_INITIAL_ROWS = 3;

/**
 * 結ばれた（または結ぶ場所を取った）数から、紐の段の数を決める。
 * すべての段が埋まったら1段足す（SEASON-09）。
 */
export function omikujiRowCount(occupied: number): number {
  let rows = OMIKUJI_INITIAL_ROWS;
  while (occupied >= rows * OMIKUJI_KNOTS_PER_ROW) rows += 1;
  return rows;
}
