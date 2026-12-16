/**
 * お知らせの本文で使える書き方（クライアント仕様 UI-23）。
 * 画面の描画はクライアントの `src/lib/announcements/body.ts` が、投稿と同じ解析で行う。
 * ここは、そこで確実に同じ意味になる書き方だけを通す。
 */

const LINK = /\[([^[\]\n]+)\]\(((?:https:\/\/[^\s()]+|\/(?![/\\])[^\s()]*))\)/g;
const BOLD = /\*\*(?!\s)([^*\n]*[^*\s])\*\*/g;
const LIST_MARK = /^(?:- |\d+\. )/;

const stripInline = (text: string) => text.replace(LINK, "$1").replace(BOLD, "$1");

/** 記号を外した本文。Push と文字数に使う。 */
export function plainAnnouncementBody(source: string): string {
  return source
    .split("\n")
    .map((line) => (line === "---" ? "" : stripInline(line.replace(/^- /, "・"))))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 記号を外した後の行に残っていてはいけないもの。書き間違いか、使えない書き方。 */
const LEFTOVER: [RegExp, string][] = [
  [/!\[[^\]]*\]\(/, "画像"],
  [/^#{1,6}\s/, "見出し"],
  [/^\s*>/, "引用"],
  [/`/, "コード"],
  [/~~/, "打ち消し線"],
  [/\*\*/, "閉じていない太字"],
  [/(?<!\*)\*(?![\s*])[^*]*[^\s*]\*(?!\*)|(?<![\w])_(?![\s_])[^_]*[^\s_]_(?!\w)/, "斜体"],
  [/\]\(/, "リンクにならない書き方"],
  [/^\s+(?:[-*+]|\d+[.)])\s/, "入れ子の箇条書き"],
  [/^(?:[*+]\s|\d+\)\s|(?:\*\s*){3,}$|(?:_\s*){3,}$|-{4,}$)/, "ほかの書き方の箇条書きや罫線"],
  [/^\s*\|.*\|/, "表"],
  [/:[a-z][\w-]*:/i, "カスタム絵文字"],
  [/<\/?[a-z][^>]*>/i, "HTML"],
  [/(?:^|[\s、。（(「])[#＃](?!\d+(?:\D|$))[^\s#＃]/, "ハッシュタグ"],
  [/https?:\/\//, "リンクにしていないURL"],
];

/** 使えない書き方の一覧。空ならそのまま出せる。 */
export function announcementBodyProblems(source: string): string[] {
  const problems = new Set<string>();
  for (const line of source.split("\n")) {
    if (line === "---") continue;
    // 画像は「!」の付いたリンクなので、リンクを外す前に見る。
    if (LEFTOVER[0][0].test(line)) problems.add(LEFTOVER[0][1]);
    const text = stripInline(line.replace(LIST_MARK, ""));
    for (const [pattern, name] of LEFTOVER) if (pattern.test(text)) problems.add(name);
  }
  return [...problems];
}
