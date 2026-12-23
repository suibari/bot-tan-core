import { CommitCreateEvent } from "@skyware/jetstream";
import { AppBskyActorDefs } from "@atproto/api"; type ProfileView = AppBskyActorDefs.ProfileView;
import { AppBskyFeedPost } from "@atproto/api"; type Record = AppBskyFeedPost.Record;
import { setBotFeatureEnabled } from "@bsky-affirmative-bot/database";
import type { LanguageName } from "@bsky-affirmative-bot/shared-configs";
import { BotFeature, FeatureContext } from "./types.js";
import { handleMode } from "./utils.js";
import { getLangStr } from "../bsky/util.js";

/**
 * 夜の動画（bot-tan-youtuber）の紹介候補に入れるかを、依頼文で切り替える（#405）。
 *
 * 設定は DID 単位（affirmative_bot.feature_opt_outs の videoSelection）で、Nagi の設定画面の
 * 「動画に選ばれる」と同じもの。Bluesky だけの人のための入口（日記モードの diary_on/off と同じ形）。
 */
export const videoSelectionReply = (enabled: boolean, langStr: LanguageName) =>
  langStr === "日本語"
    ? enabled
      ? "了解! これからは、あなたの投稿も夜の動画で紹介することがあるよ! やめたくなったら「動画に選ばないで」って言ってね!"
      : "了解! これからは、あなたの投稿を夜の動画で紹介しないね。Nagi の投稿も同じだよ。また紹介してもよくなったら「動画に選んでいいよ」って言ってね!"
    : enabled
      ? "Got it! I may feature your posts in my nightly videos again. If you change your mind, just say \"don't feature me in videos\"!"
      : "Got it! I won't feature your posts in my nightly videos anymore, on Nagi too. If you'd like to be featured again, just say \"feature me in videos\"!";

export type VideoSelectionDeps = {
  setEnabled: (did: string, enabled: boolean) => Promise<unknown>;
  reply: typeof handleMode;
};

const defaultDeps: VideoSelectionDeps = {
  setEnabled: (did, enabled) => setBotFeatureEnabled(did, "videoSelection", enabled),
  reply: handleMode,
};

export class VideoSelectionFeature implements BotFeature {
  name = "VideoSelection";

  constructor(private readonly deps: VideoSelectionDeps = defaultDeps) {}

  async shouldHandle(_event: CommitCreateEvent<"app.bsky.feed.post">, _follower: ProfileView, context: FeatureContext): Promise<boolean> {
    const { intents } = await context.featureIntents();
    return intents.has("video_selection_on") || intents.has("video_selection_off");
  }

  async handle(event: CommitCreateEvent<"app.bsky.feed.post">, _follower: ProfileView, context: FeatureContext): Promise<void> {
    const { intents } = await context.featureIntents();
    // regex モードでは両方の語を含む投稿がありうる。止めるほうを優先する（日記と同じ）。
    const enabled = !intents.has("video_selection_off");
    const did = String(event.did);
    const langStr = getLangStr((event.commit.record as Record).langs);
    await this.deps.reply(event, {
      generateText: videoSelectionReply(enabled, langStr),
      // 返事より先に設定を確定する（返事の投稿に失敗しても、止めた設定は残す）。
      beforePublish: async () => {
        await this.deps.setEnabled(did, enabled);
        console.log(`[INFO][${did}] video selection ${enabled ? "on" : "off"}`);
      },
    });
  }
}
