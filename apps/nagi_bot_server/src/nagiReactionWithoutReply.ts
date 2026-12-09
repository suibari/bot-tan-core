/**
 * 返信確率で返信ジョブを作らなかった新規投稿へ、絵文字リアクションだけを付ける（#293）。
 *
 * 返信確率（reply_freq）が制御するのは文章の返信だけで、絵文字は確率によらず常に付ける
 * （Nagi の設定では返信に範囲指定があり、絵文字には無い。この非対称に合わせたオーナー決定）。
 * ふだんの絵文字は返信ワーカーが返信の直前に付けるので、ジョブを作らない投稿には
 * ここから別に付ける。
 *
 * 判定（ジョブを作るか）は積む時点のまま動かしていない。ジョブ行があるとタイムラインに
 * 「返信待ち」が出るので、返信しない投稿にジョブを作る形にはしない。
 *
 * - onNagiPost（Jetstream）が積み、**返信ワーカーの tick が、返信ジョブの無いときに1件ずつ拾う**
 *   （NagiReplyWorker）。絵文字選びは Ollama を使うので、返信と同じ直列に乗せて同時に叩かない。
 *   返信のほうを優先する。ここから自前で回さないこと。
 * - 贈り物の描画キューには相乗りしない。あちらは画像生成（数分）を待つ直列で、描画が
 *   無効な環境では積めない。
 * - AppView の取り込みは別プロセスなので積めないが、確率は投稿 URI で決まるので、AppView で
 *   外れた投稿はこちらでも必ず外れ、ここで拾われる。取りこぼすのは nagi_bot_server が
 *   止まっていた間の投稿だけ（贈り物と同じ割り切り）。
 * - こっそり投稿は Jetstream を通らず、自動リアクションもそもそも付けないので対象外。
 * - 永続化しない。再起動で積み残しが消えても、付かなかったリアクションが1つ減るだけ。
 */
import { reactAfterBotPost } from "./nagiAutoReaction.js";
import { detectNagiWelcome } from "./nagiWelcome.js";

/** 溜まりすぎたら新しい分を捨てる。絵文字は呼び水なので、遅れて付けるより付けないほうがよい。 */
export const REACTION_WITHOUT_REPLY_QUEUE_LIMIT = 50;
/** 返信が詰まって拾えないまま古くなった分は、付けずに捨てる。 */
export const REACTION_WITHOUT_REPLY_MAX_AGE_MS = 10 * 60_000;

export type ReactionWithoutReplyPost = {
  uri: string;
  authorDid: string;
  record: any;
};

type Entry = { post: ReactionWithoutReplyPost; queuedAt: number };

export function createReactionWithoutReplyQueue(
  options: { limit?: number; maxAgeMs?: number; now?: () => number } = {},
) {
  const limit = options.limit ?? REACTION_WITHOUT_REPLY_QUEUE_LIMIT;
  const maxAgeMs = options.maxAgeMs ?? REACTION_WITHOUT_REPLY_MAX_AGE_MS;
  const now = options.now ?? Date.now;
  const pending: Entry[] = [];
  return {
    /** 積めたかを返す（上限・返信・積み済みは false）。 */
    enqueue(post: ReactionWithoutReplyPost): boolean {
      // 返信（会話）には確率を効かせていないので、ここへ来るのは新規投稿だけのはず。
      // 念のため弾く（自動リアクションも返信には付けない）。
      if (post.record?.reply) return false;
      if (pending.some((entry) => entry.post.uri === post.uri)) return false;
      if (pending.length >= limit) {
        console.warn(`[WARN][NAGI] reaction without reply queue is full, dropped ${post.uri}`);
        return false;
      }
      pending.push({ post, queuedAt: now() });
      return true;
    },
    /** 次の1件を取り出す。古くなった分は捨てる。無ければ undefined。 */
    take(): ReactionWithoutReplyPost | undefined {
      while (pending.length > 0) {
        const entry = pending.shift()!;
        if (now() - entry.queuedAt <= maxAgeMs) return entry.post;
        console.warn(`[WARN][NAGI] reaction without reply expired, dropped ${entry.post.uri}`);
      }
      return undefined;
    },
    size(): number {
      return pending.length;
    },
  };
}

/** 取り出した1件へ絵文字を付ける。投げない（失敗はログだけ）。 */
export async function reactWithoutReply(
  post: ReactionWithoutReplyPost,
  deps: {
    welcome: (post: ReactionWithoutReplyPost) => Promise<boolean>;
    react: (uri: string, welcome: boolean) => Promise<unknown>;
  } = {
    // 初投稿ならようこそ系の絵文字にする。ようこそ返信（文章）は返信確率に従って見送るが、
    // 絵文字は確率の対象外なので、返信ワーカーと同じ判定でここでも付ける。
    welcome: (post) =>
      detectNagiWelcome({
        sourceUri: post.uri,
        authorDid: post.authorDid,
        createdAt: new Date(),
        recordJson: post.record,
      }),
    react: (uri, welcome) => reactAfterBotPost("post", uri, { welcome }),
  },
): Promise<void> {
  try {
    await deps.react(post.uri, await deps.welcome(post));
  } catch (error) {
    console.warn(`[WARN][NAGI] auto reaction without reply failed for ${post.uri}:`, error);
  }
}

const defaultQueue = createReactionWithoutReplyQueue();

/** 返信確率で見送った新規投稿を積む（onNagiPost から）。待たずに返る。 */
export function offerNagiReactionWithoutReply(post: ReactionWithoutReplyPost): boolean {
  return defaultQueue.enqueue(post);
}

/**
 * 返信ワーカーの tick から、返信ジョブが無いときに呼ぶ。1件付けたら true。
 * Ollama を返信と同じ直列に乗せるため、ここ以外から回さないこと。
 */
export async function runOneNagiReactionWithoutReply(
  queue: Pick<ReturnType<typeof createReactionWithoutReplyQueue>, "take"> = defaultQueue,
  react: (post: ReactionWithoutReplyPost) => Promise<void> = (post) => reactWithoutReply(post),
): Promise<boolean> {
  const post = queue.take();
  if (!post) return false;
  await react(post);
  return true;
}
