/**
 * botたんの短文のひとりごと（Nagi だけ）にカスタム絵文字を入れる（#433）。
 *
 * publishScheduledPost が kind === "monologue" のときだけ呼ぶ。おはよう・気まぐれ・おやすみ・
 * 返信には入れない。
 *
 * 1. 生成時に付いた Unicode の絵文字（30%で1個）を外した本文で、AppView に候補を聞く
 *    （`/internal/emoji/suggest`。解説のある一覧の絵文字だけ、botたんのミュートは除く）。
 * 2. bot_brain の decorateMonologueEmojis でモデルに 0〜5 個選ばせ、日英の両方へ同じ `:name:` を
 *    差し込ませる。検査はそちらで済む。
 * 3. 1個以上入ったときだけ、その本文（Unicode の絵文字なし）で出す。入らなかった・候補が無い・
 *    どこかで失敗したときは、元の本文（Unicode の絵文字はそのまま）で出す。投稿は止めない。
 *
 * 本文はログに出さない（出すのは理由・個数・絵文字の名前だけ）。候補の名前（`candidateNames`）は
 * 選ばなかった回の妥当性を後から確かめるために残す。解説の文面は出さない。
 */
import {
  decorateMonologueEmojis,
  isMonologueEmojiRouteLocal,
  isOllamaConfigured,
  removeUnicodeEmoji,
  type MonologueEmojiCandidate,
  type MonologueEmojiDecoration,
  type MonologueTexts,
} from "@bsky-affirmative-bot/bot-brain";
import { suggestMonologueEmojis } from "./appviewInternal.js";

const LOG_PREFIX = "[nagi-monologue-emoji]";

export type DecoratedMonologue = MonologueTexts & {
  /** 同名の別絵文字に解決させないため、投稿時に preferredUri として渡す。 */
  emojis: Array<{ name: string; uri: string }>;
};

export type MonologueEmojiDeps = {
  available(): boolean;
  suggest(text: string): Promise<MonologueEmojiCandidate[]>;
  decorate(
    base: MonologueTexts,
    candidates: readonly MonologueEmojiCandidate[],
  ): Promise<MonologueEmojiDecoration>;
};

export function isMonologueEmojiEnabled(
  raw = process.env.NAGI_MONOLOGUE_EMOJI_ENABLED,
) {
  return raw === undefined || raw === "" || !/^(0|false|off|no)$/i.test(raw);
}

const defaultDeps: MonologueEmojiDeps = {
  available: () =>
    isMonologueEmojiEnabled() && isOllamaConfigured() && isMonologueEmojiRouteLocal(),
  suggest: suggestMonologueEmojis,
  decorate: decorateMonologueEmojis,
};

/** 飾れたら飾った本文を、飾れなければ undefined を返す。投げない。 */
export async function decorateMonologue(
  texts: MonologueTexts,
  deps: MonologueEmojiDeps = defaultDeps,
): Promise<DecoratedMonologue | undefined> {
  // 候補を取れた後に失敗したときも、何を候補に見ていたかを残す。
  let candidateNames: string[] | undefined;
  try {
    if (!deps.available()) return undefined;
    const base = {
      textJa: removeUnicodeEmoji(texts.textJa),
      textEn: removeUnicodeEmoji(texts.textEn),
    };
    if (!base.textJa || !base.textEn) return undefined;
    const candidates = await deps.suggest(base.textJa);
    candidateNames = candidates.map(({ name }) => name);
    const result = await deps.decorate(base, candidates);
    if (!result.ok) {
      console.info(LOG_PREFIX, {
        event: "skipped",
        reason: result.reason,
        candidates: candidates.length,
        candidateNames,
      });
      return undefined;
    }
    console.info(LOG_PREFIX, {
      event: "decorated",
      candidates: candidates.length,
      candidateNames,
      emojis: result.emojis.map(({ name }) => name),
    });
    return {
      textJa: result.textJa,
      textEn: result.textEn,
      emojis: result.emojis.map(({ name, uri }) => ({ name, uri })),
    };
  } catch (error) {
    // 本文を含みうるので、エラーは名前と先頭だけにする。
    console.warn(LOG_PREFIX, {
      event: "failed",
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
      ...(candidateNames ? { candidates: candidateNames.length, candidateNames } : {}),
    });
    return undefined;
  }
}
