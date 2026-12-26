import { db, nagiPosts } from "@bsky-affirmative-bot/database";
import { TRILINES } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, gte, isNotNull, isNull, like, sql } from "drizzle-orm";
import { operatorVisibility } from "../../queries/postVisibility.js";
import { trilinesView } from "../../queries/trilines.js";
import { APP_ACTIVE_MS, blobPath, type NagiAppDefinition } from "../define.js";

const ORIGIN = "https://trilinesat.suibari.com";

/**
 * Nagi に公開した最新の3行日記。shareToNagi が true の日記だけが posts に入っている（trilinesCommit）。
 * 閲覧者を見ない口なので、だれに見せてもよいもの（判定済みでラベルが無く、運営が隠していない）に限る。
 */
export const trilinesat: NagiAppDefinition = {
  id: "trilinesat",
  name: { ja: "3行日記", en: "3 Lines diary" },
  description: {
    ja: "Nagiに公開した最新の日記",
    en: "Your latest diary shared to Nagi",
  },
  look: "paper",
  url: ORIGIN,
  source: "nagi",
  async read(did, now) {
    const since = new Date(now.getTime() - APP_ACTIVE_MS);
    const [row] = await db
      .select({
        uri: nagiPosts.uri,
        createdAt: nagiPosts.recordCreatedAt,
        record: nagiPosts.recordJson,
        images: nagiPosts.embedImages,
      })
      .from(nagiPosts)
      .where(
        and(
          eq(nagiPosts.did, did),
          like(nagiPosts.uri, `at://${did}/${TRILINES.diary}/%`),
          isNull(nagiPosts.deletedAt),
          eq(nagiPosts.kossori, false),
          gte(nagiPosts.recordCreatedAt, since),
          // 未来の日付を書いた日記が、いつまでも「最近」に残らないようにする。
          gte(nagiPosts.indexedAt, since),
          isNotNull(nagiPosts.moderationVersion),
          sql`cardinality(${nagiPosts.moderationLabels}) = 0`,
          sql`cardinality(${nagiPosts.selfLabels}) = 0`,
          operatorVisibility(),
        ),
      )
      .orderBy(desc(nagiPosts.recordCreatedAt), desc(nagiPosts.uri))
      .limit(1);
    const lines = row && trilinesView(row.uri, row.record).trilines?.lines;
    if (!lines?.length) return undefined;
    const images = Array.isArray(row.images) ? (row.images as any[]) : [];
    return {
      usedAt: row.createdAt.toISOString(),
      content: () => ({
        href: `${ORIGIN}/entry/${row.uri.split("/")[2]}/${row.uri.split("/")[4]}`,
        diaryUri: row.uri,
        items: lines.map(({ text, imageIndex }, index) => {
          const image = imageIndex === undefined ? undefined : images[imageIndex];
          const url = blobPath(did, image?.image);
          return {
            label: String(index + 1),
            text,
            ...(url ? { image: { url, alt: String(image.alt ?? "") } } : {}),
          };
        }),
      }),
    };
  },
};
