/**
 * お知らせの形と承認を確かめる（UI-22・UI-23）。手順は docs/announcements.md。
 *
 *   pnpm --filter nagi-appview announcement:check               形と、承認の記録との一致
 *   pnpm --filter nagi-appview announcement:check --base <ref>  お知らせの変更が専用の PR に分かれているかも
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mixedFiles } from "../src/services/announcementApproval.js";
import { readAnnouncementFiles, sortAnnouncements } from "../src/services/announcementCatalog.js";

const { values } = parseArgs({ options: { base: { type: "string" } } });
const root = fileURLToPath(new URL("../../../", import.meta.url));
const DIR = "apps/nagi_appview/announcements";
const allowed = [`${DIR}/announcements.json`, `${DIR}/approvals.json`];
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const files = readAnnouncementFiles();
const { problems } = sortAnnouncements(files);
if (values.base !== undefined) {
  const base = git("merge-base", values.base, "HEAD").trim();
  const at = (path: string, key: string) =>
    git("ls-tree", "--name-only", base, "--", path).trim()
      ? JSON.parse(git("show", `${base}:${path}`))[key]
      : [];
  const mixed = mixedFiles({
    before: [at(allowed[0]!, "announcements"), at(allowed[1]!, "approvals")],
    after: [files.announcements, files.approvals],
    files: git("diff", "--name-only", "--no-renames", "-z", base, "HEAD").split("\0").filter(Boolean),
    allowed,
  });
  if (mixed.length)
    problems.push(
      `お知らせの変更に、ほかの変更が混ざっています。お知らせだけの PR に分けてください（${mixed.slice(0, 5).join("、")}${mixed.length > 5 ? " など" : ""}）`,
    );
}
if (problems.length) {
  console.error(`お知らせに問題があります。\n- ${problems.join("\n- ")}`);
  console.error(
    "\nお知らせの追加・変更には、文面を読んだうえでのオーナーの明示的な承認と、専用の PR が要ります。\n" +
      "承認が無ければ、お知らせの変更を取り除いてください。記録だけを書き換えて通してはいけません。\n" +
      "手順: docs/announcements.md",
  );
  process.exit(1);
}
console.log("お知らせは、オーナーの承認の記録と一致しています。");
