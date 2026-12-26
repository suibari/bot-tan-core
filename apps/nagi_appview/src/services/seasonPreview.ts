import {
  hatsunagiStartsAt,
  omikujiYear,
  wrappedSnapshotAt,
  wrappedYear,
} from "@bsky-affirmative-bot/shared-configs";
import { config } from "../config.js";

/**
 * 季節イベントの公開前プレビュー（運営者だけ。docs/seasonal-preview.md）。
 *
 * 規約（新しいイベントでも同じ）:
 * - 入口は既存の取得 API に `preview=1`（または `preview=true`）を足した直接 URL だけ。クライアントは
 *   `?preview=1` の付いたページからだけ送る。トップ・メニュー・タブ・未読の点には出さない。
 * - 見られるのは `NAGI_SEASON_PREVIEW_DIDS` の運営者が、自分で認証したときだけ（サーバーの DID 判定）。
 *   未設定なら誰にも開かない。クライアントに DID を書かない。
 * - 開くのはイベントの公開時刻より前だけ。公開後は preview を付けても通常の経路と同じ応答にする
 *   （プレビューだけの差分を出さない）。運営者以外・ゲスト・公開後は、preview を無視して通常の経路へ回す。
 * - プレビューでは一切書かない。結果の行・draw の行・シェア・既読（seasonalSeen）・PDS のレコードを
 *   作らず、仮のデータを本番の結果テーブルへ保存しない。LLM の生成は、イベントごとに docs で決めたもの
 *   だけ（いまはふりかえりの総評・流行語大賞）を nagi_bot_server のメモリにだけ仮に置く（開くたびに
 *   作り直さない）。応答は `private, no-store` で、共有キャッシュに残さない。
 * - 応答には `preview: true` を付ける。クライアントはこれでシェアや結ぶ操作を隠す。
 *
 * 新しいイベントは SEASON_PREVIEW_EVENTS に「公開時刻」と「プレビューする年」を1つ足し、
 * 取得側で `seasonPreviewYear` が年を返したときだけ、読み取りだけのプレビューデータを組み立てる。
 */
export type SeasonPreviewEvent = {
  /** その年のイベントが公開される時刻。これより前だけプレビューを開く。 */
  opensAt(year: number): Date;
  /** いまプレビューする年（直近の、まだ公開されていない回の候補）。 */
  previewYear(now: Date): number;
};

export const SEASON_PREVIEW_EVENTS = {
  // ふりかえり: 12/26 0:00 JST に公開。1月は前年（もう公開済みなのでプレビューは閉じる）。
  wrapped: { opensAt: wrappedSnapshotAt, previewYear: wrappedYear },
  // 初凪: 1/1 0:00 JST に公開。12月（JST）のうちだけ翌年の回を見る。それ以外は今年の回で、
  // もう始まっているのでプレビューは閉じる（2月〜11月に翌年の盤面を開けない）。
  hatsunagi: {
    opensAt: hatsunagiStartsAt,
    previewYear: (now: Date) =>
      new Date(now.getTime() + 9 * 60 * 60_000).getUTCMonth() === 11 ? omikujiYear(now) + 1 : omikujiYear(now),
  },
} satisfies Record<string, SeasonPreviewEvent>;

export type SeasonPreviewEventName = keyof typeof SEASON_PREVIEW_EVENTS;

/** クエリの preview。`1` と `true` だけを指定とみなす。 */
export function parsePreviewFlag(value: unknown): boolean {
  return value === "1" || value === "true";
}

/** 運営者か。未設定（空）なら誰も運営者ではない。 */
export function isSeasonPreviewOperator(viewerDid: string | undefined, operators = config.seasonPreviewDids): boolean {
  return !!viewerDid && operators.includes(viewerDid);
}

/** 運営者が、公開時刻より前に見ているか。共通の判定はこれ1つ。 */
export function isOperatorPreview(viewerDid: string | undefined, opensAt: Date, now: Date = new Date()): boolean {
  return isSeasonPreviewOperator(viewerDid) && now.getTime() < opensAt.getTime();
}

/**
 * preview を指定したリクエストが、プレビューとして扱える年。扱えなければ undefined（通常の経路へ）。
 * `year` を指定したときは、その年がプレビューする年と同じときだけ。
 */
export function seasonPreviewYear(
  event: SeasonPreviewEventName,
  input: { preview: boolean; viewerDid?: string; year?: number; now?: Date },
): number | undefined {
  if (!input.preview) return undefined;
  const now = input.now ?? new Date();
  const definition: SeasonPreviewEvent = SEASON_PREVIEW_EVENTS[event];
  const year = definition.previewYear(now);
  if (input.year !== undefined && input.year !== year) return undefined;
  return isOperatorPreview(input.viewerDid, definition.opensAt(year), now) ? year : undefined;
}
