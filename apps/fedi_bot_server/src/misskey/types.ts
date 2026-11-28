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
  reply?: { userId: string } | null;
  files?: MisskeyDriveFile[];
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
