import type { LanguageName, UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import type { MisskeyNote } from "./misskey/types.js";

/** 機能へ渡す、処理中のノートと投稿者の情報 */
export interface FediNoteContext {
  note: MisskeyNote;
  /** `fedi_followers.user_id`（`<host>:<Misskey のユーザーID>`） */
  userId: string;
  acct: string;
  text: string;
  languageName: LanguageName;
  displayName: string;
}

/**
 * 生成側へ渡すユーザー情報。`follower` は Bluesky の ProfileView 互換で、生成側が読むのは
 * 表示名とハンドルだけ。`did` には Fediverse の ID を入れるので、Bluesky の DID と混ざらない。
 */
export function toUserInfo(
  context: FediNoteContext,
  extra: Omit<Partial<UserInfoGemini>, "follower" | "langStr"> = {},
): UserInfoGemini {
  return {
    follower: {
      did: context.userId,
      handle: context.acct,
      displayName: context.displayName,
    } as UserInfoGemini["follower"],
    langStr: context.languageName,
    ...extra,
  };
}
