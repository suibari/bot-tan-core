import { AtpAgent } from "@atproto/api";
import { assertExternalAccountAccessAllowed } from "@bsky-affirmative-bot/shared-configs/externalAccountAccess";

import { resolvePdsUrl } from "./media.js";

const BLUESKY_ENTRYWAY = "https://bsky.social";
const LOGIN_ERROR_CODES = new Set(["AccountDeactivated", "AccountTakedown", "InvalidPassword", "RateLimitExceeded"]);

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
  return value ? httpsOrigin(value) : BLUESKY_ENTRYWAY;
}

function httpsOrigin(value: string): string {
  const message = "BOT_PDS_URL and the bot DID service must be https origins";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(message);
  }
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error(message);
  }
  return url.origin;
}

/** bot が読み取りに使う AppView。 */
export const BSKY_APPVIEW_PROXY = "did:web:api.bsky.app#bsky_appview" as const;

export function createBotAgent(
  { identifier, password, service = botPdsServiceUrl() }: BotAgentOptions,
  { resolvePds = resolvePdsUrl, fetch: send = globalThis.fetch } = {},
) {
  const serviceOrigin = httpsOrigin(service);
  let canonicalOrigin: string | undefined;
  let loginPromise: Promise<void> | undefined;
  const agent: AtpAgent = new AtpAgent({
    service: serviceOrigin,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!canonicalOrigin || (url.origin !== serviceOrigin && url.origin !== canonicalOrigin)) {
        throw new Error("Bot PDS request destination could not be verified");
      }
      const response = await send(input, { ...init, redirect: "error" });
      if (
        response.ok &&
        (url.pathname === "/xrpc/com.atproto.server.refreshSession" ||
          url.pathname === "/xrpc/com.atproto.server.getSession")
      ) {
        // 固定 SDK は違う DID の更新結果を使わないが、旧セッションを残すことがある。
        const data = await response.clone().json().catch(() => null) as { did?: unknown } | null;
        if (data?.did !== identifier) {
          await response.body?.cancel();
          canonicalOrigin = undefined;
          agent.sessionManager.session = undefined;
          throw new Error("Bot session response DID did not match");
        }
      }
      return response;
    },
    persistSession: (_event, session) => {
      if (!session) return;
      if (session.did !== identifier ||
          (agent.pdsUrl && agent.pdsUrl.href !== `${canonicalOrigin}/`)) {
        canonicalOrigin = undefined;
        agent.sessionManager.session = undefined;
        throw new Error("Bot session DID or PDS did not match the verified identity");
      }
    },
  });
  // app.bsky.* の読み取りは PDS から AppView に中継する。
  agent.configureProxy(BSKY_APPVIEW_PROXY);

  async function loginOnce() {
    assertBotPdsAccessAllowed();
    if (!identifier?.startsWith("did:") || !password) {
      throw new Error("Bot DID and app password are required");
    }

    canonicalOrigin = undefined;
    agent.sessionManager.session = undefined;
    let origin: string;
    try {
      origin = httpsOrigin(await resolvePds(identifier, { forCredentials: true }));
    } catch {
      throw new Error("Bot DID PDS could not be verified");
    }
    // Bluesky の共通入口だけは Bluesky 管理下のアカウント PDS と異なる。
    const blueskyHosted = serviceOrigin === BLUESKY_ENTRYWAY &&
      new URL(origin).host.endsWith(".bsky.network");
    if (origin !== serviceOrigin && !blueskyHosted) {
      throw new Error("Configured bot PDS does not match the bot DID");
    }
    canonicalOrigin = origin;

    try {
      await agent.login({ identifier, password });
    } catch (error) {
      canonicalOrigin = undefined;
      const failure = error as { status?: unknown; error?: unknown } | null;
      const status = typeof failure?.status === "number" ? ` (HTTP ${failure.status})` : "";
      const code = typeof failure?.error === "string" && LOGIN_ERROR_CODES.has(failure.error)
        ? ` ${failure.error}`
        : "";
      throw new Error(`Bot PDS login failed${status}${code}`);
    }
    console.log("[INFO] Created new AT Protocol session.");
  }

  function login() {
    return (loginPromise ??= loginOnce().finally(() => {
      loginPromise = undefined;
    }));
  }

  async function createOrRefreshSession() {
    if (loginPromise || !canonicalOrigin || !agent.hasSession) {
      await login();
      return;
    }
    // CredentialSession が refresh token の選択と前後の DID の照合を行う。
    await agent.getTimeline();
  }

  return { agent, login, createOrRefreshSession };
}
