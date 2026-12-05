import type { MisskeyNote, MisskeyUserDetailed } from "../src/misskey/types.js";

export const BOT_ID = "bot0";

export function note(overrides: Partial<MisskeyNote> = {}): MisskeyNote {
  return {
    id: "n1",
    createdAt: "2026-11-22T00:00:00.000Z",
    userId: "alice",
    user: { id: "alice", username: "alice", host: null, name: "アリス", isBot: false },
    text: "今日はケーキを焼いたよ",
    cw: null,
    visibility: "public",
    localOnly: false,
    replyId: null,
    renoteId: null,
    mentions: [],
    reply: null,
    ...overrides,
  };
}

export function user(overrides: Partial<MisskeyUserDetailed> = {}): MisskeyUserDetailed {
  return {
    id: "alice",
    username: "alice",
    host: null,
    name: "アリス",
    isBot: false,
    description: "ケーキが好き",
    ...overrides,
  };
}
