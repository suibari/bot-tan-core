import type { ScheduledPostReaction } from "@bsky-affirmative-bot/bot-brain";
import type { EmojiCaption } from "@bsky-affirmative-bot/bot-brain/emoji-caption";
import type { MisskeyEmojiDetailed, MisskeyNote } from "./misskey/types.js";

export type ParsedReaction =
  | { kind: "unicode"; emoji: string }
  /** host が null ならローカル（misskey.io）の絵文字 */
  | { kind: "custom"; name: string; host: string | null };

const CUSTOM_REACTION = /^:([\w+-]+)(?:@([^:]+))?:$/;

/**
 * Misskey のリアクション文字列を分ける。`:name@.:` はローカル、`:name@host:` は他サーバ、
 * それ以外は Unicode の絵文字。
 */
export function parseReaction(reaction: string): ParsedReaction {
  const match = CUSTOM_REACTION.exec(reaction.trim());
  if (!match) return { kind: "unicode", emoji: reaction.trim() };
  const host = match[2] && match[2] !== "." ? match[2] : null;
  return { kind: "custom", name: match[1]!, host };
}

export interface ReactionEmojiDeps {
  /** ローカルのカスタム絵文字（emoji エンドポイント） */
  lookupLocalEmoji: (name: string) => Promise<MisskeyEmojiDetailed | undefined>;
  /** 画像を読む。読めなければ undefined */
  fetchImage: (url: string) => Promise<{ buffer: Buffer; mimeType: string } | undefined>;
  /** 画像から文字・絵柄・連想語を読み取る（bot-brain の captionEmoji） */
  caption: (input: {
    name: string;
    image?: { buffer: Buffer; mimeType: string };
  }) => Promise<EmojiCaption>;
}

const MAX_CACHE = 500;

/**
 * 生成へ渡すリアクションの資料を作る。カスタム絵文字は名前がローマ字のことが多いので、
 * Nagi の EmojiCaptionWorker と同じく画像を読ませて意味の手掛かりにする。
 * 読み取りは同じ絵文字なら使い回す（定期ポストには同じ絵文字が何件も付く）。
 * 読み取りに失敗しても名前とタグだけで返す。
 */
export class ReactionEmojiDescriber {
  private readonly cache = new Map<string, ScheduledPostReaction>();

  constructor(private readonly deps: ReactionEmojiDeps) {}

  async describe(reaction: string, note: Pick<MisskeyNote, "reactionEmojis">): Promise<ScheduledPostReaction> {
    const parsed = parseReaction(reaction);
    if (parsed.kind === "unicode") return { emoji: parsed.emoji };

    const key = `${parsed.name}@${parsed.host ?? "."}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    if (parsed.host) {
      return this.describeCustom(key, parsed.name, note.reactionEmojis?.[`${parsed.name}@${parsed.host}`], [], false);
    }
    const emoji = await this.deps.lookupLocalEmoji(parsed.name).catch(() => undefined);
    return emoji ? this.describeLocal(emoji) : this.describeCustom(key, parsed.name, undefined, [], false);
  }

  /** ローカルの絵文字（emoji エンドポイントで引いたもの）。自動リアクションの候補にも使う */
  async describeLocal(emoji: MisskeyEmojiDetailed): Promise<ScheduledPostReaction> {
    const key = `${emoji.name}@.`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const aliases = (emoji.aliases ?? []).map((alias) => alias.trim()).filter(Boolean).slice(0, 8);
    return this.describeCustom(key, emoji.name, emoji.url, aliases, Boolean(emoji.isSensitive));
  }

  private async describeCustom(
    key: string,
    name: string,
    url: string | undefined,
    aliases: string[],
    sensitive: boolean,
  ): Promise<ScheduledPostReaction> {
    // センシティブな絵文字の画像はモデルへ見せない
    const image = url && !sensitive ? await this.deps.fetchImage(url).catch(() => undefined) : undefined;
    let caption: EmojiCaption | undefined;
    try {
      caption = await this.deps.caption({ name, ...(image ? { image } : {}) });
    } catch (error) {
      console.warn(`[WARN][FEDI][REACTION] caption failed for ${key}:`, error instanceof Error ? error.message : error);
    }

    const described: ScheduledPostReaction = {
      customEmoji: {
        name,
        ...(aliases.length ? { aliases } : {}),
        ...(caption?.text ? { imageText: caption.text } : {}),
        ...(caption?.description ? { picture: caption.description } : {}),
        ...(caption?.keywords.length ? { keywords: caption.keywords } : {}),
      },
    };
    // 読み取りに失敗したときは覚えない（次の機会に読み直す）
    if (caption) {
      if (this.cache.size >= MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, described);
    }
    return described;
  }
}
