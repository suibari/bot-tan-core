import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { agent } from "./agent.js";
import { trackedPutRecord, withoutAppViewProxy } from "@bsky-affirmative-bot/clients";

function getLoggedInBotDid() {
  const loggedInDid = agent.session?.did;
  const configuredDid = process.env.NAGI_BOT_DID;

  if (!loggedInDid) {
    throw new Error("Bot must be logged in before syncing its Nagi profile");
  }

  if (!configuredDid || !/^did:(plc|web):/.test(configuredDid)) {
    throw new Error("NAGI_BOT_DID must be an AT Protocol DID");
  }

  if (configuredDid !== loggedInDid) {
    throw new Error("NAGI_BOT_DID does not match the logged-in Bot account");
  }

  return loggedInDid;
}

export function assertNagiBotIdentity() {
  getLoggedInBotDid();
}

export async function syncNagiBotProfile() {
  const botDid = getLoggedInBotDid();
  // ビューは表示名と自己紹介の控え。テイクダウン中は取れないが、レコードがあれば同期できる（#448）。
  const profileView = await agent.api.app.bsky.actor
    .getProfile({ actor: botDid })
    .then((response) => response.data)
    .catch((error) => {
      console.warn("[WARN][NAGI] Could not read the Bluesky profile view:", error);
      return undefined;
    });

  let bskyProfileRecord: any = {};
  try {
    const response = await withoutAppViewProxy(agent).com.atproto.repo.getRecord({
      repo: botDid,
      collection: "app.bsky.actor.profile",
      rkey: "self",
    });
    bskyProfileRecord = response.data.value;
  } catch (error) {
    console.warn(
      "[WARN][NAGI] Could not read the Bluesky profile record; syncing without its avatar blob.",
      error,
    );
  }

  const displayName =
    bskyProfileRecord.displayName ?? profileView?.displayName ?? profileView?.handle;
  // どちらも読めなければ、いまの Nagi のプロフィールを空で上書きしない。
  if (!displayName) throw new Error("Could not read the bot's Bluesky profile");

  const record = {
    $type: NAGI.profile,
    displayName,
    description: bskyProfileRecord.description ?? profileView?.description,
    avatar: bskyProfileRecord.avatar,
    createdAt: new Date().toISOString(),
  };

  await trackedPutRecord(agent, {
    repo: botDid,
    collection: NAGI.profile,
    rkey: "self",
    validate: false,
    record,
  } as any, "nagi.profile");

  console.log("[INFO][NAGI] Synced Bot Bluesky profile to nagi.profile/self.");
}
