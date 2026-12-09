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
 * - onNagiPost（Jetstream）からだけ呼ぶ。AppView の取り込みは別プロセスなので呼べないが、
 *   確率は投稿 URI で決まるので、AppView で外れた投稿はこちらでも必ず外れ、ここで拾われる。
 *   取りこぼすのは nagi_bot_server が止まっていた間の投稿だけ（贈り物と同じ割り切り）。
 * - こっそり投稿は Jetstream を通らず、自動リアクションもそもそも付けないので対象外。
 * - Jetstream の処理を止めないよう、await せずに直列キューへ積む。reactAfterBotPost は
 *   AppView の取り込みを待ち（最悪15秒）、Ollama で絵文字を選ぶので、並べずに1本ずつ回す。
 *   キューは永続化しない。再起動で積み残しが消えても、付かなかったリアクションが1つ減るだけ。
 */
import { reactAfterBotPost } from "./nagiAutoReaction.js";
import { detectNagiWelcome } from "./nagiWelcome.js";

/** 溜まりすぎたら後ろを捨てる。絵文字は呼び水なので、遅れて付けるより付けないほうがよい。 */
export const REACTION_WITHOUT_REPLY_QUEUE_LIMIT = 50;

export type ReactionWithoutReplyPost = {
  uri: string;
  authorDid: string;
  record: any;
};

export type ReactionWithoutReplyDeps = {
  react: (post: ReactionWithoutReplyPost) => Promise<unknown>;
  limit?: number;
  onError?: (error: unknown, post: ReactionWithoutReplyPost) => void;
};

/** 直列のリアクションキュー。enqueue は積めたかを返す（上限・返信は false）。 */
export function createReactionWithoutReplyQueue(deps: ReactionWithoutReplyDeps) {
  const limit = deps.limit ?? REACTION_WITHOUT_REPLY_QUEUE_LIMIT;
  const onError =
    deps.onError ??
    ((error, post) =>
      console.warn(`[WARN][NAGI] auto reaction without reply failed for ${post.uri}:`, error));
  let waiting = 0;
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue(post: ReactionWithoutReplyPost): boolean {
      // 返信（会話）には確率を効かせていないので、ここへ来るのは新規投稿だけのはず。
      // 念のため弾く（自動リアクションも返信には付けない）。
      if (post.record?.reply) return false;
      if (waiting >= limit) {
        console.warn(`[WARN][NAGI] reaction without reply queue is full, dropped ${post.uri}`);
        return false;
      }
      waiting += 1;
      tail = tail.then(async () => {
        try {
          await deps.react(post);
        } catch (error) {
          onError(error, post);
        } finally {
          waiting -= 1;
        }
      });
      return true;
    },
    /** テスト用。積んだものが全部終わるのを待つ。 */
    idle(): Promise<void> {
      return tail;
    },
  };
}

async function defaultReact(post: ReactionWithoutReplyPost) {
  // 初投稿ならようこそ系の絵文字にする。ようこそ返信（文章）は返信確率に従って見送るが、
  // 絵文字は確率の対象外なので、返信ワーカーと同じ判定でここでも付ける。
  const welcome = await detectNagiWelcome({
    sourceUri: post.uri,
    authorDid: post.authorDid,
    createdAt: new Date(),
    recordJson: post.record,
  });
  await reactAfterBotPost("post", post.uri, { welcome });
}

let defaultQueue: ReturnType<typeof createReactionWithoutReplyQueue> | undefined;

/** 返信確率で見送った新規投稿へ、絵文字リアクションだけを付ける。待たずに返る。 */
export function offerNagiReactionWithoutReply(post: ReactionWithoutReplyPost): boolean {
  defaultQueue ??= createReactionWithoutReplyQueue({ react: defaultReact });
  return defaultQueue.enqueue(post);
}
