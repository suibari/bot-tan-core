import { config } from "../../config.js";
import type { ModerationDecision } from "./rules.js";
import { nagiRecordUrl } from "../nagiLinks.js";
import { explanationFailureVersion, explanationVersion } from "../emojiExplanationVersion.js";

/**
 * 運用者向けの Discord 通知。
 *
 * AppView と discord_bot は同じホストで動くので、outbox もポーラーも挟まず
 * discord_bot の内部 HTTP（解除ボタン付き）を直接叩き、繋がらなければ Webhook へ送る。
 * 絵文字の解説の通知（explanation_subject 付き）だけは、専用のチャンネル・Webhook があればそちらへ出る
 * （discord_bot の DISCORD_EMOJI_EXPLANATION_CHANNEL_ID、NAGI_EMOJI_EXPLANATION_DISCORD_WEBHOOK_URL）。
 * 判定は取り込みと非同期なので、ここが失敗しても取り込み・投稿は一切影響を受けない（ログだけ残す）。
 */

const TIMEOUT_MS = 10_000;
const IMAGE_TIMEOUT_MS = 10_000;
const MAX_IMAGE_BYTES = 2_100_000;
/** OpenAI 障害の連投を防ぐ。復旧するまでアラートは1回だけ。 */
const FAILURE_ALERT_THRESHOLD = 5;

let consecutiveFailures = 0;
let outageAlerted = false;

type DiscordEmbed = {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  image?: { url: string };
};

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

const extension = (contentType: string): string => {
  if (contentType.includes("png")) return "png";
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("gif")) return "gif";
  return "jpg";
};

async function downloadImages(imageUrls: string[]): Promise<{
  files: Array<{ blob: Blob; filename: string }>;
  embeds: DiscordEmbed[];
  failures: string[];
}> {
  const results = await Promise.all(
    imageUrls.slice(0, 8).map(async (url, index) => {
      const filenameBase = `moderation-${index + 1}`;
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.startsWith("image/"))
          throw new Error(
            `unexpected content-type ${contentType || "(empty)"}`,
          );
        const declared = Number(response.headers.get("content-length") ?? "0");
        if (declared > MAX_IMAGE_BYTES)
          throw new Error(`image is too large (${declared} bytes)`);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > MAX_IMAGE_BYTES)
          throw new Error(`image is too large (${bytes.byteLength} bytes)`);
        const filename = `${filenameBase}.${extension(contentType)}`;
        return {
          file: { blob: new Blob([bytes], { type: contentType }), filename },
          embed: { image: { url: `attachment://${filename}` } },
        };
      } catch (error) {
        return {
          embed: { image: { url } },
          failure: `image ${index + 1}: ${String(error)}`,
        };
      }
    }),
  );
  const files: Array<{ blob: Blob; filename: string }> = [];
  const embeds: DiscordEmbed[] = [];
  const failures: string[] = [];
  for (const result of results) {
    if (result.file) files.push(result.file);
    embeds.push(result.embed);
    if (result.failure) failures.push(result.failure);
  }
  return { files, embeds, failures };
}

/**
 * 解除ボタンを付ける対象。discord_bot にだけ渡り、Webhook では使えない。
 * cid は判定した内容のもの。bot はこれを通知に書き込み、押されたら AppView へ返す。
 */
type NoticeAction = { uri: string; cid: string; decision: ModerationDecision };

/**
 * 絵文字の解説の通知に付けるボタンの対象（nagi_client #480）。discord_bot が embed のフッターに書き、
 * 押されたら /internal/emoji-explanations/action へ返す。k: 確認待ち（held）・公開中（published）・
 * 解説なし（failed）のどれか、u: 絵文字の URI、c: 画像の cid、v: 通知に載せた文（failed は失敗の記録）のハッシュ。
 */
export type ExplanationNoticeSubject = { k: "held" | "published" | "failed"; u: string; c: string; v: string };

/**
 * discord_bot 経由で投稿する。ボタン付きメッセージは bot でしか送れない（通常の
 * Webhook は components を受け付けない）。bot が落ちている・未設定なら false。
 */
async function postViaBot(
  url: string,
  payload: object,
  files: Array<{ blob: Blob; filename: string }>,
  action: NoticeAction | undefined,
  explanation?: ExplanationNoticeSubject,
): Promise<boolean> {
  if (!url) return false;
  try {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    files.forEach((file, index) =>
      form.append(`files[${index}]`, file.blob, file.filename),
    );
    if (action) {
      form.append("moderation_uri", action.uri);
      form.append("moderation_cid", action.cid);
      form.append("moderation_decision", action.decision);
    }
    if (explanation) form.append("explanation_subject", JSON.stringify(explanation));
    const response = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return true;
    console.warn(
      `[moderation] discord_bot returned HTTP ${response.status}; falling back to webhook`,
    );
  } catch (error) {
    console.warn(
      `[moderation] discord_bot unreachable; falling back to webhook: ${String(error)}`,
    );
  }
  return false;
}

async function post(
  content: string,
  embeds: DiscordEmbed[] = [],
  imageUrls: string[] = [],
  action?: NoticeAction,
  explanation?: ExplanationNoticeSubject,
): Promise<void> {
  // 絵文字の解説の通知は専用の Webhook へ（未設定ならモデレーション用と同じ値が入っている）。
  // discord_bot 側も explanation_subject の有無で同じように投稿先のチャンネルを分ける。
  const webhook = explanation
    ? config.moderation?.explanationDiscordWebhookUrl
    : config.moderation?.discordWebhookUrl;
  const botUrl = config.moderation?.discordBotInternalUrl ?? "";
  if (!webhook && !botUrl) return;
  try {
    const downloaded = imageUrls.length
      ? await downloadImages(imageUrls)
      : { files: [], embeds: [], failures: [] };
    const deliveryNotes = downloaded.failures.length
      ? `\n${downloaded.failures.map((failure) => `⚠️ ${failure}`).join("\n")}`
      : "";
    const payload = {
      content: truncate(`${content}${deliveryNotes}`, 2_000),
      embeds: [...embeds, ...downloaded.embeds].slice(0, 10),
      allowed_mentions: { parse: [] },
    };
    if (await postViaBot(botUrl, payload, downloaded.files, action, explanation)) return;
    if (!webhook) {
      console.error(
        "[ERROR][moderation] discord_bot failed and no webhook fallback is configured",
      );
      return;
    }
    const form = downloaded.files.length ? new FormData() : undefined;
    if (form) {
      form.append("payload_json", JSON.stringify(payload));
      downloaded.files.forEach((file, index) =>
        form.append(`files[${index}]`, file.blob, file.filename),
      );
    }
    const response = await fetch(webhook, {
      method: "POST",
      ...(form ? {} : { headers: { "content-type": "application/json" } }),
      body: form ?? JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok)
      console.error(
        `[ERROR][moderation] Discord webhook returned HTTP ${response.status}`,
      );
  } catch (error) {
    console.error("[ERROR][moderation] Discord webhook failed:", error);
  }
}

export type ModerationNotice = {
  decision: ModerationDecision;
  collection: string;
  uri: string;
  /** 判定した内容の cid（プロフィールは内容のハッシュ）。解除ボタンをこの内容に結び付ける。 */
  cid: string;
  did: string;
  labels: string[];
  category: string;
  score: number;
  ruleVersion: string;
  /** 判定時点で AppView に既存行があったか。create / update の別。 */
  update: boolean;
  texts: string[];
  imageUrls: string[];
  reasons: string[];
};

const HEADLINE: Record<ModerationDecision, string> = {
  allow: "",
  label: "🏷️ ラベル付与",
  "reject-policy": "⛔ 保存拒否（規約違反）",
  "reject-invalid": "⚠️ 保存見送り（入力不正・規約違反ではありません）",
};

/** 判定結果の通知。allow は通知しない。 */
export async function notifyDecision(notice: ModerationNotice): Promise<void> {
  if (notice.decision === "allow") return;
  const link = nagiRecordUrl(notice.uri) ?? "";
  const lines = [
    HEADLINE[notice.decision],
    `collection: \`${notice.collection}\` (${notice.update ? "update" : "create"})`,
    `author: \`${notice.did}\``,
    `uri: \`${notice.uri}\``,
    notice.labels.length ? `labels: \`${notice.labels.join(", ")}\`` : "",
    notice.category
      ? `category: \`${notice.category}\` (${(notice.score * 100).toFixed(1)}%)`
      : "",
    `rule: \`${notice.ruleVersion}\``,
    link,
  ].filter(Boolean);
  const detail = [
    notice.texts.length ? notice.texts.join("\n\n") : "（本文なし）",
    notice.reasons.length ? `\n\n判定詳細:\n${notice.reasons.join("\n")}` : "",
  ].join("");
  await post(
    lines.join("\n"),
    [
      {
        title: "判定対象の本文・メタデータ",
        description: truncate(detail, 4_096),
        color: notice.decision === "reject-policy" ? 0xc0392b : 0xf39c12,
      },
    ],
    notice.imageUrls,
    { uri: notice.uri, cid: notice.cid, decision: notice.decision },
  );
}

/**
 * OpenAI 障害の記録。連続失敗が閾値を超えたら一度だけアラートを出し、
 * 成功したら次の障害に備えて状態を戻す。
 *
 * 戻り値は現在の連続失敗回数。ワーカーがバックオフの長さを決めるのに使う。
 */
export async function recordModerationFailure(error: unknown): Promise<number> {
  consecutiveFailures++;
  if (consecutiveFailures < FAILURE_ALERT_THRESHOLD || outageAlerted)
    return consecutiveFailures;
  outageAlerted = true;
  await post(
    [
      "🚨 モデレーション判定が連続失敗しています",
      `連続失敗: ${consecutiveFailures} 回`,
      `直近のエラー: \`${String(error).slice(0, 500)}\``,
      "取り込みと投稿は継続しています（判定待ちのまま溜まります）。",
    ].join("\n"),
  );
  return consecutiveFailures;
}

export async function recordModerationSuccess(): Promise<void> {
  if (outageAlerted) {
    outageAlerted = false;
    await post("✅ モデレーション判定が復旧しました");
  }
  consecutiveFailures = 0;
}

/** テスト用。モジュールスコープの障害カウンタを戻す。 */
export function resetModerationFailureState(): void {
  consecutiveFailures = 0;
  outageAlerted = false;
}

type ExplanationNotice = {
  uri: string;
  name: string;
  /** 解説を書いたときの画像の cid。 */
  cid: string;
  short: { ja: string; en: string };
  long: { ja: string; en: string };
  /** 元ネタのヒント（報告した人の記入、または作り直しに運営が添えたもの）。 */
  hint?: string;
  /** 作り直しに運営が書いた正しい言葉。 */
  phrase?: string;
  /** 作り直しに運営が描写・使う場面を書いたか。 */
  described?: boolean;
};

const EXPLANATION_COMMAND = "pnpm --filter nagi-appview emoji:explanations";

const explanationSubject = (
  kind: ExplanationNoticeSubject["k"],
  notice: ExplanationNotice,
): ExplanationNoticeSubject => ({ k: kind, u: notice.uri, c: notice.cid, v: explanationVersion(notice) });

/**
 * ヒントの欄。利用者の自由記入なので、メンションや装飾が効かないようコードブロックに入れる
 * （reports/notify.ts の本文と同じ）。discord_bot は作り直しの入力欄の初期値をここから読むので、
 * 名前は apps/discord_bot/src/explanationNotice.ts の HINT_FIELD_PREFIX と合わせる。
 */
const hintFields = (label: string, hint: string | undefined) =>
  hint
    ? [{ name: `ヒント：${label}`, value: `\`\`\`\n${truncate(hint.replaceAll("```", "ˋˋˋ"), 1_000)}\n\`\`\`` }]
    : [];

/** 正しい言葉の欄。名前は discord_bot の PHRASE_FIELD_PREFIX と合わせる（続けて作り直すときの初期値）。 */
const phraseFields = (phrase: string | undefined) =>
  phrase
    ? [{ name: "正しい言葉：作り直しに使ったもの", value: `\`\`\`\n${phrase.replaceAll("```", "ˋˋˋ")}\n\`\`\`` }]
    : [];

/** 描写は中身を載せず、使ったことだけを示す。初期値は discord_bot が AppView から読む。 */
const describedFields = (described: boolean | undefined) =>
  described ? [{ name: "描写・使う場面", value: "描写あり" }] : [];

const explanationTexts = (notice: ExplanationNotice) => [
  `短い版 ja: ${notice.short.ja}`,
  `短い版 en: ${notice.short.en}`,
  `長い版 ja: ${notice.long.ja}`,
  `長い版 en: ${notice.long.en}`,
];

/**
 * 絵文字の解説を公開せず確認待ちにした通知（nagi_client #480）。承認・却下・作り直しはボタンで行う。
 * discord_bot が落ちているときは Webhook（ボタンなし）になるので、コマンドも載せておく。失敗しても
 * 生成は止めない。
 */
export async function notifyEmojiExplanationHeld(
  notice: ExplanationNotice & { reasons: string[] },
): Promise<void> {
  await post(
    [
      "🔎 絵文字の解説を確認待ちにしました（公開していません）",
      `emoji: \`${notice.name}\``,
      `uri: \`${notice.uri}\``,
      `公開する: \`${EXPLANATION_COMMAND} --approve ${notice.uri}\``,
      `公開しない: \`${EXPLANATION_COMMAND} --reject ${notice.uri}\``,
      `作り直す: \`${EXPLANATION_COMMAND} --regenerate ${notice.uri}\``,
    ].join("\n"),
    [
      {
        title: "止めた理由と解説",
        description: truncate(
          [notice.reasons.map((reason) => `- ${reason}`).join("\n"), "", ...explanationTexts(notice)].join("\n"),
          4_096,
        ),
        color: 0xf39c12,
        fields: [...phraseFields(notice.phrase), ...describedFields(notice.described), ...hintFields("作り直しに使ったもの", notice.hint)],
      },
    ],
    [],
    undefined,
    explanationSubject("held", notice),
  );
}

const EXPLANATION_REPORT_REASON_LABELS: Record<string, string> = {
  wrongOrigin: "元ネタが違う",
  hurtful: "人を傷つける内容",
  other: "その他",
};

/**
 * 利用者が絵文字の解説を報告した通知（nagi_client #480）。その解説への最初の報告と、報告した人が
 * 初めて元ネタを書いたときに送る。報告では解説を消さない（公開したまま）。そのままにする・取り下げる・
 * 作り直すはボタンで行う（discord_bot が落ちているときのためにコマンドも載せる）。
 */
export async function notifyEmojiExplanationReported(
  notice: ExplanationNotice & { reason: string },
): Promise<void> {
  await post(
    [
      "📝 絵文字の解説に報告が届きました（公開したままです）",
      `emoji: \`${notice.name}\``,
      `uri: \`${notice.uri}\``,
      `理由: ${EXPLANATION_REPORT_REASON_LABELS[notice.reason] ?? notice.reason}`,
      `報告の一覧: \`${EXPLANATION_COMMAND} --reported\``,
      `そのままにする: \`${EXPLANATION_COMMAND} --dismiss ${notice.uri}\``,
      `取り下げる: \`${EXPLANATION_COMMAND} --withdraw ${notice.uri}\``,
      `作り直す: \`${EXPLANATION_COMMAND} --regenerate ${notice.uri}\``,
    ].join("\n"),
    [
      {
        title: "公開中の解説",
        description: truncate(explanationTexts(notice).join("\n"), 4_096),
        color: 0x3498db,
        fields: hintFields("報告した人の記入（未確認）", notice.hint),
      },
    ],
    [],
    undefined,
    explanationSubject("published", notice),
  );
}

/**
 * 運営が選んだ作り直しが終わり、公開した通知（nagi_client #480）。ヒントが効いたかをここで見て、
 * まだ違えば同じ通知のボタンからもう一度直せる。
 */
export async function notifyEmojiExplanationRegenerated(
  notice: ExplanationNotice & { works: string[] },
): Promise<void> {
  await post(
    [
      "🔁 絵文字の解説を作り直して公開しました",
      `emoji: \`${notice.name}\``,
      `uri: \`${notice.uri}\``,
      `裏の取れた作品名: ${notice.works.length ? notice.works.map((work) => `\`${work}\``).join("、") : "なし（作品名には触れていません）"}`,
    ].join("\n"),
    [
      {
        title: "公開中の解説",
        description: truncate(explanationTexts(notice).join("\n"), 4_096),
        color: 0x2ecc71,
        fields: [...phraseFields(notice.phrase), ...describedFields(notice.described), ...hintFields("作り直しに使ったもの", notice.hint)],
      },
    ],
    [],
    undefined,
    explanationSubject("published", notice),
  );
}

/**
 * 解説を書けないまま打ち切った（最終失敗、解説なし）通知。途中の失敗と検索の枠切れでは送らない。
 * 作り直しのボタンは「書いてある文字」「絵柄・使う場面」「元ネタ」の入力欄を開く。
 */
export async function notifyEmojiExplanationFailed(
  notice: Pick<ExplanationNotice, "uri" | "name" | "cid" | "hint" | "phrase" | "described"> & {
    /** 失敗の記録（explanation_review）の時刻。ボタンをこの失敗に結び付ける。 */
    heldAt: string;
    reason: string;
    /** 運営が選んだ作り直しの結果か。 */
    regenerating: boolean;
  },
): Promise<void> {
  await post(
    [
      `🫥 絵文字の解説を${notice.regenerating ? "作り直しましたが、" : ""}書けませんでした（解説なし。自動ではもう書き直しません）`,
      `emoji: \`${notice.name}\``,
      `uri: \`${notice.uri}\``,
      `作り直す: \`${EXPLANATION_COMMAND} --regenerate ${notice.uri} --phrase "正しい言葉" --description "描写・使う場面" --hint "元ネタ"\``,
      `解説なしの一覧: \`${EXPLANATION_COMMAND} --unexplained\``,
    ].join("\n"),
    [
      {
        title: "最後に書けなかった理由",
        description: truncate(notice.reason, 4_096),
        color: 0x95a5a6,
        fields: [...phraseFields(notice.phrase), ...describedFields(notice.described), ...hintFields("作り直しに使ったもの", notice.hint)],
      },
    ],
    [],
    undefined,
    { k: "failed", u: notice.uri, c: notice.cid, v: explanationFailureVersion(notice) },
  );
}
