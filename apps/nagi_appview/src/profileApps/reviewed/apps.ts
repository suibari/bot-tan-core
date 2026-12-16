import type { ReviewedApp } from "./define.js";

/**
 * 審査済みの、ほかの開発元のアプリ（nagi_client PROFILE-17・PROFILE-18）。
 *
 * ここに書けるのは項目の名前だけで、条件は書けない。出してよいかの判定は resolvers.ts の
 * 名前付きのコードに置く。足すときは、レコードの意味・限定公開の印・リンク先・アイコンの
 * 利用条件（assets/app-icons/NOTICE.md）を公式の資料で確かめてから載せる。
 */
export const REVIEWED_APPS: readonly ReviewedApp[] = [
  {
    id: "standard-blog",
    name: { ja: "外部のブログ", en: "External blog" },
    description: {
      ja: "Nagi以外で公開した最新の記事の題・日付・表紙",
      en: "Title, date and cover of your latest article published outside Nagi",
    },
    resolver: "standardBlog",
    records: {
      "site.standard.document": {
        show: ["title", "publishedAt", "coverImage", "path"],
        check: ["site", "labels", "preferences", "visibility", "nagi"],
      },
      "site.standard.publication": {
        show: ["url"],
        check: ["labels", "preferences", "visibility"],
      },
    },
    review: {
      date: "2026-12-16",
      reference: "https://standard.site/docs/verification/",
    },
  },
  {
    id: "tangled",
    name: "Tangled",
    description: {
      ja: "最近作った公開リポジトリの名前と説明",
      en: "Names and descriptions of public repositories you created recently",
    },
    url: "https://tangled.org",
    resolver: "tangledRepos",
    records: {
      "org.tangled.repo.declaration": {
        show: ["createdAt"],
        check: ["repo"],
      },
      "org.tangled.repo.manifest": {
        show: ["declaration", "description"],
        check: ["visibility", "source"],
      },
    },
    review: {
      date: "2026-12-16",
      reference: "https://tangled.org/docs/reference/identifiers/",
    },
  },
];
