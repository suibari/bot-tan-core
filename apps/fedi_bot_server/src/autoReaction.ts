import type { AutoReactionCandidate, ScheduledPostReaction } from "@bsky-affirmative-bot/bot-brain";
import { parseReaction } from "./reactionEmoji.js";
import type { MisskeyEmojiDetailed, MisskeyNote } from "./misskey/types.js";
import type { FediNoteContext } from "./noteContext.js";
import type { SendJob } from "./sendQueue.js";

/** 候補にする絵文字の数。Nagi の自動リアクション（よく使われる20 + ランダム20）に合わせる */
export const EMOJI_POOL_SIZE = 40;
/** 同じ人へ続けて付けない数。同じ絵文字が続くと botたん の反応だと透けやすい（Nagi と同じ考え） */
const RECENT_PER_USER = 3;
const MAX_RECENT_USERS = 2_000;
const MAX_DESCRIPTION_CHARS = 100;
const MAX_SUBJECT_CHARS = 1500;

/**
 * 人気のノートに付いたローカルのカスタム絵文字を数え、多い順に名前を返す。
 * io のノートでは、ローカルの絵文字は `:name@.:` で数えられている。
 */
export function tallyLocalEmojis(notes: readonly Pick<MisskeyNote, "reactions">[]): string[] {
  const counts = new Map<string, number>();
  for (const note of notes) {
    for (const [reaction, count] of Object.entries(note.reactions ?? {})) {
      const parsed = parseReaction(reaction);
      if (parsed.kind !== "custom" || parsed.host) continue;
      counts.set(parsed.name, (counts.get(parsed.name) ?? 0) + (Number.isFinite(count) ? count : 0));
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
}

/** botたんが使ってよい絵文字か。センシティブ・ロール限定のものは使わない */
export function isUsableEmoji(emoji: MisskeyEmojiDetailed): boolean {
  if (emoji.isSensitive) return false;
  if (emoji.roleIdsThatCanBeUsedThisEmojiAsReaction?.length) return false;
  return true;
}

/**
 * モデルへ見せる説明。名前はローマ字のことが多く、それだけだと意味を取り違える
 * （Nagi の emojiDescription と同じ考え）。タグ・描かれた文字・絵柄・連想語を並べる。
 */
export function emojiPoolDescription(described: ScheduledPostReaction): string | undefined {
  const custom = described.customEmoji;
  if (!custom) return undefined;
  const parts = [
    custom.aliases?.slice(0, 4).join("、"),
    custom.imageText ? `「${custom.imageText}」` : "",
    custom.picture,
    custom.keywords?.slice(0, 5).join("、"),
  ].filter(Boolean);
  return parts.length ? parts.join(" / ").slice(0, MAX_DESCRIPTION_CHARS) : undefined;
}

export interface PoolEmoji {
  name: string;
  description: string;
  localOnly: boolean;
}

export interface EmojiPoolDeps {
  /** 人気のノート（featured・ローカルタイムライン） */
  fetchNotes: () => Promise<MisskeyNote[]>;
  lookupLocalEmoji: (name: string) => Promise<MisskeyEmojiDetailed | undefined>;
  /** 画像の読み取りを含む説明づくり（ReactionEmojiDescriber.describeLocal） */
  describe: (emoji: MisskeyEmojiDetailed) => Promise<ScheduledPostReaction>;
  /**
   * Ollama を使う処理を、ノートの処理と同じ直列の列で走らせる。1件ずつ並べるので、
   * 候補づくりの途中でもノートの処理が割り込める。
   */
  serialize: <T>(task: () => Promise<T>) => Promise<T>;
  size?: number;
}

/**
 * 自動リアクションの候補。misskey.io で実際によく使われている絵文字を集める。
 * 説明の無い絵文字は意味が分からないので入れない（選択プロンプトの「説明が無いものは選ばない」と同じ）。
 * 作り直しに失敗したら前の候補を使い続ける。
 */
export class FediEmojiPool {
  private emojis: PoolEmoji[] = [];

  constructor(private readonly deps: EmojiPoolDeps) {}

  get size() {
    return this.emojis.length;
  }

  async refresh() {
    const names = tallyLocalEmojis(await this.deps.fetchNotes());
    const size = this.deps.size ?? EMOJI_POOL_SIZE;
    const next: PoolEmoji[] = [];
    for (const name of names) {
      if (next.length >= size) break;
      const emoji = await this.deps.lookupLocalEmoji(name).catch(() => undefined);
      if (!emoji || !isUsableEmoji(emoji)) continue;
      const described = await this.deps.serialize(() => this.deps.describe(emoji));
      const description = emojiPoolDescription(described);
      if (!description) continue;
      next.push({ name: emoji.name, description, localOnly: Boolean(emoji.localOnly) });
    }
    if (next.length) this.emojis = next;
    console.log(`[INFO][FEDI][EMOJI_POOL] ${next.length} emojis from ${names.length} seen`);
  }

  /** そのノートに付けられる候補。リモートのノートには連合しない絵文字を出さない */
  candidatesFor(note: Pick<MisskeyNote, "user">, recent: readonly string[] = []): AutoReactionCandidate[] {
    const remote = Boolean(note.user.host);
    return this.emojis
      .filter((emoji) => !(remote && emoji.localOnly) && !recent.includes(emoji.name))
      .map((emoji) => ({ key: `:${emoji.name}:`, description: emoji.description }));
  }
}

/** モデルへ渡すノートの要約。画像は見せない（負荷を抑えるため）ので、有無だけ添える */
export function autoReactionSubject(note: Pick<MisskeyNote, "text" | "files">): string {
  const lines = [(note.text ?? "").trim()];
  const files = note.files ?? [];
  const images = files.filter((file) => file.type.startsWith("image/")).length;
  if (images) lines.push(`（画像${images}枚付き。画像の中身は見えない）`);
  if (files.some((file) => file.type.startsWith("video/"))) lines.push("（動画付き。動画の中身は見えない）");
  return lines.filter(Boolean).join("\n").slice(0, MAX_SUBJECT_CHARS);
}

export interface AutoReactionDeps {
  candidatesFor: (note: MisskeyNote, recent: readonly string[]) => AutoReactionCandidate[];
  /** bot-brain の chooseAutoReactionEmoji（surface: "misskey"）。選べなければ null */
  choose: (subject: string, candidates: AutoReactionCandidate[]) => Promise<{ key: string; sensitive: boolean } | null>;
  enqueue: (job: SendJob) => void;
  createReaction: (noteId: string, reaction: string) => Promise<unknown>;
}

export type AutoReactionOutcome = "reacted" | "no-candidates" | "no-choice";

/**
 * 定型文リプライにあわせて、ノートに絵文字リアクションを1つ付ける。
 * 付けられなかったら付けないだけで、返信には影響させない。再試行もしない。
 */
export class FediAutoReaction {
  private readonly recent = new Map<string, string[]>();

  constructor(private readonly deps: AutoReactionDeps) {}

  async react(context: FediNoteContext): Promise<AutoReactionOutcome> {
    const recent = this.recent.get(context.userId) ?? [];
    const candidates = this.deps.candidatesFor(context.note, recent);
    if (!candidates.length) return "no-candidates";
    const choice = await this.deps.choose(autoReactionSubject(context.note), candidates);
    if (!choice) return "no-choice";

    const name = choice.key.replace(/^:|:$/g, "");
    this.remember(context.userId, [name, ...recent].slice(0, RECENT_PER_USER));
    this.deps.enqueue({
      label: `reaction ${context.note.id}`,
      // 返信と同じく、遅れて付くと不自然なので待たされたら捨てる
      droppable: true,
      run: () => this.deps.createReaction(context.note.id, choice.key),
    });
    console.log(
      `[INFO][FEDI][${context.userId}] auto reaction ${choice.key} queued${choice.sensitive ? " (sensitive)" : ""}`,
    );
    return "reacted";
  }

  private remember(userId: string, names: string[]) {
    this.recent.delete(userId);
    if (this.recent.size >= MAX_RECENT_USERS) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(userId, names);
  }
}
