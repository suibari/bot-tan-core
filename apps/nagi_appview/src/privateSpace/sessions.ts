import type { SpaceTarget } from "./spaceClient.js";

/**
 * 本人ごとの space credential。メモリにだけ持つ。
 *
 * credential は最長1時間で、結び付いた鍵もプロセスごとに作り直す（spaceClient.ts）。
 * 再起動で失っても、次にクライアントが開いたときに delegation token から取り直す。
 */
export type SpaceSession = { target: SpaceTarget; credential: string; expiresAt: Date };

/** 期限ぎりぎりの credential で読みに行って途中で切れないよう、早めに無効扱いにする。 */
const EXPIRY_MARGIN_MS = 60_000;

const sessions = new Map<string, SpaceSession>();

export function setSpaceSession(did: string, session: SpaceSession) {
  sessions.set(did, session);
}

export function getSpaceSession(did: string, now = Date.now()): SpaceSession | undefined {
  const session = sessions.get(did);
  if (!session) return undefined;
  if (session.expiresAt.getTime() - EXPIRY_MARGIN_MS <= now) {
    sessions.delete(did);
    return undefined;
  }
  return session;
}

export function forgetSpaceSession(did: string) {
  sessions.delete(did);
}
