import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { listHomeDigestViewers, runHomeDigestForViewer, type HomeDigestRunResult } from "./store.js";

/**
 * おるすばんbotたん（#423）の定期ワーカー。indexer だけで動かす（Push が2本走らないように）。
 *
 * 1人ずつ直列に回す。創作物の判定で共有の Ollama を叩くので並列にしない（startWorkerLoop は重ならない）。
 * 待っている人はいない（要約は次に開いたときに読まれる）ので、即時起動の口は持たない。
 * 要約の作り直しは store.ts の REBUILD_THROTTLE_MS（30分）で間引くので、間隔はそれより短くてよい。
 */
export const HOME_DIGEST_INTERVAL_MS = 5 * 60_000;

export async function homeDigestTick(now: () => Date = () => new Date()): Promise<Record<HomeDigestRunResult | "failed", number>> {
  const counts: Record<HomeDigestRunResult | "failed", number> = {
    disabled: 0,
    unseen: 0,
    waiting: 0,
    delivered: 0,
    throttled: 0,
    unchanged: 0,
    created: 0,
    updated: 0,
    failed: 0,
  };
  for (const did of await listHomeDigestViewers(now())) {
    try {
      counts[await runHomeDigestForViewer(did, now())] += 1;
    } catch (error) {
      counts.failed += 1;
      // DID と本文は出さない。件数だけ。
      console.warn("[WARN][HOME_DIGEST] viewer failed", error instanceof Error ? error.message : error);
    }
  }
  if (counts.created || counts.updated || counts.failed)
    console.info(
      `[HOME_DIGEST] created=${counts.created} updated=${counts.updated} waiting=${counts.waiting} failed=${counts.failed}`,
    );
  return counts;
}

export function startHomeDigestWorker(): NodeJS.Timeout {
  return startWorkerLoop({
    name: "HOME_DIGEST",
    intervalMs: HOME_DIGEST_INTERVAL_MS,
    tick: () => homeDigestTick(),
  });
}
