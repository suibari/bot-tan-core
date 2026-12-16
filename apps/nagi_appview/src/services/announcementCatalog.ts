import { cidForCbor } from "@atproto/common";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { readFileSync } from "node:fs";
import { approvalProblem, type AnnouncementApproval } from "./announcementApproval.js";
import { announcementBodyProblems, plainAnnouncementBody } from "./announcementText.js";

/** お知らせの本文の正本。書き方と手順は docs/announcements.md、要件はクライアント仕様 UI-19〜23。 */

export type LocalizedText = { ja: string; en: string };
export type Announcement = {
  /** 公開後は変えない。閉じた記録・リアクション対象の rkey・ページ内リンクを兼ねる。 */
  id: string;
  importance: "normal" | "important";
  publishedAt: string;
  expiresAt: string;
  withdrawn?: boolean;
  title: LocalizedText;
  body: LocalizedText;
  links: { label: LocalizedText; href: string }[];
};
export type AnnouncementView = Omit<Announcement, "withdrawn"> & {
  /** リアクションの対象。botたんの repo に置くレコード。 */
  subject: { uri: string; cid: string };
};

/** お知らせの id。botたんの repo の rkey を兼ねる。 */
export const ANNOUNCEMENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

// dist からも src からも同じ相対位置にある。
export const ANNOUNCEMENTS_DIR = new URL("../../announcements/", import.meta.url);

const isText = (value: unknown): value is LocalizedText => {
  const { ja, en } = (value ?? {}) as Record<string, unknown>;
  return [ja, en].every((text) => typeof text === "string" && Boolean(text.trim()));
};
const length = (text: string) => [...text].length;

/** 形と書き方の問題の一覧。空なら出せる。 */
export function announcementProblems(value: unknown): string[] {
  const item = (value ?? {}) as Partial<Announcement>;
  const problems: string[] = [];
  if (typeof item.id !== "string" || !ANNOUNCEMENT_ID.test(item.id)) problems.push("id が不正です");
  if (item.importance !== "normal" && item.importance !== "important")
    problems.push("importance が不正です");
  // NaN との比較は false になるので、日時が壊れていても通さない。
  if (!(Date.parse(item.publishedAt ?? "") < Date.parse(item.expiresAt ?? "")))
    problems.push("公開日時と期限が不正です");
  if (!isText(item.title)) problems.push("題が足りません");
  else if (length(item.title.ja) > 40) problems.push("日本語の題が40文字を超えています");
  if (!isText(item.body)) problems.push("本文が足りません");
  else {
    if (length(plainAnnouncementBody(item.body.ja)) > 300)
      problems.push("日本語の本文が300文字を超えています");
    for (const locale of ["ja", "en"] as const)
      for (const problem of announcementBodyProblems(item.body[locale]))
        problems.push(`本文（${locale}）に使えない書き方：${problem}`);
  }
  if (
    !Array.isArray(item.links) ||
    !item.links.every(
      (link) => isText(link?.label) && /^(?:https:\/\/|\/(?![/\\]))\S*$/.test(link.href ?? ""),
    )
  )
    problems.push("links が不正です");
  return problems;
}

export type AnnouncementFiles = { announcements: unknown[]; approvals: AnnouncementApproval[] };

export function readAnnouncementFiles(dir: URL = ANNOUNCEMENTS_DIR): AnnouncementFiles {
  const read = (name: string, key: string) => {
    const list = JSON.parse(readFileSync(new URL(name, dir), "utf8"))?.[key];
    if (!Array.isArray(list)) throw new Error(`${name} の形が不正です`);
    return list;
  };
  return {
    announcements: read("announcements.json", "announcements"),
    approvals: read("approvals.json", "approvals"),
  };
}

/** 承認どおりで形も正しいものと、出せないものの理由に分ける。 */
export function sortAnnouncements({ announcements, approvals }: AnnouncementFiles): {
  approved: Announcement[];
  problems: string[];
} {
  const approved: Announcement[] = [];
  const problems: string[] = [];
  const ids = announcements.map((item) => (item as Partial<Announcement> | null)?.id);
  for (const value of announcements) {
    const item = value as Announcement;
    const found = announcementProblems(item);
    const approval = item?.id ? approvalProblem(item, approvals) : undefined;
    if (approval) found.push(approval);
    if (ids.filter((id) => id === item?.id).length > 1) found.push("id が重なっています");
    if (found.length) problems.push(...found.map((problem) => `${item?.id}: ${problem}`));
    else approved.push(item);
  }
  for (const { id } of approvals)
    if (!ids.includes(id))
      problems.push(`${id}: 承認の記録だけがあります（お知らせは消さずに withdrawn にします）`);
  return { approved, problems };
}

/**
 * 出してよいお知らせ。承認の無いもの・壊れたものは、ほかを巻き込まずにそれだけを外す。
 * 変更の反映は再起動で行うので、プロセスごとに1回だけ読む。
 */
let approvedItems: Announcement[] | undefined;
export function approvedAnnouncements(): Announcement[] {
  if (!approvedItems) {
    const { approved, problems } = sortAnnouncements(readAnnouncementFiles());
    for (const problem of problems) console.error(`[ERROR][announcement] ${problem}`);
    approvedItems = approved;
  }
  return approvedItems;
}

/** 本文は入れない。あとから文面を直しても CID が変わらず、付いたリアクションが残る。 */
export const announcementRecord = ({ id, publishedAt }: Pick<Announcement, "id" | "publishedAt">) => ({
  $type: NAGI.announcement,
  id,
  createdAt: new Date(publishedAt).toISOString(),
});

/** 参照は中身から決まるので、レコードを置く前でも分かる。 */
export const announcementSubject = async (
  item: Pick<Announcement, "id" | "publishedAt">,
  botDid: string,
) => ({
  uri: `at://${botDid}/${NAGI.announcement}/${item.id}`,
  cid: (await cidForCbor(announcementRecord(item))).toString(),
});

/** 配信する一覧。期限切れは過去分として残し、公開前と取り下げは載せない。 */
export async function announcementViews(
  items: readonly Announcement[],
  botDid: string,
  now = Date.now(),
): Promise<AnnouncementView[]> {
  return Promise.all(
    items
      .filter((item) => !item.withdrawn && Date.parse(item.publishedAt) <= now)
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .map(async ({ withdrawn: _withdrawn, ...item }) => ({
        ...item,
        subject: await announcementSubject(item, botDid),
      })),
  );
}
