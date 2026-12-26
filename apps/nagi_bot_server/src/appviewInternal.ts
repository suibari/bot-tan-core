import type { MonologueEmojiCandidate } from "@bsky-affirmative-bot/bot-brain";
import type { EmojiView, NagiPost } from "@bsky-affirmative-bot/nagi-lexicon";
import { loopbackUrlFromPort } from "@bsky-affirmative-bot/shared-configs";

/**
 * AppView のサービス間通信用エンドポイントを叩くヘルパ。
 *
 * AppView 側は 127.0.0.1 にしか束縛しないリスナーで受けており、共有シークレットは無い
 * （認可は loopback に閉じること自体で担保している）。
 *
 * どの呼び出しも「本体の処理は成功していて、AppView への伝達は best-effort」という位置づけ
 * なので、失敗しても例外を投げずに警告だけ出す。リトライは呼び出し元の本処理を
 * やり直すことになり、Gemini を無駄に叩き直すほうが害が大きい。
 */
export const getNagiAppviewInternalUrl = () =>
  loopbackUrlFromPort("NAGI_APPVIEW_INTERNAL_PORT", 3004);

/** 接続を断られたときの待ち。AppView の indexer の再起動（数秒）をまたげる長さにする。 */
const REFUSED_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

const connectionRefused = (error: unknown): boolean =>
  (error as { cause?: { code?: unknown } } | undefined)?.cause?.code === "ECONNREFUSED";

/**
 * 内部 API を呼ぶ。接続を断られたときだけ、間を置いて数回やり直す。
 *
 * 内部 API は AppView の indexer が受けており（#274）、デプロイで indexer を再起動している
 * 数秒は待ち受けていない。断られた時点では何も送っていないので、やり直しても二重には
 * ならない。HTTP のエラー応答や途中で切れたものはやり直さない（届いたかもしれない）。
 */
async function fetchInternal(path: string, body: unknown): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(`${getNagiAppviewInternalUrl()}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      const delayMs = REFUSED_RETRY_DELAYS_MS[attempt];
      if (!connectionRefused(error) || delayMs === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function postInternal(
  path: string,
  body: unknown,
  logLabel: string,
): Promise<boolean> {
  try {
    const response = await fetchInternal(path, body);
    if (!response.ok) {
      console.warn(
        `[WARN][NAGI][${logLabel}] ${path} failed: ${response.status} ${await response.text()}`,
      );
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`[WARN][NAGI][${logLabel}] ${path} request failed:`, error);
    return false;
  }
}

/**
 * 書き込みそのものを AppView に委ねる呼び出し用。上の postInternal と違い、失敗を
 * 握りつぶさず投げる。こっそり関連は PDS に控えが無く、ここが落ちると本文が
 * どこにも残らないため、呼び出し元にリトライさせる必要がある。
 */
async function postInternalJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchInternal(path, body);
  if (!response.ok)
    throw new Error(
      `${path} failed: ${response.status} ${await response.text()}`,
    );
  return (await response.json()) as T;
}

/**
 * こっそりスレッドへの返信を AppView にだけ作る。
 * PDS へ書くと返信本文が botたんの公開リポジトリから読めてしまうため、この経路を通す。
 */
export function createKossoriReply(input: {
  text: string;
  facets?: NagiPost["facets"];
  langs?: string[];
  createdAt?: string;
  reply: {
    root: { uri: string; cid: string };
    parent: { uri: string; cid: string };
  };
  /** ソース投稿から決まる決め打ちの rkey。ジョブのリトライで返信を二重に作らないため。 */
  rkey?: string;
}): Promise<{ uri: string; cid: string }> {
  return postInternalJson("/internal/kossori-replies", input);
}

export type EmojiAliasRequest = { name: string; preferredUri?: string };

/** 生成文のショートコードを、AppView が表示可能と判定した Bluemoji へ解決する。 */
export async function resolveBluemojiAliases(
  aliases: EmojiAliasRequest[],
): Promise<Array<{ name: string; emoji?: EmojiView }>> {
  const result = await postInternalJson<{
    aliases: Array<{ name: string; emoji?: EmojiView }>;
  }>("/internal/emoji/resolve-aliases", { aliases });
  return result.aliases;
}

/**
 * botたんのひとりごとに入れるカスタム絵文字の候補（#433）。AppView は本文を保存もログ出力もしない。
 */
export async function suggestMonologueEmojis(
  text: string,
): Promise<MonologueEmojiCandidate[]> {
  const result = await postInternalJson<{ emojis: MonologueEmojiCandidate[] }>(
    "/internal/emoji/suggest",
    { text },
  );
  return Array.isArray(result?.emojis) ? result.emojis : [];
}

/**
 * 日記を AppView にだけ作る。日記は本人だけが読むもので、PDS へ書くと
 * botたんの公開リポジトリから誰でも読めてしまう。
 */
export function createDiary(input: {
  rkey: string;
  record: unknown;
}): Promise<{ uri: string; cid: string }> {
  return postInternalJson("/internal/diaries", input);
}

/**
 * botたんが PDS へ書いた直後に、AppView へ取り込みを依頼する。
 *
 * 書いたレコードは本来 Jetstream 経由で AppView に入るが、上流のインスタンスが遅れると
 * そのぶん返信が表示されない（2026-10-01 に約52分）。ユーザーの投稿はクライアントが
 * ensureRecord で即時反映しているので、botたんの書き込みも同じ扱いにそろえる。
 * AppView 側はこれを Jetstream の遅延を測る目印にも使う。
 */
export function ensureNagiBotRecordIndexed(record: {
  uri: string;
  cid: string;
}): Promise<boolean> {
  return postInternal("/internal/bot-records/ensure", record, "ENSURE_RECORD");
}

/**
 * 名刺の候補ができたことを伝えて通知を作らせる（#406）。Push は送らない。
 * AppView はいまの候補と id が合うときだけ作る。
 */
export function notifyBusinessCardCandidate(
  did: string,
  candidateId: string,
): Promise<boolean> {
  return postInternal(
    "/internal/notifications/card-candidate",
    { did, candidateId },
    "CARD_CANDIDATE",
  );
}

/**
 * 新しく始めた人の最初の気持ちが感情グラフに載ったことを伝えて通知を作らせる。
 * AppView 側は1人1通にまとめるので、重ねて呼んでも二重に届かない。
 */
export function notifyFirstMood(did: string): Promise<boolean> {
  return postInternal("/internal/notifications/mood", { did }, "MOOD");
}

/**
 * 年表に週のトピックが載ったことを伝えて通知を作らせる。
 * AppView 側は (did, weekStart) で1通にまとめるので、作り直しても二重に届かない。
 */
export function notifyChronicleUpdated(
  did: string,
  weekStart: string,
): Promise<boolean> {
  return postInternal(
    "/internal/notifications/chronicle",
    { did, weekStart },
    "CHRONICLE",
  );
}

/**
 * botたん本人が生成した対訳を翻訳キャッシュへ投入させる。
 * 投稿直後に呼ぶことで、AppView の英訳プリウォーム（機械翻訳）より先に本物が入る。
 */
export function seedNagiTranslations(
  uri: string,
  translations: Array<{ lang: string; text: string }>,
): Promise<boolean> {
  return postInternal(
    "/internal/translations",
    { uri, translations },
    "TRANSLATION_SEED",
  );
}

/**
 * アドカレのカードに選ばれたことを本人に伝える。公開時刻（JST 0:00）を過ぎてから呼ぶ。
 * AppView 側は (did, year, day) で1通にまとめるので、重ねて呼んでも二重に届かない。
 */
export function notifyAdventCard(
  did: string,
  year: number,
  day: number,
): Promise<boolean> {
  return postInternal(
    "/internal/notifications/advent",
    { did, year, day },
    "ADVENT",
  );
}
