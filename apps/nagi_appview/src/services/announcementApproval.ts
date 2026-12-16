import { createHash } from "node:crypto";

/**
 * お知らせが、オーナーの承認した中身のままかを確かめる（クライアント仕様 UI-22）。
 * 記録を書き換える手段は作らない。通すためだけに記録を更新できると、承認が形だけになる。
 */

export type AnnouncementApproval = {
  id: string;
  approvedAt: string;
  /** 何をもって承認されたか。 */
  basis: string;
  content: string;
};

const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, inner]) => [key, sorted(inner)]),
  );
};

/** 利用者に見える中身すべてのハッシュ。 */
export const contentHash = (item: object) =>
  `sha256:${createHash("sha256").update(JSON.stringify(sorted(item))).digest("hex")}`;

/** 承認どおりなら undefined、違えば理由。 */
export function approvalProblem(
  item: { id: string },
  approvals: readonly Partial<AnnouncementApproval>[],
): string | undefined {
  const found = approvals.filter(({ id }) => id === item.id);
  if (found.length !== 1)
    return `オーナーの承認の記録が${found.length ? "重複しています" : "ありません"}`;
  const [{ approvedAt, basis, content }] = found;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(approvedAt ?? "")) return "承認日が不正です";
  if (!basis?.trim()) return "何をもって承認されたか（basis）がありません";
  if (content !== contentHash(item))
    return `承認された中身と違います（いまの中身は ${contentHash(item)}）`;
  return undefined;
}

/** お知らせか承認の記録の中身が変わる PR に混ざっている、ほかのファイル。 */
export function mixedFiles({
  before,
  after,
  files,
  allowed,
}: {
  before: unknown;
  after: unknown;
  files: readonly string[];
  allowed: readonly string[];
}): string[] {
  if (JSON.stringify(sorted(before)) === JSON.stringify(sorted(after))) return [];
  return files.filter((file) => !allowed.includes(file));
}
