import { config } from "../config.js";
import {
  enqueueIndexerRequest,
  takeIndexerRequests,
} from "../indexerRequests.js";
import {
  ClientRebuildScheduler,
  parseClientRebuildMinIntervalMs,
} from "./clientRebuildScheduler.js";

const articleRebuildScheduler = new ClientRebuildScheduler({
  minIntervalMs: parseClientRebuildMinIntervalMs(),
});

/**
 * 記事の変更でクライアントの再ビルドを頼む。
 *
 * 間引きの状態は indexer だけが持つ。API プロセス（#274）は DB に積み、indexer の
 * drainClientRebuildRequests が拾う。積むのに失敗したら数回だけやり直し、それでも
 * 駄目なら諦める（取り込みは済んでいるので、呼び出し元へは投げない）。
 */
export async function requestArticleClientRebuild(
  reason: string,
): Promise<"requested" | "coalesced" | "queued" | "failed"> {
  if (config.role !== "api") return articleRebuildScheduler.notify(reason);
  for (let attempt = 1; ; attempt++) {
    try {
      await enqueueIndexerRequest("client_rebuild", "article", reason);
      return "queued";
    } catch (error) {
      if (attempt >= 3) {
        // 取り込みは済んでいるので投げない。次の記事の変更で再ビルドされる。
        console.error("[ERROR][DEPLOY_HOOK] failed to queue rebuild:", error);
        return "failed";
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
}

/** indexer の tick。API プロセスが積んだ再ビルドの依頼を間引きへ渡す。 */
export async function drainClientRebuildRequests(): Promise<void> {
  for (const { payload } of await takeIndexerRequests("client_rebuild"))
    await articleRebuildScheduler.notify(payload || "blog article (api)");
}
