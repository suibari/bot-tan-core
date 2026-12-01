import type { ParsedPrivateRecord } from "./records.js";

/**
 * 移行の照合。AppView の行を書き出したものと、space から読み戻したものが同じかを見る。
 * どちらも parsePrivateSpaceRecord を通した形で比べるので、正規化（タグの小文字化・
 * 未知フィールドの除去など）の差では食い違わない。
 */

/** 同じ対象を指すレコードの鍵。rkey ではなく中身から決める（rkey の決め方を変えても比べられるように）。 */
export function recordIdentity(record: ParsedPrivateRecord): string {
  switch (record.kind) {
    case "mute":
      return `mute:${record.subjectType}:${record.subject}`;
    case "listMember":
      return `listMember:${record.memberDid}`;
    case "bookmarkFolder":
      return `bookmarkFolder:${record.id}`;
    case "bookmark":
      return `bookmark:${record.subjectUri}`;
    case "draft":
      return `draft:${record.id}`;
    case "kossoriPost":
      return `kossoriPost:${record.rkey}`;
    default:
      return record.kind;
  }
}

const canonical = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
};

export type SnapshotDiff = {
  /** AppView にあって space に無い。 */
  missing: string[];
  /** space にあって AppView に無い。 */
  extra: string[];
  /** 両方にあるが中身が違う。 */
  changed: string[];
};

export function diffSnapshots(
  expected: ParsedPrivateRecord[],
  actual: ParsedPrivateRecord[],
): SnapshotDiff {
  // こっそり投稿は移行の書き出しに含まれない（移行の後に space へ書くもの）ので照合しない。
  const index = (records: ParsedPrivateRecord[]) =>
    new Map(
      records
        .filter((record) => record.kind !== "kossoriPost")
        .map((record) => [recordIdentity(record), JSON.stringify(canonical(record))]),
    );
  const want = index(expected);
  const got = index(actual);
  return {
    missing: [...want.keys()].filter((key) => !got.has(key)),
    extra: [...got.keys()].filter((key) => !want.has(key)),
    changed: [...want.keys()].filter((key) => got.has(key) && got.get(key) !== want.get(key)),
  };
}

export const isSameSnapshot = (diff: SnapshotDiff) =>
  !diff.missing.length && !diff.extra.length && !diff.changed.length;
