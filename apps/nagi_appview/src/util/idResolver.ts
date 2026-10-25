import { IdResolver } from "@atproto/identity";
import { plcDirectoryUrl } from "@bsky-affirmative-bot/shared-configs";

let resolver: IdResolver | undefined;

/**
 * AppView 全体で共有する DID リゾルバ。PLC の向き先は PLC_DIRECTORY_URL に従う。
 * dotenv より先に env を読まないよう、初回呼び出し時に作る。
 */
export const idResolver = (): IdResolver =>
  (resolver ??= new IdResolver({ plcUrl: plcDirectoryUrl() }));
