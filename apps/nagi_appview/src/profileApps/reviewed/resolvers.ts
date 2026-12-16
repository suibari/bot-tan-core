import { NAGI_STANDARD_SITE_URL } from "@bsky-affirmative-bot/nagi-lexicon";
import { parseRecordUri } from "../../ingest/recordUri.js";
import { DID } from "../../util/pds.js";
import { blobPath, cleanText } from "../define.js";
import type { Resolver, ReviewedRecord } from "./define.js";

const DOCUMENT = "site.standard.document";
const PUBLICATION = "site.standard.publication";
const DECLARATION = "org.tangled.repo.declaration";
const MANIFEST = "org.tangled.repo.manifest";
const MAX_REPOS = 3;
const REPO_CANDIDATES = 10;

/** 公開範囲の印があるなら public だけを通す。知らない値は限定公開とみなす。 */
const isPublic = (visibility: unknown) =>
  visibility === undefined || visibility === "public";

const hasLabels = (labels: any) =>
  labels !== undefined && !(Array.isArray(labels?.values) && !labels.values.length);

const publicationUrl = (value: unknown): URL | undefined => {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    ? url
    : undefined;
};

/** 発行物の URL と記事の path をつなぐ。発行物の外へ出る path は使わない。 */
export function documentUrl(base: URL, path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/")) return undefined;
  const root = base.pathname.replace(/\/+$/, "");
  const raw = `${base.origin}${root}${path}`;
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  return url.origin === base.origin && url.pathname.startsWith(`${root}/`)
    ? url.href
    : undefined;
}

const standardBlog: Resolver = async ({ actor, now, recent, list, verifyPublication }) => {
  const [documents, publicationRecords] = await Promise.all([
    list(DOCUMENT, 100),
    list(PUBLICATION, 100),
  ]);
  const publications = new Map(publicationRecords.map((record) => [record.uri, record]));
  const allowed = ({ show, check }: ReviewedRecord, publication?: ReviewedRecord) =>
    publication !== undefined &&
    // 仕様の既定は true だが、明示したものだけを公開の意思とみなす（PROFILE-18）。
    publication.check.preferences?.showInDiscover === true &&
    isPublic(publication.check.visibility) &&
    !hasLabels(publication.check.labels) &&
    (check.preferences?.showInDiscover ?? true) === true &&
    isPublic(check.visibility) &&
    !hasLabels(check.labels) &&
    check.nagi === undefined &&
    publicationUrl(publication.show.url)?.origin !== NAGI_STANDARD_SITE_URL &&
    Date.parse(show.publishedAt) <= now.getTime();
  const latest = documents
    .flatMap((document) => {
      const publication = publications.get(document.check.site);
      const usedAt = recent(document.show.publishedAt);
      const title = cleanText(document.show.title);
      return usedAt && title && allowed(document, publication)
        ? [{ document, publication: publication!, usedAt, title }]
        : [];
    })
    .sort((a, b) => b.usedAt.localeCompare(a.usedAt))[0];
  if (!latest) return undefined;
  const { document, publication, usedAt, title } = latest;
  return {
    usedAt,
    content: async () => {
      const base = publicationUrl(publication.show.url);
      const href = base && documentUrl(base, document.show.path);
      const verified = href && (await verifyPublication(base, publication.uri));
      const cover = blobPath(actor.did, document.show.coverImage);
      return {
        items: [
          {
            text: title,
            ...(verified ? { href, detail: base.host } : {}),
            ...(cover ? { image: { url: cover, alt: "" } } : {}),
          },
        ],
      };
    },
  };
};

/**
 * Tangled は、持ち主の宣言（rkey がURLの名前）と、リポジトリの DID にある manifest の
 * 両方が一致するものだけを公開する。旧形式の sh.tangled.repo は改名・削除のあとも残るので読まない。
 */
const tangledRepos: Resolver = async ({ actor, recent, list, get }) => {
  const candidates = (await list(DECLARATION, 100))
    .flatMap(({ uri, show, check }) => {
      const usedAt = recent(show.createdAt);
      const slug = parseRecordUri(uri)?.rkey;
      return usedAt && slug && typeof check.repo === "string" && DID.test(check.repo)
        ? [{ usedAt, slug, repo: check.repo }]
        : [];
    })
    .sort((a, b) => b.usedAt.localeCompare(a.usedAt))
    .slice(0, REPO_CANDIDATES);
  const manifests = await Promise.allSettled(
    candidates.map(({ repo }) => get(`at://${repo}/${MANIFEST}/self`, MANIFEST)),
  );
  const repos = candidates
    .flatMap(({ usedAt, slug }, index) => {
      const result = manifests[index];
      const manifest = result.status === "fulfilled" ? result.value : undefined;
      const name = cleanText(manifest?.show.declaration?.name);
      return manifest &&
        manifest.show.declaration?.owner === actor.did &&
        name.toLowerCase() === slug &&
        isPublic(manifest.check.visibility) &&
        manifest.check.source === undefined
        ? [{ usedAt, slug, name, description: cleanText(manifest.show.description) }]
        : [];
    })
    .slice(0, MAX_REPOS);
  if (!repos.length) {
    // リポジトリの置き場所が落ちているだけのときに、使っていないと判定しない。
    const failed = manifests.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    return undefined;
  }
  return {
    usedAt: repos[0].usedAt,
    content: () => ({
      items: repos.map(({ slug, name, description }) => ({
        text: name,
        ...(description ? { detail: description } : {}),
        href: `https://tangled.org/${actor.did}/${encodeURIComponent(slug)}`,
      })),
    }),
  };
};

export const RESOLVERS = { standardBlog, tangledRepos };
export type ResolverName = keyof typeof RESOLVERS;
