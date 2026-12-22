/**
 * Misskey API の応答のうち、このbotが読む項目だけ。
 * misskey.io は本家から派生した版（2025.4.1-io）なので、本家の型パッケージに合わせず
 * 実際に使う項目だけを持つ。
 */

export type MisskeyVisibility = "public" | "home" | "followers" | "specified";

export interface MisskeyUserLite {
  id: string;
  username: string;
  /** 同じサーバのユーザーは null */
  host: string | null;
  name: string | null;
  isBot?: boolean;
  /** リモートのユーザーだけに付く。同じサーバ（misskey.io）のユーザーには無い */
  instance?: { softwareName?: string | null } | null;
}

export interface MisskeyUserDetailed extends MisskeyUserLite {
  description: string | null;
  isSuspended?: boolean;
  isLocked?: boolean;
}

export interface MisskeyNote {
  id: string;
  createdAt: string;
  userId: string;
  user: MisskeyUserLite;
  text: string | null;
  cw: string | null;
  visibility: MisskeyVisibility;
  /** 公開範囲とは別に、投稿をローカルインスタンス内に制限する。 */
  localOnly: boolean;
  replyId: string | null;
  renoteId: string | null;
  /** メンション先のユーザーID */
  mentions?: string[];
  /** 公開範囲が specified（ダイレクト）のときの宛先のユーザーID */
  visibleUserIds?: string[];
  reply?: { userId: string } | null;
  files?: MisskeyDriveFile[];
  /** 他サーバのカスタム絵文字の画像。キーは `name@host`。ローカルの絵文字は載らない */
  reactionEmojis?: Record<string, string>;
  /** リアクションごとの件数。キーは Unicode か `:name@.:` / `:name@host:` */
  reactions?: Record<string, number>;
}

/**
 * main チャンネルの通知のうち、botたんのノートへのリアクション。
 * `reaction` は Unicode の絵文字か `:name@.:`（ローカル）/ `:name@host:`（他サーバ）。
 */
export interface MisskeyReactionNotification {
  id: string;
  type: "reaction";
  createdAt: string;
  userId: string;
  user: MisskeyUserLite;
  note: MisskeyNote;
  reaction: string;
}

/** emoji エンドポイントの応答（ローカルのカスタム絵文字1件） */
export interface MisskeyEmojiDetailed {
  name: string;
  aliases: string[];
  url: string;
  isSensitive?: boolean;
  /** 他サーバへ連合しない絵文字。リモートのノートには付けられない */
  localOnly?: boolean;
  /** 空でなければ、そのロールの人しかリアクションに使えない */
  roleIdsThatCanBeUsedThisEmojiAsReaction?: string[];
}

export interface MisskeyDriveFile {
  url: string;
  type: string;
  isSensitive: boolean;
}

export interface MisskeyFollowing {
  id: string;
  followerId: string;
  /** users/followers は詳細付きで返す。古い版に備えて description が無い場合も考える */
  follower?: MisskeyUserDetailed;
}
