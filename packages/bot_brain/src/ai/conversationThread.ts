import type { Content } from '@google/genai';
import type { UserInfoGemini } from '@bsky-affirmative-bot/shared-configs';

/**
 * 会話モードへ渡す「いま返信しているスレッド」と、共有の会話履歴の重ね方（#466）。
 *
 * 共有履歴（conv_history）は Bluesky・Nagi・お部屋をまたぐ最大100ターンの記憶で、ほとんどが別の話。
 * 今のスレッドをその中に同列で並べると、「それって何％？」に別の会話の数字を答えてしまう。
 * そのためスレッドは必ず履歴の最後に置き、始まりに印を付ける。予算超過時の切り詰め
 * （fitOllamaMessages）は古い側から落とすので、この並びなら今のスレッドが最後まで残る。
 */

/** モデルへ渡す履歴の上限（user / model を合わせたターン数）。 */
const MAX_HISTORY_TURNS = 100;

/** スレッドに居合わせた第三者の投稿に付ける。本人の発言と取り違えないため。 */
const OTHER_PERSON_PREFIX = '（ほかの人の投稿）';

export const isOtherPersonTurn = (turn: Content) =>
  turnText(turn).startsWith(OTHER_PERSON_PREFIX);

const turnText = (turn: Content) => (turn.parts ?? []).map((part) => part.text ?? '').join('');

/** 祖先の投稿（古い順）を会話のターンにする。本文の無い投稿は飛ばす。 */
export function buildThreadHistory(
  posts: { did: string; text: string }[],
  { authorDid, botDid }: { authorDid: string; botDid: string },
): Content[] {
  return posts
    .filter((post) => post.text.trim())
    .map((post) => ({
      role: post.did === botDid ? 'model' : 'user',
      parts: [{
        text: post.did === botDid || post.did === authorDid
          ? post.text
          : OTHER_PERSON_PREFIX + post.text,
      }],
    }));
}

/** スレッドで本人がいちばん最後に言ったこと（今回の投稿は含まない）。 */
export const lastOwnThreadText = (thread: Content[] | undefined): string | undefined => {
  const turn = thread?.findLast((item) => item.role === 'user' && !isOtherPersonTurn(item));
  return turn && turnText(turn);
};

/**
 * 今回の投稿が返信している botたんの発言。返信先が botたんでなければ無い。
 *
 * 履歴にも入っているが、そこから今回のメッセージまでには数千字の指示が挟まる。「さっき言ってたやつ」の
 * ような短い発言を、履歴を見ずに一般論で返していたので、メッセージのすぐ前にも置く。
 */
export const repliedBotText = (thread: Content[] | undefined): string | undefined => {
  const last = thread?.at(-1);
  return last?.role === 'model' ? turnText(last) : undefined;
};

/** 部分一致でも同じ発言とみなす長さ（空白を除いた文字数）。短い相づちは完全一致だけ。 */
const MIN_PARTIAL_LENGTH = 20;

/**
 * 同じ発言か。Bluesky は300字を超える返信を分割して投稿し、初投稿の返信にはお礼のひと言が足される。
 * 履歴には分割前・追加前の本文が残るので、長い文は片方がもう片方を含んでいれば同じとみなす。
 */
function isSameTurn(a: { role?: string; text: string }, b: { role?: string; text: string }) {
  if (a.role !== b.role || !a.text || !b.text) return false;
  if (a.text === b.text) return true;
  const [short, long] = a.text.length < b.text.length ? [a.text, b.text] : [b.text, a.text];
  return short.length >= MIN_PARTIAL_LENGTH && long.includes(short);
}

/**
 * 共有履歴から、今のスレッドと同じ発言を除く。
 *
 * 並び順ごと突き合わせる（最長共通部分列）。本文だけで全部消すと、別の会話の「ありがとう」まで
 * 消える。同じ長さの対応が複数あるときは新しい側を採る。
 */
function withoutThreadTurns(shared: Content[], thread: Content[]): Content[] {
  const normalize = (turn: Content) => ({ role: turn.role, text: turnText(turn).replace(/\s+/g, '') });
  const a = shared.map(normalize);
  const b = thread.map(normalize);
  const lengths = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      lengths[i][j] = isSameTurn(a[i - 1], b[j - 1])
        ? lengths[i - 1][j - 1] + 1
        : Math.max(lengths[i - 1][j], lengths[i][j - 1]);
    }
  }
  const duplicated = new Set<number>();
  for (let i = a.length, j = b.length; i > 0 && j > 0;) {
    if (isSameTurn(a[i - 1], b[j - 1])) {
      duplicated.add(i - 1);
      i--;
      j--;
    } else if (lengths[i - 1][j] >= lengths[i][j - 1]) i--;
    else j--;
  }
  return shared.filter((_, index) => !duplicated.has(index));
}

/** 共有履歴だけの整形。user で始まり model で終わる、直近 maxTurns 以内のターンにする。 */
export function prepareConversationHistory(
  history: UserInfoGemini['history'],
  maxTurns = MAX_HISTORY_TURNS,
): Content[] {
  let prepared = history ? [...history] : [];
  while (prepared.length > 0 && prepared[prepared.length - 1].role !== 'model') prepared.pop();
  if (prepared.length > maxTurns) prepared = prepared.slice(prepared.length - maxTurns);
  while (prepared.length > 0 && prepared[0].role !== 'user') prepared.shift();
  return prepared;
}

/** これまでの会話（earlier）と今のスレッド（thread）に分けて整える。両方に同じ発言は入らない。 */
export function splitConversationHistory(
  userinfo: Pick<UserInfoGemini, 'history' | 'threadHistory'>,
): { earlier: Content[]; thread: Content[] } {
  const thread = (userinfo.threadHistory ?? []).slice(-MAX_HISTORY_TURNS);
  const shared = userinfo.history ?? [];
  return {
    earlier: prepareConversationHistory(
      thread.length ? withoutThreadTurns(shared, thread) : shared,
      MAX_HISTORY_TURNS - thread.length,
    ),
    thread,
  };
}

/** スレッドの始まりの印。プロンプト（threadFocusRules）がこの文字列を指して説明する。 */
const threadMarker = (ja: boolean) => (ja ? '【ここから、いまのスレッド】' : '[Current thread starts here]');

/**
 * モデルへ送る形。スレッドの先頭に印を付ける。印は送信用で、保存する履歴には入れない。
 * botたんの投稿から始まるスレッドでは、履歴が model から始まらないよう印だけの user ターンを置く。
 */
export function markThreadStart(thread: Content[], ja: boolean): Content[] {
  const [first, ...rest] = thread;
  if (!first) return [];
  const marker = { text: `${threadMarker(ja)}\n` };
  return first.role === 'user'
    ? [{ ...first, parts: [marker, ...(first.parts ?? [])] }, ...rest]
    : [{ role: 'user', parts: [marker] }, ...thread];
}

/** 今のスレッドを優先させる指示。スレッドが無いとき（お部屋など）は出さない。 */
export function threadFocusRules(ja: boolean): string {
  return ja
    ? `# いまのスレッドを優先する
- 会話履歴の「${threadMarker(true)}」より後が、いま返信しているスレッドです。最新のメッセージは、このスレッドの続きとして読んでください。
- 「それ」「さっきの」「平均は？」のように言葉が省かれていたら、何の話か・どの数字かを、まずこのスレッドから読み取ってください。自分が前に言ったことを聞かれたら、スレッドの自分の発言を見て、何の話かを言葉にして答えてください。
- 印より前は、別のときの別の会話です。最新のメッセージがその話に触れていないかぎり、そこにある話題や数字を今の話に混ぜないでください。
- 印の文字や「スレッド」の仕組みには、返事で触れないでください。
`
    : `# Put the current thread first
- Everything after "${threadMarker(false)}" in the history is the thread you are replying to. Read the latest message as its continuation.
- When something is left implicit ("that", "what you said", "what's the average?"), work out the topic and the numbers from this thread first. If they ask about something you said, check your own message in this thread and name what it was about.
- Everything before the marker is from other conversations at other times. Do not mix its topics or numbers into your reply unless the latest message refers to them.
- Never mention the marker or how threads work in your reply.
`;
}
