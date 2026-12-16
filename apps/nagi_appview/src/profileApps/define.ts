import type {
  LocalizedText,
  ProfileAppContent,
  ProfileAppLook,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { parseRecordUri } from "../ingest/recordUri.js";
import { resolvePdsUrl } from "../util/pds.js";
import { verifyPublication } from "../util/publicationProof.js";
import {
  publicRecords,
  type PublicRecord,
  type PublicRecordReader,
} from "../util/publicRecords.js";

/**
 * プロフィールの「使っているアプリ」の定義（nagi_client PROFILE-13・PROFILE-14）。
 *
 * 姉妹アプリを足すには、apps/ に定義を1つ書いて registry.ts に並べ、assets/app-icons/<id>.png を置く。
 * ほかの開発元のアプリは、審査済みの一覧（reviewed/apps.ts）に足す。
 * 名前・リンク・アイコン・中身はここから返し、クライアントは共通の部品で描く。
 */
type Common = {
  id: string;
  name: LocalizedText;
  url?: string;
  /** 設定のスイッチに添える、出る内容の説明。 */
  description: LocalizedText;
  /** クライアントの見た目の名前（PROFILE-19）。省略すると標準の見た目。 */
  look?: ProfileAppLook;
  /** 本人が選んだときだけ出すアプリ（PROFILE-17）。審査済みの一覧（reviewed/）だけが付ける。 */
  optional?: true;
};
/** 読み出し時に、AppView の DB だけで判定できるアプリ。 */
export type NagiAppDefinition = Common & {
  source: "nagi";
  read(did: string, now: Date): Promise<AppUse | undefined>;
};
/** 本人の公開 PDS を読むアプリ。判定はワーカーが定期的に行う。 */
export type PdsAppDefinition = Common & {
  source: "pds";
  /**
   * アプリ側の設定で、本人が見せてよいとしているか。判定の保存を待たずに効くよう、プロフィールを
   * 返すたびに呼ぶ。PDS は読まないこと。確かめられなければ投げる（そのアプリを出さない）。
   */
  allowed?(did: string): Promise<boolean>;
  read(context: AppContext): Promise<AppUse | undefined>;
};
export type AppDefinition = NagiAppDefinition | PdsAppDefinition;

/** 使っている証拠。見せられるものが無ければ read は undefined を返す。 */
export type AppUse = {
  usedAt: string;
  /** 表示するときだけ呼ぶ。判定では呼ばない。 */
  content?: () => ProfileAppContent | Promise<ProfileAppContent>;
};

export type AppActor = { did: string; handle: string; pdsUrl: string };

/** これより前にしか使っていないアプリは出さない。 */
export const APP_ACTIVE_MS = 90 * 24 * 60 * 60_000;
/** 端末の時計のずれとして許す幅。これより未来の日時は信じない（いつまでも「最近」に残るため）。 */
const FUTURE_SLACK_MS = 24 * 60 * 60_000;
const TEXT_LIMIT = 500;

/** 直近90日の日時なら ISO 文字列。古い・未来・不正なら undefined。 */
export function recentTime(value: unknown, now: Date): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  const age = now.getTime() - time;
  return age > APP_ACTIVE_MS || age < -FUTURE_SLACK_MS
    ? undefined
    : new Date(time).toISOString();
}

/** recentTime の結果（ISO 文字列）のうち最も新しいもの。 */
export const latest = (
  times: readonly (string | undefined)[],
): string | undefined =>
  times.filter((time) => time !== undefined).sort().at(-1);

export function cleanText(value: unknown, limit = TEXT_LIMIT): string {
  if (typeof value !== "string") return "";
  const chars = [...value.trim()];
  return chars.length > limit
    ? `${chars.slice(0, limit).join("")}…`
    : chars.join("");
}

export const blobPath = (did: string, blob: any): string | undefined => {
  const cid = blob?.ref?.$link;
  return typeof cid === "string"
    ? `/api/blob/${encodeURIComponent(did)}/${encodeURIComponent(cid)}`
    : undefined;
};

export type AppContext = {
  actor: AppActor;
  now: Date;
  /** 本人の PDS にこのコレクションがあるか。 */
  has(collection: string): boolean;
  /** 本人の公開レコードを rkey の新しい順に。コレクションが無ければ PDS を読まない。 */
  list(collection: string, limit: number): Promise<PublicRecord[]>;
  /** AT-URI の公開レコード。collections 以外を指す URI と、無いレコードは undefined。 */
  get(
    uri: unknown,
    collections: readonly string[],
  ): Promise<PublicRecord | undefined>;
  recent(value: unknown): string | undefined;
  /** 発行物のドメインが、その発行物のレコードを指しているか。 */
  verifyPublication(publication: URL, uri: string): Promise<boolean>;
};

export async function createContext(
  actor: AppActor,
  now: Date,
  records: PublicRecordReader = publicRecords,
  resolvePds: (did: string) => Promise<URL> = resolvePdsUrl,
  verify: AppContext["verifyPublication"] = verifyPublication,
): Promise<AppContext> {
  const collections = new Set(await records.collections(actor.pdsUrl, actor.did));
  return {
    actor,
    now,
    has: (collection) => collections.has(collection),
    list: async (collection, limit) =>
      collections.has(collection)
        ? records.list(actor.pdsUrl, actor.did, collection, limit)
        : [],
    get: async (uri, allowed) => {
      const ref = typeof uri === "string" ? parseRecordUri(uri) : undefined;
      if (!ref || !allowed.includes(ref.collection)) return undefined;
      const pds =
        ref.did === actor.did
          ? actor.pdsUrl
          : (await resolvePds(ref.did)).toString();
      return records.get(pds, ref.did, ref.collection, ref.rkey);
    },
    recent: (value) => recentTime(value, now),
    verifyPublication: (publication, uri) => verify(publication, uri),
  };
}
