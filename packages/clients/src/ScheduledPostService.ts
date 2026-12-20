import axios from "axios";

/**
 * `monologue`（ひとりごと）は **Nagi 専用**。contentByTarget に bsky を持たせず、
 * Bluesky サーバの /posts/scheduled も受け付けない（二重に塞いでいる）。
 */
export type ScheduledPostKind = "morning" | "whimsical" | "good-night" | "monologue";
export type ScheduledPostNetwork = "bsky" | "nagi" | "fedi";

/**
 * おやすみポストで紹介する夜の動画（bot-tan-youtuber が 18:00 に Bluesky へ投稿したもの）。
 * Bluesky サーバは動画ポストを RP し、Nagi サーバは同じ blob を参照して投稿に埋め込む。
 * Fediverse サーバは PDS から mp4 を取ってきて Misskey のドライブへ上げ直す。
 * どこも動画のポストの URI と CID だけを受け取る（mp4 そのものは載せない）。
 */
export interface ScheduledPostNightVideo {
  uri: string;
  cid: string;
}

/**
 * Nagi の投稿に引用として埋め込むレコード（気まぐれポストで紹介する Nagi のニュース）。
 * Bluesky では引用できない（Nagi のレコードなので）ため、Bluesky には external を使う。
 */
export interface ScheduledPostQuote {
  uri: string;
  cid: string;
}

/**
 * Bluesky のリンクカード。thumbUrl は Bluesky サーバが取得して blob にする。
 * 取れなければサムネイル無しのカードで出す（本文の方が本体）。
 */
export interface ScheduledPostExternal {
  uri: string;
  title: string;
  description: string;
  thumbUrl?: string;
}

/**
 * 生成済みの対訳。Gemini が textJa と textEn を同時に作っている定時投稿で、
 * 英語版を機械翻訳させず本人の文章のまま出すために翻訳キャッシュへ投入する。
 */
export interface ScheduledPostTranslation {
  lang: string;
  text: string;
}

/**
 * Bluesky から同じ内容の Nagi 投稿へ移動し、別の言語で読むためのリンク。
 * Nagi への投稿が失敗した回はリンクを付けずに投稿する。
 */
export interface ScheduledPostNagiLink {
  label: string;
}

export interface ScheduledPostRequest {
  kind: ScheduledPostKind;
  text: string;
  /** 本文に続ける末尾（ハッシュタグ・曲など）。Bluesky だけが使う。 */
  footer?: string;
  nagiLink?: ScheduledPostNagiLink;
  /** nagiLink のリンク先。ScheduledPostService が Nagi へ先に投稿して埋める。 */
  nagiPost?: { uri: string; cid: string };
  langs?: string[];
  translations?: ScheduledPostTranslation[];
  image?: ScheduledPostImage;
  /** おやすみの Bluesky だけが使う。ScheduledPostContent.spriteImage を参照。 */
  spriteImage?: ScheduledPostImage;
  nightVideo?: ScheduledPostNightVideo;
  quote?: ScheduledPostQuote;
  external?: ScheduledPostExternal;
}

/**
 * 投稿に添える画像。**ターゲットごとに付けるかどうかを変えられる**のが要点で、
 * 種類ごとの使い分けをここで表現している（#338）:
 *
 * | 種類 | 画像 | Bluesky | Fediverse | Nagi |
 * |---|---|---|---|---|
 * | おはよう・気まぐれ | いまのbotたんのドット絵を空に載せた1枚絵 | 付ける | 付ける | 付けない（「いまのbotたん」カードで見える） |
 * | 気まぐれ | 場面絵（AI 生成、suibariLoRA。毎回描く、#345） | 付けない | 付けない | 付ける（ニュースの引用と同居） |
 * | おはよう | 場面絵 | — | — | 付けない |
 * | おやすみ | その日の出来事の絵（AI 生成） | 投稿には付けない（Leaflet の日記の表紙だけ） | 付けない | 付ける |
 * | おやすみ | いまのbotたんの1枚絵（寝姿） | 付ける（`spriteImage` で渡す、#353） | 付ける（夜の動画の前） | 付けない |
 * | ひとりごと | ひとコマの絵 | — | — | 付ける |
 *
 * **AI 生成絵は Nagi に閉じる**（2026-12-20 オーナー決定）。おやすみのその日の絵も気まぐれの場面絵も、
 * Bluesky・Fediverse の投稿には出さない。
 *
 * 気まぐれの場面絵（#345、2026-12-20 オーナー決定）:
 * - 「Nagi はカードで見えているので付けない」はドット絵の話で、AI の場面絵には当てはまらないとして取り消した。
 * - ドット絵を先に描き上げてから（または150秒で打ち切ってから）場面絵を始める。サイドカーは同時実行1で、
 *   場面絵を先に始めるとドット絵が待ちに間に合わなくなるため。
 * - 絵待ちはドット絵待ちと場面絵を通して合計300秒（全ターゲットの投稿がその間止まる）。超えたら場面絵なしで出す。
 * - 描き直しは最大1回（ほかは既定2回）。MOSS は1枚約1分かかり、2回描き直すと300秒に収まらない。
 * - 気まぐれは1日1回程度なので毎回描く。描画枠は通常枠で、上限なら描かない（枠なし・時間切れ・検査不合格は絵なし）。
 *
 * Bluesky サーバはおやすみの `image`（その日の絵）を受け取っても投稿に付けない（Leaflet のためだけに渡している）。
 * おやすみの Bluesky 投稿に付けるのは、別フィールドの `spriteImage`（いまのbotたん）だけ（#353）。
 *
 * データは base64。1回1MB弱までなので JSON に載せて構わない。
 */
export interface ScheduledPostImage {
  /** base64。mimeType のとおりに符号化済み。 */
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  alt: string;
}

export interface ScheduledPostContent {
  text: string;
  langs?: string[];
  translations?: ScheduledPostTranslation[];
  /** 付けるかどうかは ScheduledPostImage の表のとおり。 */
  image?: ScheduledPostImage;
  /**
   * おやすみの Bluesky だけが使う。投稿に付けるいまのbotたんの1枚絵（寝姿）。
   * おやすみの `image` はその日の絵（Leaflet の日記の表紙用）なので、混ざらないよう別に持つ（#353）。
   */
  spriteImage?: ScheduledPostImage;
  /**
   * おやすみだけ。Bluesky は RP、Nagi は動画ポストの blob を埋め込む（絵があれば #gallery で併用）、
   * Fediverse は mp4 を上げ直して添付する。
   */
  nightVideo?: ScheduledPostNightVideo;
  /** Nagi だけが使う。 */
  quote?: ScheduledPostQuote;
  /**
   * Bluesky だけが使う。image と一緒なら、1本目に絵、その返信の2本目にカードを出す
   * （Bluesky の投稿は画像とリンクカードを同時に持てないため）。
   */
  external?: ScheduledPostExternal;
  /** Bluesky だけが使う。 */
  footer?: string;
  /** Bluesky だけが使う。あれば Nagi へ先に投稿し、その URL を Bluesky に載せる。 */
  nagiLink?: ScheduledPostNagiLink;
}

export interface ScheduledPostPublishRequest {
  kind: ScheduledPostKind;
  /** 載せない先はキーごと持たない。設定された配信先でも、ここに無ければ送らない。 */
  contentByTarget: Partial<Record<ScheduledPostNetwork, ScheduledPostContent>>;
}

/**
 * 投稿結果。Fediverse（Misskey）には URI と CID が無いので、`uri` と `cid` のどちらにも
 * ノート ID を入れて返す。
 */
export interface ScheduledPostResult {
  uri: string;
  cid: string;
  /** nightVideo を受け取ったときのリポスト。失敗したら無い。 */
  nightVideoRepost?: { uri: string; cid: string };
}

const BSKY_BOT_SERVER_URL = process.env.BSKY_BOT_SERVER_URL || "http://localhost:3001";
const NAGI_BOT_SERVER_URL = process.env.NAGI_BOT_SERVER_URL || "http://localhost:3003";
const FEDI_BOT_SERVER_URL = process.env.FEDI_BOT_SERVER_URL || "http://localhost:3005";

const SERVER_URL_BY_TARGET: Record<ScheduledPostNetwork, string> = {
  bsky: BSKY_BOT_SERVER_URL,
  nagi: NAGI_BOT_SERVER_URL,
  fedi: FEDI_BOT_SERVER_URL,
};

const isScheduledPostNetwork = (target: string): target is ScheduledPostNetwork =>
  target in SERVER_URL_BY_TARGET;
const MAX_TRANSPORT_ATTEMPTS = 3;

/**
 * 950 KB の画像を base64 化した予約投稿を受け取れる上限（Bluesky・Nagi の受け口）。
 *
 * Express の既定値は 100 KB なので、画像生成に成功したおやすみ投稿だけが
 * ハンドラー到達前に 413 になる。画像本体は最大約 1.27 MB になるため、本文・対訳・
 * alt の余裕を含めて 1.5 MB とする。サービス間エンドポイントは loopback 限定。
 */
export const SCHEDULED_POST_BODY_LIMIT_BYTES = 1_500_000;

export function scheduledPostErrorDetails(error: unknown) {
  if (!axios.isAxiosError(error)) {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  const responseData = error.response?.data;
  return {
    message: error.message,
    code: error.code,
    status: error.response?.status,
    statusText: error.response?.statusText,
    response:
      typeof responseData === "string"
        ? responseData.slice(0, 200)
        : responseData && typeof responseData === "object"
          ? responseData
          : undefined,
  };
}

function configuredTargets(): ScheduledPostNetwork[] {
  const targets = (process.env.SCHEDULED_POST_TARGETS || "bsky")
    .split(",")
    .map((target) => target.trim())
    .filter(isScheduledPostNetwork);

  const uniqueTargets = [...new Set(targets)];
  return uniqueTargets.length > 0 ? uniqueTargets : ["bsky"];
}

async function deliver(
  target: ScheduledPostNetwork,
  wireRequest: ScheduledPostRequest,
): Promise<ScheduledPostResult> {
  const baseUrl = SERVER_URL_BY_TARGET[target];
  for (let attempt = 1; attempt <= MAX_TRANSPORT_ATTEMPTS; attempt++) {
    try {
      const response = await axios.post<ScheduledPostResult>(`${baseUrl}/posts/scheduled`, wireRequest);
      return response.data;
    } catch (error) {
      const receivedResponse = axios.isAxiosError(error) && error.response !== undefined;
      if (receivedResponse || attempt === MAX_TRANSPORT_ATTEMPTS) throw error;
      console.warn(`[WARN][SCHEDULED_POST] ${target} transport retry ${attempt}`);
    }
  }
  throw new Error(`${target} delivery exhausted`);
}

export class ScheduledPostService {
  static async publish(request: ScheduledPostPublishRequest) {
    const targets = configuredTargets().filter((target) => request.contentByTarget[target]);
    const wire = (target: ScheduledPostNetwork): ScheduledPostRequest => ({
      kind: request.kind,
      ...request.contentByTarget[target]!,
    });
    // Bluesky に Nagi の URL を載せる回は、Nagi の投稿を待ってから Bluesky へ出す。
    // それ以外（Fediverse を含む）は従来どおり並列に出し、片方の失敗がもう片方を止めないようにする。
    const nagiFirst = targets.includes("nagi") && Boolean(request.contentByTarget.bsky?.nagiLink);
    const nagiTask = targets.includes("nagi") ? deliver("nagi", wire("nagi")) : undefined;
    const tasks = targets.map((target) => {
      if (target === "nagi") return nagiTask!;
      if (target !== "bsky" || !nagiFirst) return deliver(target, wire(target));
      return nagiTask!.then(
        (nagi) => deliver(target, { ...wire(target), nagiPost: { uri: nagi.uri, cid: nagi.cid } }),
        () => deliver(target, wire(target)),
      );
    });

    const settled = await Promise.allSettled(tasks);
    const results: Partial<Record<ScheduledPostNetwork, ScheduledPostResult>> = {};

    settled.forEach((result, index) => {
      const target = targets[index];
      if (result.status === "fulfilled") {
        results[target] = {
          uri: result.value.uri,
          cid: result.value.cid,
          ...(result.value.nightVideoRepost ? { nightVideoRepost: result.value.nightVideoRepost } : {}),
        };
      } else {
        console.error(
          `[ERROR][SCHEDULED_POST] ${target} delivery failed:`,
          scheduledPostErrorDetails(result.reason),
        );
      }
    });

    return results;
  }
}
