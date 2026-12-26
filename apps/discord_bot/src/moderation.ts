import http from 'node:http';
import {
  AttachmentBuilder,
  type ButtonInteraction,
  type Client,
  type Interaction,
  type ModalSubmitInteraction,
} from 'discord.js';
import {
  appendResult,
  EXPLANATION_HINT_INPUT_ID,
  EXPLANATION_DESCRIPTION_INPUT_ID,
  EXPLANATION_MODAL_ID,
  EXPLANATION_PHRASE_INPUT_ID,
  explanationAllows,
  explanationButtons,
  explanationCustomId,
  explanationFooter,
  explanationModal,
  explanationResultLine,
  normalizeExplanationSubject,
  noticeHint,
  noticePhrase,
  parseExplanationCustomId,
  parseExplanationSubject,
  stillEnabled,
  type ExplanationAction,
  type ExplanationStatus,
  type ExplanationSubject,
} from './explanationNotice.js';
import {
  canModerate,
  moderationCustomId,
  noticeFooter,
  overrideResultLine,
  parseModerationCustomId,
  parseNoticeSubject,
  type OverrideResponse,
} from './moderationNotice.js';
import {
  actionResultLine,
  applyButton,
  buttonJson,
  emojiAuthorOfUri,
  excludeConfirmText,
  normalizeReportSubject,
  parseReportCustomId,
  parseReportSubject,
  replaceButton,
  reportButtons,
  reportConfirmCustomId,
  reportCustomId,
  reportFooter,
  reportTarget,
  rowsJson,
  undoButton,
  type OperatorTarget,
  type ReportButtonAction,
  type ReportSubject,
} from './reportNotice.js';

/**
 * Nagi AppView のモデレーション通知を、解除ボタン付きで投稿する。
 *
 * 通常の Webhook は components を受け付けないので、AppView は Webhook より先にここへ
 * 同じ multipart（payload_json + files[n]）を送ってくる。ここが落ちていれば AppView は
 * Webhook（ボタン無し）へフォールバックする。
 *
 * 内部 HTTP は 127.0.0.1 にだけ束縛し、それを認可とする（AppView の /internal と同じ）。
 */

// index.ts と同じく、discord.js の型解決の不具合（TS2460）を避けるため値を手で持つ。
const COMPONENT_ACTION_ROW = 1;
const COMPONENT_BUTTON = 2;
const BUTTON_STYLE_SUCCESS = 3;
const PERMISSION_MANAGE_GUILD = 1n << 5n;

/** Web API の型は lib 設定の都合で解決できないので、使う形だけを書く。 */
type FormFields = { get(name: string): unknown };
type JsonResponse = { ok: boolean; status: number; json(): Promise<unknown> };

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const APPVIEW_TIMEOUT_MS = 60_000;
/** 入力欄は3秒以内に開かないといけない。間に合わなければ描写の初期値は空にする。 */
const DESCRIPTION_TIMEOUT_MS = 1_200;

export type ModerationConfig = {
  channelId: string;
  /** 通報の通知の投稿先。無ければモデレーション通知と同じチャンネル。 */
  reportChannelId?: string;
  /** 絵文字の解説の通知の投稿先。無ければモデレーション通知と同じチャンネル。 */
  explanationChannelId?: string;
  moderatorRoleId?: string;
  port: number;
  appviewOverrideUrl: string;
  /** 運営の全体措置（API-19・API-20）を記録・取り消す AppView の内部 API。 */
  appviewReportActionUrl: string;
  /** 作者単位の全体非表示の確認に出す、作者の絵文字数。 */
  appviewEmojiAuthorUrl: string;
  /** 絵文字の解説の確認・報告を処理する AppView の内部 API（nagi_client #480）。 */
  appviewExplanationActionUrl: string;
  /** 運営が前回書いた描写を読む AppView の内部 API（入力欄の初期値）。 */
  appviewExplanationDescriptionUrl: string;
};

function releaseRow(customId: string, disabled = false) {
  return {
    type: COMPONENT_ACTION_ROW,
    components: [
      {
        type: COMPONENT_BUTTON,
        style: BUTTON_STYLE_SUCCESS,
        custom_id: customId,
        label: '解除（表示を戻す）',
        disabled,
      },
    ],
  };
}

/**
 * 通知の投稿先。AppView が付けてくる対象の種類で決める（通報は report_subject、絵文字の解説は
 * explanation_subject）。専用のチャンネルが無ければモデレーション通知と同じチャンネルへ出す。
 */
export function noticeChannelId(
  config: Pick<ModerationConfig, 'channelId' | 'reportChannelId' | 'explanationChannelId'>,
  form: Pick<FormFields, 'get'>,
): string {
  const report = form.get('report_subject');
  if (typeof report === 'string' && report) return config.reportChannelId ?? config.channelId;
  const explanation = form.get('explanation_subject');
  if (typeof explanation === 'string' && explanation) return config.explanationChannelId ?? config.channelId;
  return config.channelId;
}

async function relayNotice(
  client: Client,
  config: ModerationConfig,
  form: FormFields,
): Promise<void> {
  const payload = JSON.parse(String(form.get('payload_json') ?? '{}'));
  const files: AttachmentBuilder[] = [];
  for (let index = 0; ; index++) {
    const file = form.get(`files[${index}]`) as
      | { name: string; arrayBuffer(): Promise<ArrayBuffer> }
      | null;
    if (!file || typeof file !== 'object' || !('arrayBuffer' in file)) break;
    files.push(
      new AttachmentBuilder(Buffer.from(await file.arrayBuffer()), {
        name: file.name,
      }),
    );
  }

  const content: string = payload.content ?? '';
  const embeds: Array<Record<string, unknown>> = payload.embeds ?? [];
  const uri = form.get('moderation_uri');
  const cid = form.get('moderation_cid');
  const reportSubjectRaw = form.get('report_subject');
  const explanationSubjectRaw = form.get('explanation_subject');
  const components: Array<Record<string, unknown>> = [];
  const channelId = noticeChannelId(config, form);
  if (typeof reportSubjectRaw === 'string' && reportSubjectRaw) {
    // 通報の通知。押されたときに対象をここから読み戻す（bot の投稿は他人が編集できない）。
    const subject = normalizeReportSubject(JSON.parse(reportSubjectRaw));
    if (subject) {
      if (!embeds.length) embeds.push({});
      embeds[0] = { ...embeds[0], footer: { text: reportFooter(subject) } };
      components.push(...rowsJson(reportButtons(subject).map(buttonJson)));
    }
  } else if (typeof explanationSubjectRaw === 'string' && explanationSubjectRaw) {
    // 絵文字の解説の通知。対象と、通知に載せた文のハッシュをフッターに書く。
    const subject = normalizeExplanationSubject(JSON.parse(explanationSubjectRaw));
    if (subject) {
      if (!embeds.length) embeds.push({});
      embeds[0] = { ...embeds[0], footer: { text: explanationFooter(subject) } };
      components.push(...rowsJson(explanationButtons(subject).map(buttonJson)));
    }
  } else if (typeof uri === 'string' && uri && typeof cid === 'string' && cid) {
    // 押されたときに「どの内容を見て解除したか」をここから読み戻す。
    if (!embeds.length) embeds.push({});
    embeds[0] = { ...embeds[0], footer: { text: noticeFooter(uri, cid) } };
    const row = releaseRow(moderationCustomId('allow'));
    // 絵文字の自動判定には、作者単位で全体非表示にするボタンも付ける（API-20）。
    if (emojiAuthorOfUri(uri))
      row.components.push(
        buttonJson(applyButton(null, 'exclude', 0)) as unknown as (typeof row.components)[number],
      );
    components.push(row);
  }

  const channel = await client.channels.fetch(channelId);
  if (!channel?.isSendable())
    throw new Error(`moderation channel ${channelId} is not sendable`);
  await channel.send({
    content: content.slice(0, 2_000),
    embeds,
    files,
    components: components as any,
    allowedMentions: { parse: [] },
  });
}

export function startModerationNoticeServer(
  client: Client,
  config: ModerationConfig,
): http.Server {
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, body: string) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(body);
    };
    if (req.method !== 'POST' || req.url !== '/moderation/notices')
      return reply(404, 'not found');
    // AppView はこの 503 を見て Webhook へフォールバックする。
    if (!client.isReady()) return reply(503, 'discord client is not ready');
    const declared = Number(req.headers['content-length'] ?? '0');
    if (declared > MAX_BODY_BYTES) return reply(413, 'too large');
    try {
      const request = new Request('http://127.0.0.1/moderation/notices', {
        method: 'POST',
        headers: req.headers as Record<string, string>,
        body: req as unknown as ReadableStream,
        duplex: 'half',
      } as RequestInit);
      const form = (await request.formData()) as unknown as FormFields;
      await relayNotice(client, config, form);
      reply(204, '');
    } catch (err) {
      console.error('[ERROR][DISCORD_MODERATION] Failed to relay notice:', err);
      if (!res.headersSent) reply(502, 'relay failed');
    }
  });
  server.listen(config.port, '127.0.0.1', () =>
    console.log(
      `✔ [DISCORD] Moderation notice API listening on 127.0.0.1:${config.port}`,
    ),
  );
  return server;
}

function isModerator(interaction: ButtonInteraction | ModalSubmitInteraction, config: ModerationConfig): boolean {
  const member = interaction.member;
  const roleIds =
    member && 'cache' in member.roles
      ? member.roles.cache.keys()
      : ((member?.roles as string[] | undefined) ?? []);
  return canModerate(
    {
      roleIds,
      manageGuild:
        interaction.memberPermissions?.has(PERMISSION_MANAGE_GUILD) ??
        false,
    },
    config.moderatorRoleId,
  );
}

async function handleRelease(
  interaction: ButtonInteraction,
  config: ModerationConfig,
  action: 'allow',
): Promise<void> {
  if (!isModerator(interaction, config)) {
    await interaction.reply({
      content: '❌ 解除できるのはモデレーターだけです。',
      ephemeral: true,
    });
    return;
  }

  // bot 自身の投稿のフッターだけを信じる（他人は編集できない）。
  const subject =
    interaction.message.author.id === interaction.client.user.id
      ? parseNoticeSubject(interaction.message.embeds[0]?.footer?.text)
      : null;
  if (!subject) {
    await interaction.reply({
      content: '❌ この通知から判定対象を読み取れませんでした。',
      ephemeral: true,
    });
    return;
  }

  // AppView は PDS からの取り直しを挟むので、3秒の応答期限を先に確保する。
  await interaction.deferUpdate();
  const actor = `${interaction.user.tag} (${interaction.user.id})`;
  try {
    const response = (await fetch(config.appviewOverrideUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uri: subject.uri, cid: subject.cid, action, actor }),
      signal: AbortSignal.timeout(APPVIEW_TIMEOUT_MS),
    })) as unknown as JsonResponse;
    if (!response.ok && response.status !== 404)
      throw new Error(`AppView returned HTTP ${response.status}`);
    const result = (await response.json()) as OverrideResponse;
    const line = overrideResultLine(result, interaction.user.tag);
    await interaction.editReply({
      content: `${interaction.message.content}\n\n${line}`.slice(0, 2_000),
      components: [releaseRow(interaction.customId, true)] as any,
    });
    console.log(
      `[INFO][DISCORD_MODERATION] ${actor} released ${subject.uri} (${subject.cid}): ${result.status}`,
    );
  } catch (err) {
    console.error(
      `[ERROR][DISCORD_MODERATION] Release failed for ${subject.uri}:`,
      err,
    );
    await interaction.followUp({
      content: `❌ 解除に失敗しました: ${String(err).slice(0, 300)}`,
      ephemeral: true,
    });
  }
}

type NoticeMessage = ButtonInteraction['message'];

/**
 * 通知から措置の対象を読む。通報の通知は report フッター、自動判定の通知は subject フッター
 * （絵文字の作者単位の除外だけ）。bot 自身の投稿のフッターだけを信じる。
 */
function noticeTarget(
  message: NoticeMessage,
  botUserId: string,
  action: ReportButtonAction,
  index?: number,
): { target: OperatorTarget; subject: ReportSubject | null } | null {
  if (message.author.id !== botUserId) return null;
  const footer = message.embeds[0]?.footer?.text;
  const subject = parseReportSubject(footer);
  if (subject) {
    const target = reportTarget(subject, action, index);
    return target ? { target, subject } : null;
  }
  const moderated = parseNoticeSubject(footer);
  const did = moderated ? emojiAuthorOfUri(moderated.uri) : null;
  return action === 'exclude' && index === 0 && did
    ? { target: { targetType: 'emoji_author', targetKey: did, action }, subject: null }
    : null;
}

async function callReportAction(
  config: ModerationConfig,
  target: OperatorTarget,
  actor: string,
  revert: boolean,
): Promise<void> {
  const response = (await fetch(config.appviewReportActionUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...target, actor, ...(revert ? { revert: true } : {}) }),
    signal: AbortSignal.timeout(APPVIEW_TIMEOUT_MS),
  })) as unknown as JsonResponse;
  if (!response.ok) throw new Error(`AppView returned HTTP ${response.status}`);
}

/** 措置を記録（または取り消し）して、元の通知に結果の行を足し、ボタンを差し替える。 */
async function applyToNotice(
  message: NoticeMessage,
  config: ModerationConfig,
  actorTag: string,
  actor: string,
  found: { target: OperatorTarget; subject: ReportSubject | null },
  action: ReportButtonAction,
  index: number | undefined,
  revert: boolean,
): Promise<void> {
  await callReportAction(config, found.target, actor, revert);
  const rows = message.components.map((row) => row.toJSON()) as unknown as Parameters<typeof replaceButton>[0];
  const next = revert
    ? replaceButton(rows, `rep:undo:${action}${index === undefined ? '' : `:${index}`}`, applyButton(found.subject, action, index))
    : replaceButton(rows, reportCustomId(action, index), undoButton(action, index));
  await message.edit({
    content: `${message.content}\n${actionResultLine(found.target, actorTag, revert)}`.slice(0, 2_000),
    components: next as any,
  });
  console.log(
    `[INFO][DISCORD_MODERATION] ${actor} ${revert ? 'reverted' : 'applied'} ${found.target.action} ${found.target.targetType} ${found.target.targetKey}`,
  );
}

async function handleReportButton(
  interaction: ButtonInteraction,
  config: ModerationConfig,
  parsed: NonNullable<ReturnType<typeof parseReportCustomId>>,
): Promise<void> {
  const noticeChannels = [config.channelId, config.reportChannelId];
  if (!noticeChannels.includes(interaction.channelId) || !isModerator(interaction, config)) {
    await interaction.reply({ content: '❌ 措置を取れるのはモデレーターだけです。', ephemeral: true });
    return;
  }
  const actor = `${interaction.user.tag} (${interaction.user.id})`;
  const botUserId = interaction.client.user.id;

  if (parsed.kind === 'confirm') {
    // 押した人にだけ見える確認から来た。元の通知を読み戻して実行する。
    const channel = interaction.channel;
    const original =
      channel && 'messages' in channel
        ? await channel.messages.fetch(parsed.messageId).catch(() => null)
        : null;
    const found = original && noticeTarget(original, botUserId, 'exclude', parsed.index);
    if (!original || !found) {
      await interaction.update({ content: '❌ 元の通知から対象を読み取れませんでした。', components: [] });
      return;
    }
    await interaction.deferUpdate();
    await applyToNotice(original, config, interaction.user.tag, actor, found, 'exclude', parsed.index, false);
    await interaction.editReply({ content: '✅ この人の絵文字をすべて全体非表示にしました。', components: [] });
    return;
  }

  const found = noticeTarget(interaction.message, botUserId, parsed.action, parsed.index);
  if (!found) {
    await interaction.reply({ content: '❌ この通知から対象を読み取れませんでした。', ephemeral: true });
    return;
  }

  if (parsed.kind === 'apply' && parsed.action === 'exclude') {
    // 人単位で広く効くので、件数を示して押した人にだけ確認する。
    const url = new URL(config.appviewEmojiAuthorUrl);
    url.searchParams.set('did', found.target.targetKey);
    const response = (await fetch(url, { signal: AbortSignal.timeout(APPVIEW_TIMEOUT_MS) })) as unknown as JsonResponse;
    const count = response.ok ? ((await response.json()) as { count?: number }).count ?? 0 : 0;
    await interaction.reply({
      content: excludeConfirmText(found.target.targetKey, count),
      components: rowsJson([
        buttonJson({
          customId: reportConfirmCustomId(parsed.index!, interaction.message.id),
          label: '実行する',
          style: 'danger',
        }),
      ]) as any,
      ephemeral: true,
    });
    return;
  }

  await interaction.deferUpdate();
  await applyToNotice(
    interaction.message,
    config,
    interaction.user.tag,
    actor,
    found,
    parsed.action,
    parsed.index,
    parsed.kind === 'undo',
  );
}

/** 運営が前回書いた描写。取れなければ空（入力欄を開くほうを優先する）。 */
async function previousDescription(config: ModerationConfig, subject: ExplanationSubject): Promise<string> {
  try {
    const url = new URL(config.appviewExplanationDescriptionUrl);
    url.searchParams.set('uri', subject.u);
    url.searchParams.set('cid', subject.c);
    const response = (await fetch(url, {
      signal: AbortSignal.timeout(DESCRIPTION_TIMEOUT_MS),
    })) as unknown as JsonResponse;
    if (!response.ok) throw new Error(`AppView returned HTTP ${response.status}`);
    return ((await response.json()) as { description?: string }).description ?? '';
  } catch (err) {
    console.warn('[WARN][DISCORD_MODERATION] previous description is unavailable:', err);
    return '';
  }
}

/**
 * 絵文字の解説の通知のボタン（nagi_client #480）。作り直しは入力欄を開き、送信で実行する。
 * 権限は送信のときにも確かめる。対象は bot 自身の投稿のフッターだけを信じる。
 */
export async function handleExplanation(
  interaction: ButtonInteraction | ModalSubmitInteraction,
  config: ModerationConfig,
  action: ExplanationAction,
): Promise<void> {
  // 専用チャンネルを設定する前にモデレーション（・通報）のチャンネルへ出した通知も押せるよう、全部を受ける。
  const noticeChannels = [config.channelId, config.reportChannelId, config.explanationChannelId];
  if (!interaction.channelId || !noticeChannels.includes(interaction.channelId) || !isModerator(interaction, config)) {
    await interaction.reply({ content: '❌ 操作できるのはモデレーターだけです。', ephemeral: true });
    return;
  }
  const message = interaction.message;
  const subject =
    message && message.author.id === interaction.client.user.id
      ? parseExplanationSubject(message.embeds[0]?.footer?.text)
      : null;
  if (!message || !subject || !explanationAllows(subject, action)) {
    await interaction.reply({ content: '❌ この通知から対象の解説を読み取れませんでした。', ephemeral: true });
    return;
  }

  let hint = '';
  let phrase = '';
  let description = '';
  if (action === 'regenerate') {
    if (interaction.isButton()) {
      // 3秒の応答期限があるので、通知に載せたヒントと正しい言葉を初期値にする。描写だけは通知に載せないので聞く。
      const fields = message.embeds[0]?.fields;
      const previous = await previousDescription(config, subject);
      await interaction.showModal(explanationModal(noticeHint(fields), noticePhrase(fields), previous) as any);
      return;
    }
    hint = interaction.fields.getTextInputValue(EXPLANATION_HINT_INPUT_ID).trim();
    phrase = interaction.fields.getTextInputValue(EXPLANATION_PHRASE_INPUT_ID).trim();
    description = interaction.fields.getTextInputValue(EXPLANATION_DESCRIPTION_INPUT_ID).trim();
  }

  if (interaction.isButton()) await interaction.deferUpdate();
  else if (interaction.isFromMessage()) await interaction.deferUpdate();
  const actor = `${interaction.user.tag} (${interaction.user.id})`;
  const response = (await fetch(config.appviewExplanationActionUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      uri: subject.u,
      cid: subject.c,
      version: subject.v,
      action,
      actor,
      ...(hint ? { hint } : {}),
      ...(phrase ? { phrase } : {}),
      ...(description ? { description } : {}),
    }),
    signal: AbortSignal.timeout(APPVIEW_TIMEOUT_MS),
  })) as unknown as JsonResponse;
  if (!response.ok) throw new Error(`AppView returned HTTP ${response.status}`);
  const { status } = (await response.json()) as { status: ExplanationStatus };

  const enabled = stillEnabled(action, status).map(explanationCustomId);
  const buttons = explanationButtons(subject).map((spec) => ({
    ...buttonJson(spec),
    disabled: !enabled.includes(spec.customId),
  }));
  await interaction.editReply({
    content: appendResult(
      message.content,
      explanationResultLine(
        action,
        status,
        interaction.user.tag,
        Boolean(hint),
        Boolean(phrase),
        Boolean(description),
      ),
    ),
    components: rowsJson(buttons) as any,
    allowedMentions: { parse: [] },
  });
  console.log(`[INFO][DISCORD_MODERATION] ${actor} explanation ${action} ${subject.u}: ${status}`);
}

export function registerModerationInteractions(
  client: Client,
  config: ModerationConfig,
): void {
  client.on('interactionCreate', async (interaction: Interaction) => {
    if (!interaction.isButton() && !interaction.isModalSubmit()) return;
    try {
      const explanation = interaction.isModalSubmit()
        ? interaction.customId === EXPLANATION_MODAL_ID
          ? 'regenerate'
          : null
        : parseExplanationCustomId(interaction.customId);
      if (explanation) {
        await handleExplanation(interaction, config, explanation);
        return;
      }
      if (!interaction.isButton()) return;
      const report = parseReportCustomId(interaction.customId);
      if (report) {
        await handleReportButton(interaction, config, report);
        return;
      }
      const target = parseModerationCustomId(interaction.customId);
      if (target) await handleRelease(interaction, config, target.action);
    } catch (err) {
      console.error('[ERROR][DISCORD_MODERATION] Interaction failed:', err);
      if (interaction.isRepliable())
        await interaction
          .followUp({ content: `❌ 失敗しました: ${String(err).slice(0, 300)}`, ephemeral: true })
          .catch(() => undefined);
    }
  });
}
