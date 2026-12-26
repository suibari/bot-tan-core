/**
 * GPU機の画像生成サイドカーを叩く。
 *
 * サイドカーは bot-tan-imagegen リポジトリの別サービス（モノレポには入れていない）。
 * Python + torch + 7GB のチェックポイントを pnpm/TS のモノレポに持ち込む理由が無く、
 * そもそも bot は Raspberry Pi、生成は GPU 機で別マシンだから。
 * Ollama がすでに「別マシンの HTTP サービス」として扱われているのと同じ形。
 */

import { ollamaNativeUrl } from "@bsky-affirmative-bot/shared-configs";

export type ImageGenRequest = {
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  regions?: Array<{ prompt: string; x0: number; x1: number }>;
  loras?: Array<[string, number]>;
  /**
   * "moss" なら MOSS-Image（自然文）で描く。省けばサイドカーの既定（SDXL）。
   * checkpoint は moss のときの DiT（Base / SFT）。画風ごとに決まっている（buildImagePrompt.ts）。
   */
  engine?: "sdxl" | "moss";
  checkpoint?: string;
  /** 配信先の blob 上限。呼び出し側が知っている値をそのまま渡す。 */
  maxBytes?: number;
  /**
   * キー色の背景を抜いて透過 PNG にする（moss のみ、maxBytes と併用不可）。長辺 maxSide まで縮める。
   * 縮めずに抜くだけなら 1024 を渡す。
   */
  cutout?: { maxSide: number };
  /** 省けばサイドカーが毎回変える。 */
  seed?: number;
  /**
   * このリクエストの待ち時間の上限（ms）。既定（IMAGEGEN_TIMEOUT_MS / エンジンごとの既定）より
   * **短くするときだけ**効く。呼び出し側に締め切りがある経路（気まぐれの場面絵、#345）が、残り時間で
   * 切るために使う。サイドカーへは送らない。
   */
  timeoutMs?: number;
};

export type GeneratedImage = {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
  /** cutout を頼んだときだけ。conflict は被写体がキー色に近くて半透明になった度合い。 */
  cutout?: { conflict: number; empty: boolean };
};

/** IMAGEGEN_BASE_URL が無ければ機能そのものを止める（isOllamaConfigured と同じ作法）。 */
export const isImageGenConfigured = (): boolean => Boolean(process.env.IMAGEGEN_BASE_URL);

/**
 * **リトライしない。**
 *
 * サイドカーは同時実行1で直列化されており、失敗の主因は
 *   (a) VRAM が足りない  (b) すでに生成が走っていて詰まっている
 * のどちらか。どちらもリトライで悪化する（(a) は次も足りず、(b) は待ち行列を伸ばして
 * 同じ GPU に載っている Ollama のテキスト生成まで巻き込む）。1回叩いて駄目なら諦める。
 * 絵は1日1枚の飾りで、無くても bot は動く。
 */
export async function requestImage(request: ImageGenRequest): Promise<GeneratedImage | null> {
  const baseUrl = process.env.IMAGEGEN_BASE_URL?.replace(/\/$/, "");
  if (!baseUrl) return null;

  // 領域プロンプトは UNet を1ステップに4回呼ぶので通常の1.6〜2倍かかる。
  // 実測は1枚 8〜26秒だが、コールドスタート（チェックポイント読み込み）が7秒ほど乗る。
  // MOSS は1枚約1分で、コールドスタートでは ComfyUI の起動も乗るので、既定は SDXL の 180秒より長く取る。
  const defaultTimeoutMs = Number(process.env.IMAGEGEN_TIMEOUT_MS ?? (request.engine === "moss" ? 300_000 : 180_000));
  const timeoutMs =
    request.timeoutMs !== undefined && Number.isFinite(request.timeoutMs)
      ? Math.max(1, Math.min(defaultTimeoutMs, request.timeoutMs))
      : defaultTimeoutMs;

  const body = {
    prompt: request.prompt,
    negative_prompt: request.negativePrompt,
    width: request.width,
    height: request.height,
    ...(request.regions?.length ? { regions: request.regions, base_weight: 0.15 } : {}),
    ...(request.loras?.length ? { lora: request.loras } : {}),
    ...(request.engine ? { engine: request.engine } : {}),
    ...(request.checkpoint ? { checkpoint: request.checkpoint } : {}),
    ...(request.maxBytes ? { max_bytes: request.maxBytes } : {}),
    ...(request.cutout ? { cutout: { type: "chroma", max_side: request.cutout.maxSide } } : {}),
    ...(request.seed !== undefined ? { seed: request.seed } : {}),
    fmt: "png" as const,
  };

  const response = await fetch(`${baseUrl}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`imagegen HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }

  const data = (await response.json()) as {
    image_b64?: string;
    mime_type?: string;
    width?: number;
    height?: number;
    meta?: Record<string, unknown>;
  };
  if (!data.image_b64) return null;

  const meta = data.meta ?? {};
  // 同じ GPU に Ollama が常駐している。追い出されていないかを毎回残す。
  // 2026-08 の障害では、スケジューラが沈黙して埋め込みが 2000 回連続で 503 を返したのに
  // Ollama は ERROR ログを1行も出さなかった。外から見ておくしかない。
  const evicted = meta.ollamaEvicted;
  if (Array.isArray(evicted) && evicted.length > 0) {
    console.warn("[WARN][IMGGEN_VRAM] 画像生成で Ollama が追い出された:", evicted);
  }
  console.log(
    `[INFO][IMGGEN] generated ${meta.encodedFormat ?? "?"} ${meta.encodedBytes ?? "?"}B ` +
      `gen=${Math.round(Number(meta.generateMs ?? 0))}ms peak=${meta.gpuUsedPeakMb ?? "?"}MiB ` +
      `regions=${meta.regions ?? 0}`,
  );

  const cutout = meta.cutout as { conflict?: unknown; empty?: unknown } | undefined;
  return {
    data: Buffer.from(data.image_b64, "base64"),
    mimeType: data.mime_type ?? "image/png",
    width: data.width ?? request.width,
    height: data.height ?? request.height,
    ...(cutout && typeof cutout.conflict === "number"
      ? { cutout: { conflict: cutout.conflict, empty: cutout.empty === true } }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// GPU の同居（docs/emoji-generation.md「GPU の同居」）
// サイドカーを叩く定期ワーカー（Nagi の絵文字、いまのbotたん）はどれもこれを守る。
// ---------------------------------------------------------------------------

/**
 * /api/ps から「全モデルが GPU に載っているか」を判定する。
 * 1つも載っていないときも false。OOM で降ろされた直後で、次のリクエストで読み直される。
 * そこへ ComfyUI を立ち上げると、また一部しか載らない（2026-10-28 の 10:42）。
 */
export function ollamaFullyOnGpu(ps: unknown): boolean {
  const models = (ps as { models?: Array<{ size?: unknown; size_vram?: unknown }> })?.models;
  if (!Array.isArray(models) || models.length === 0) return false;
  return models.every(
    (m) => typeof m.size === "number" && typeof m.size_vram === "number" && m.size_vram >= m.size,
  );
}

/** Ollama が全層 GPU に載っているかを聞く。聞けなければ false（描かない側に倒す）。 */
export async function isOllamaFullyOnGpu(ollamaBaseUrl = process.env.OLLAMA_BASE_URL): Promise<boolean> {
  if (!ollamaBaseUrl) return false;
  try {
    const response = await fetch(`${ollamaNativeUrl(ollamaBaseUrl)}/api/ps`, {
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok && ollamaFullyOnGpu(await response.json());
  } catch {
    return false;
  }
}

/**
 * サイドカーの ComfyUI を降ろして VRAM と RAM（RSS 約13GB）を返す。待ちが無くなったらすぐ呼ぶ。
 * 15分のアイドル解放を待つと、その間ずっと掴み続ける。
 */
export async function unloadImageGen(baseUrl = process.env.IMAGEGEN_BASE_URL): Promise<void> {
  if (!baseUrl) return;
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/unload`, {
    method: "POST",
    // サイドカーは描きかけを壊さないよう、生成と同じロックを取ってから降ろす。別のクライアント
    // （calendar など）が描いている最中だとその分待つ。MOSS は2人の絵で1枚150秒かかるので、
    // 60秒では待ちきれずに打ち切っていた（2026-12-08、降ろす処理自体はその後サーバ側で走った）。
    signal: AbortSignal.timeout(200_000),
  });
  if (!response.ok) throw new Error(`imagegen /unload HTTP ${response.status}`);
}
