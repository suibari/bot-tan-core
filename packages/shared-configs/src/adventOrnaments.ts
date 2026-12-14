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
 * 人数によらない固定の枠。日ごとの飾り（木の幅の 5%）・右下の番号札から余白を取り、星（てっぺん）より
 * 下に置く。枠どうしはアバターの丸（幅の 5%）が重ならない間隔（幅の 10% 以上）にしてある。
 * nagi_client の `ADVENT_ORNAMENT_SOCKETS` と同じ値（クライアントはアバターと光の点を切り替える人数に使う）。
 */
export const ADVENT_ORNAMENT_SOCKETS: readonly AdventOrnamentPosition[] = [
  [500, 280],
  [440, 345], [560, 345],
  [385, 445], [500, 450], [615, 445],
  [310, 535], [450, 535], [550, 535], [710, 535],
  [370, 610], [500, 605], [650, 600],
  [310, 675], [450, 675], [550, 675], [690, 675],
  [150, 780], [305, 755], [430, 755], [570, 755], [695, 755], [850, 780],
  [240, 820], [365, 820], [500, 815], [635, 820], [760, 820],
  [100, 895], [200, 895], [300, 895], [400, 895], [500, 895], [600, 895], [700, 895], [800, 895], [900, 895],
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
const DAY_SLOTS = DAY_ROWS.flatMap((count, row) => {
  const y = DAY_ROW_Y[row];
  const half = halfWidth(y) * 0.8;
  return Array.from({ length: count }, (_, i) => ({ x: 50 - half + (2 * half * i) / (count - 1), y }));
});
/** 日ごとの飾りの半径と、右下の番号札の中心・半径（幅の %）。 */
const DAY_RADIUS = 2.5;
const TAG = { dx: 2.2, dy: 1.9, r: 2 } as const;
/** 星の下端より下にだけ置く（%）。星の位置には飾りを置かない。 */
const ORNAMENT_TOP_Y = 22;
/**
 * 日ごとの飾りと、その右下の番号札に重ならないか。光の点の当たり判定（幅の 3.6%）が
 * 隠れて押せなくならないよう、半径ぶんの余白を取る。ツリーの箱は 4:5 なので、縦の % は横の 1.25 倍。
 */
const clearOfDays = (x: number, y: number, margin: number) =>
  DAY_SLOTS.every(
    (slot) =>
      Math.hypot(x - slot.x, (y - slot.y) * 1.25) >= DAY_RADIUS + margin &&
      Math.hypot(x - (slot.x + TAG.dx), (y - (slot.y + TAG.dy)) * 1.25) >= TAG.r + margin,
  );

/**
 * 枠が埋まったあとの位置。木の三角形の中で、日ごとの飾りと番号札に重ならない点をハッシュで選ぶ。
 * 見つからなければ枠のどれかに重ねる（この人数ではみんな光の点なので、重なっても押せる）。
 */
export function scatteredOrnamentPosition(seed: string): AdventOrnamentPosition {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const y = ORNAMENT_TOP_Y + (hash(`${seed}:${attempt}:y`) / 2 ** 32) * (89 - ORNAMENT_TOP_Y);
    const half = halfWidth(y) * 0.9 - 1;
    const x = 50 + ((hash(`${seed}:${attempt}:x`) / 2 ** 32) * 2 - 1) * half;
    const position = { x: Math.round(x * 10), y: Math.round(y * 10) };
    if (clearOfDays(position.x / 10, position.y / 10, 1.9)) return position;
  }
  return ADVENT_ORNAMENT_SOCKETS[hash(`${seed}:socket`) % ADVENT_ORNAMENT_SOCKETS.length];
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
