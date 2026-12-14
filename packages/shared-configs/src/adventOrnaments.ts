/**
 * アドカレのみんなの飾り（nagi_client SEASON-18〜21）。
 *
 * 12月に Nagi へ投稿かリアクションをした人全員の小さな飾りを、25日 0:00 にツリーへ灯す。
 * 位置は対象者を取り込んだときに決めて保存し、以後は動かさない。
 * 座標はツリーの箱に対する 1000 分率の整数（lexicon に小数の型が無いため）。
 */

import { ADVENT_DAYS, adventPublishAt } from "./adventCalendar.js";

export type AdventOrnamentPosition = { x: number; y: number };

/**
 * 人数によらない固定の枠。左右対称で、日ごとの飾り（木の幅の 11%）と星に重ならず、
 * 枠どうしもアバターの丸（木の幅の 4.4%）が重ならない間隔で置いてある。
 * nagi_client の `ADVENT_ORNAMENT_SOCKETS` と同じ値（25日より前の空の枠を描くのに使う）。
 */
export const ADVENT_ORNAMENT_SOCKETS: readonly AdventOrnamentPosition[] = [
  [500, 225], [500, 295], [440, 405], [560, 405], [500, 550], [350, 555], [650, 555],
  [500, 640], [380, 640], [620, 640], [435, 665], [565, 665], [295, 665], [705, 665],
  [445, 765], [555, 765], [310, 765], [690, 765], [180, 765], [820, 765],
  [500, 790], [365, 790], [635, 790], [235, 790], [765, 790],
  [500, 890], [400, 890], [600, 890], [340, 890], [660, 890], [270, 890], [730, 890],
  [210, 890], [790, 890], [135, 890], [865, 890],
].map(([x, y]) => ({ x, y }));

/** これを超えたら、ログイン中でもほかの人の飾りを光の点にする（nagi_client 側の判断）。 */
export const ADVENT_ORNAMENT_AVATAR_LIMIT = ADVENT_ORNAMENT_SOCKETS.length;

/** 対象者を取り込み始める時刻。25日の公開の1時間前（カードの選出と同じ前倒し）。 */
export function adventOrnamentsSyncFrom(year: number): Date {
  return new Date(adventPublishAt(year, ADVENT_DAYS).getTime() - 60 * 60_000);
}
/** 対象の期間（12/1 0:00〜12/26 0:00 JST）。 */
export function adventOrnamentsPeriod(year: number): { from: Date; until: Date } {
  return { from: adventPublishAt(year, 1), until: adventPublishAt(year, ADVENT_DAYS + 1) };
}
/** 締め切り直前の投稿・リアクションが取り込まれるのを待つ時間。 */
export const ADVENT_ORNAMENTS_INDEX_GRACE_MS = 10 * 60_000;

function hash(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // 下位ビットの偏りを散らす（FNV-1a は短い文字列の末尾の違いが下位に寄る）。
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h >>> 0;
}

/** 日ごとの飾りの位置（nagi_client の adventSlots と同じ）。枠の外の位置がこれに重ならないようにする。 */
const DAY_ROWS = [6, 5, 4, 4, 3, 2] as const;
const DAY_ROW_Y = [83, 70.5, 58.5, 47, 36, 25.5] as const;
const TREE_TOP_Y = 9;
const TREE_BASE_Y = 91;
const halfWidth = (y: number) => ((y - TREE_TOP_Y) / (TREE_BASE_Y - TREE_TOP_Y)) * 46;
const DAY_SLOTS: { x: number; y: number; r: number }[] = [
  ...DAY_ROWS.flatMap((count, row) => {
    const y = DAY_ROW_Y[row];
    const half = halfWidth(y) * 0.8;
    return Array.from({ length: count }, (_, i) => ({
      x: 50 - half + (2 * half * i) / (count - 1),
      y,
      r: 5.5,
    }));
  }),
  { x: 50, y: 10, r: 10 },
];
/** ツリーの箱は 4:5 なので、縦の % は横の 1.25 倍の長さ。 */
const clearOfDays = (x: number, y: number, margin: number) =>
  DAY_SLOTS.every((slot) => Math.hypot(x - slot.x, (y - slot.y) * 1.25) >= slot.r + margin);

/** 枠が埋まったあとの位置。木の三角形の中で、日ごとの飾りに重ならない点をハッシュで選ぶ。 */
export function scatteredOrnamentPosition(seed: string): AdventOrnamentPosition {
  let last = { x: 500, y: 600 };
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const y = 16 + (hash(`${seed}:${attempt}:y`) / 2 ** 32) * (89 - 16);
    const half = halfWidth(y) * 0.9 - 1;
    const x = 50 + ((hash(`${seed}:${attempt}:x`) / 2 ** 32) * 2 - 1) * half;
    last = { x: Math.round(x * 10), y: Math.round(y * 10) };
    if (clearOfDays(x, y, 1.2)) return last;
  }
  return last;
}

/**
 * 新しく加わる人の位置を決める。すでに使われている位置（taken）は動かさない。
 *
 * 同じ回に加わる人は hash(年:DID) の順に並べ、その値で選んだ枠から順に空きを探す。
 * 取り込んだ順が位置に表れにくいよう、最初の回（24日 23:00）にその時点の全員をまとめて入れる。
 */
export function assignAdventOrnamentPositions(
  year: number,
  dids: readonly string[],
  taken: readonly AdventOrnamentPosition[],
): Map<string, AdventOrnamentPosition> {
  const used = new Set(taken.map((p) => `${p.x}:${p.y}`));
  const result = new Map<string, AdventOrnamentPosition>();
  const ordered = [...new Set(dids)]
    .map((did) => ({ did, key: hash(`${year}:${did}`) }))
    .sort((a, b) => a.key - b.key || (a.did < b.did ? -1 : 1));
  for (const { did, key } of ordered) {
    let position: AdventOrnamentPosition | undefined;
    for (let i = 0; i < ADVENT_ORNAMENT_SOCKETS.length; i += 1) {
      const socket = ADVENT_ORNAMENT_SOCKETS[(key + i) % ADVENT_ORNAMENT_SOCKETS.length];
      if (!used.has(`${socket.x}:${socket.y}`)) {
        position = socket;
        break;
      }
    }
    position ??= scatteredOrnamentPosition(`${year}:${did}`);
    used.add(`${position.x}:${position.y}`);
    result.set(did, position);
  }
  return result;
}
