import { AtpAgent } from "@atproto/api";
import { assertExternalAccountAccessAllowed } from "@bsky-affirmative-bot/shared-configs/externalAccountAccess";

export type BotAgentOptions = {
  identifier: string | undefined;
  password: string | undefined;
  service?: string;
};

/** 開発用DBと本番PDSを同時に使っても、botの投稿だけが本番へ漏れないようにする。 */
export function assertBotPdsAccessAllowed(
  env: { NODE_ENV?: string; ALLOW_DEV_BOT_PDS_WRITES?: string } = {
    NODE_ENV: process.env.NODE_ENV,
    ALLOW_DEV_BOT_PDS_WRITES: process.env.ALLOW_DEV_BOT_PDS_WRITES,
  },
) {
  assertExternalAccountAccessAllowed("Bot PDS login", "ALLOW_DEV_BOT_PDS_WRITES", env);
}

/**
 * botたんのアカウントがある PDS。createSession はここへ送る。
 * 自前の PDS へ移したら BOT_PDS_URL を変える（bsky-bot と nagi-bot は同じアカウントなので共通）。
 * 移行後に bsky.social のままだと、元の PDS が AccountDeactivated を返してログインできない。
 */
export function botPdsServiceUrl(
  env: { BOT_PDS_URL?: string } = { BOT_PDS_URL: process.env.BOT_PDS_URL },
): string {
  const value = env.BOT_PDS_URL?.trim();
  if (!value) return "https://bsky.social";
  const url = new URL(value);
  if (url.protocol !== "https:") {
    throw new Error(`BOT_PDS_URL must be https: ${value}`);
  }
  return url.origin;
}

/** bot が読み取りに使う AppView。 */
export const BSKY_APPVIEW_PROXY = "did:web:api.bsky.app#bsky_appview" as const;

export function createBotAgent({
  identifier,
  password,
  service = botPdsServiceUrl(),
}: BotAgentOptions) {
  const agent = new AtpAgent({ service });
  // app.bsky.* の読み取りを AppView へ中継させる。bsky.social の PDS はヘッダー無しでも中継するが、
  // 自前の PDS（Tranquil）は atproto-proxy が無いと MethodNotImplemented を返す（2026-12-04 移行時）。
  // com.atproto.repo.* などの書き込みは、ヘッダーがあっても PDS 自身が処理する。
  agent.configureProxy(BSKY_APPVIEW_PROXY);
  let accessJwt: string | null = null;
  let refreshJwt: string | null = null;

  async function login() {
    assertBotPdsAccessAllowed();
    if (!identifier || !password) {
      throw new Error("Bot identifier and app password are required");
    }

    const response = await agent.login({ identifier, password });
    accessJwt = response.data.accessJwt;
    refreshJwt = response.data.refreshJwt;
    console.log("[INFO] Created new AT Protocol session.");
  }

  async function createOrRefreshSession() {
    if (!accessJwt && !refreshJwt) {
      await login();
      return;
    }

    try {
      await agent.getTimeline();
    } catch (error: any) {
      if (
        error?.response?.data?.error === "ExpiredToken" ||
        error?.message?.includes("ExpiredToken")
      ) {
        const refresh = await agent.com.atproto.server.refreshSession();
        accessJwt = refresh.data.accessJwt;
        refreshJwt = refresh.data.refreshJwt;
        console.log("[INFO] Refreshed expired AT Protocol session.");
        return;
      }

      throw error;
    }
  }

  return { agent, login, createOrRefreshSession };
}
