import { registerNagiAccount } from "@bsky-affirmative-bot/database";
import { NAGI, NAGI_TERMS_VERSION } from "@bsky-affirmative-bot/nagi-lexicon";
import { prioritizeReconcile } from "../ingest/reconcileWorker.js";

/**
 * 本人の利用登録（com.suibari.nagi.register）。呼べるのは service auth で本人と確かめた DID だけ。
 *
 * 登録より前に PDS へ書かれたレコード（初回サインインで作る profile など）は取り込みで
 * 捨てているので、新しく登録した人はリポジトリ照合を優先で回して拾い直す。
 */
export async function registerViewer(
  did: string,
  reconcile: (did: string) => void = prioritizeReconcile,
): Promise<{ registered: true; created: boolean }> {
  const { created } = await registerNagiAccount(did, {
    termsVersion: NAGI_TERMS_VERSION,
    profileUri: `at://${did}/${NAGI.profile}/self`,
  });
  if (created) reconcile(did);
  return { registered: true, created };
}
