import type { LocalizedText } from "@bsky-affirmative-bot/nagi-lexicon";
import type { PublicRecord } from "../../util/publicRecords.js";
import type { AppActor, AppContext, AppUse, PdsAppDefinition } from "../define.js";
import type { ResolverName } from "./resolvers.js";

type Fields = {
  /** 出してよい項目（リンクや日時の材料を含む）。 */
  show: readonly string[];
  /** 出してよいかを確かめるためだけの項目。値を出してはならない。 */
  check: readonly string[];
};

export type ReviewedApp = {
  id: string;
  name: LocalizedText;
  /** 設定のスイッチに添える、出る内容の説明。 */
  description: LocalizedText;
  /** 公式サイト。特定のサービスに限らないものは省く。 */
  url?: string;
  resolver: ResolverName;
  /** 読んでよいレコードと項目。ここに無いものは resolver に渡らない。 */
  records: Readonly<Record<string, Fields>>;
  review: { date: string; reference: string };
};

export type ReviewedRecord = {
  uri: string;
  show: Record<string, any>;
  check: Record<string, any>;
};

/** resolver に渡す読み取り口。許可した項目だけを、用途ごとに分けて渡す。 */
export type ReviewedContext = {
  actor: AppActor;
  now: Date;
  recent: AppContext["recent"];
  verifyPublication: AppContext["verifyPublication"];
  list(collection: string, limit: number): Promise<ReviewedRecord[]>;
  get(uri: unknown, collection: string): Promise<ReviewedRecord | undefined>;
};
export type Resolver = (context: ReviewedContext) => Promise<AppUse | undefined>;

const pick = (value: Record<string, any>, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (Object.hasOwn(value, name) ? [[name, value[name]]] : [])),
  );

export function reviewedContext(
  context: AppContext,
  records: ReviewedApp["records"],
): ReviewedContext {
  const fieldsOf = (collection: string): Fields => {
    if (!Object.hasOwn(records, collection))
      throw new Error(`${collection} is not in the allowlist`);
    return records[collection];
  };
  const project = ({ uri, value }: PublicRecord, fields: Fields): ReviewedRecord => ({
    uri,
    show: pick(value, fields.show),
    check: pick(value, fields.check),
  });
  return {
    actor: context.actor,
    now: context.now,
    recent: context.recent,
    verifyPublication: context.verifyPublication,
    list: async (collection, limit) => {
      const fields = fieldsOf(collection);
      return (await context.list(collection, limit)).map((record) =>
        project(record, fields),
      );
    },
    get: async (uri, collection) => {
      const fields = fieldsOf(collection);
      const record = await context.get(uri, [collection]);
      return record && project(record, fields);
    },
  };
}

export const toDefinition = (
  { id, name, description, url, records }: ReviewedApp,
  resolve: Resolver,
): PdsAppDefinition => ({
  id,
  name,
  description,
  ...(url ? { url } : {}),
  source: "pds",
  optional: true,
  read: (context) => resolve(reviewedContext(context, records)),
});
