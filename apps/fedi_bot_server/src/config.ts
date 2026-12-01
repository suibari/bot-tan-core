export interface FediConfig {
  origin: string;
  /** `fedi_followers.user_id` の接頭辞に使うホスト名 */
  host: string;
  token: string;
  dryRun: boolean;
  maxNotesPerMinute: number;
  followerSyncIntervalMs: number;
  /** biorhythm_server から定期ポストを受ける口（FEDI_BOT_SERVER_URL と合わせる） */
  serverPort: number;
  /** 定型文リプライにあわせてカスタム絵文字のリアクションを付けるか（FEDI_AUTO_REACTION=0 で止める） */
  autoReaction: boolean;
  /** 自動リアクションの候補（io でよく使われる絵文字）を作り直す間隔 */
  emojiPoolRefreshMs: number;
}

const positiveInt = (raw: string | undefined, fallback: number, name: string) => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};

export function loadFediConfig(env: Record<string, string | undefined> = process.env): FediConfig {
  const origin = env.FEDI_MISSKEY_ORIGIN?.trim();
  const token = env.FEDI_MISSKEY_TOKEN?.trim();
  if (!origin) throw new Error("FEDI_MISSKEY_ORIGIN is required (e.g. https://misskey.io)");
  if (!token) throw new Error("FEDI_MISSKEY_TOKEN is required");
  const url = new URL(origin);
  return {
    origin: url.origin,
    host: url.host,
    token,
    dryRun: env.FEDI_DRY_RUN === "1" || env.FEDI_DRY_RUN === "true",
    // 初期値は控えめ。試験運用で 429 を見て調整する（docs/fedi-bot.md）
    maxNotesPerMinute: positiveInt(env.FEDI_MAX_NOTES_PER_MINUTE, 10, "FEDI_MAX_NOTES_PER_MINUTE"),
    followerSyncIntervalMs: positiveInt(
      env.FEDI_FOLLOWER_SYNC_INTERVAL_MS,
      60 * 60 * 1000,
      "FEDI_FOLLOWER_SYNC_INTERVAL_MS",
    ),
    serverPort: positiveInt(env.FEDI_BOT_SERVER_PORT, 3005, "FEDI_BOT_SERVER_PORT"),
    autoReaction: !["0", "false"].includes(env.FEDI_AUTO_REACTION?.trim().toLowerCase() ?? ""),
    emojiPoolRefreshMs: positiveInt(
      env.FEDI_EMOJI_POOL_REFRESH_MS,
      6 * 60 * 60 * 1000,
      "FEDI_EMOJI_POOL_REFRESH_MS",
    ),
  };
}

export const fediUserId = (host: string, misskeyUserId: string) => `${host}:${misskeyUserId}`;

export const acctOf = (user: { username: string; host: string | null }) =>
  user.host ? `${user.username}@${user.host}` : user.username;
