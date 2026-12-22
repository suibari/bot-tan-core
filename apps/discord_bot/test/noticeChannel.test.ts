import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { explanationFooter } from '../src/explanationNotice.js';
import { handleExplanation, noticeChannelId, type ModerationConfig } from '../src/moderation.js';

/**
 * 通知の投稿先チャンネル。絵文字の解説の通知（explanation_subject 付き）は DISCORD_EMOJI_EXPLANATION_CHANNEL_ID、
 * 通報（report_subject 付き）は DISCORD_REPORT_CHANNEL_ID、それ以外はモデレーションのチャンネル。
 * 専用のチャンネルが無ければ、どれもモデレーションのチャンネルへ出す。
 */
const form = (fields: Record<string, string>) => ({ get: (name: string) => fields[name] ?? null });

const SUBJECT = { k: 'held' as const, u: 'at://did:plc:maker/blue.moji.collection.item/blessing', c: 'bafycid', v: '0123abcd' };
const explanation = form({ payload_json: '{}', explanation_subject: JSON.stringify(SUBJECT) });
const report = form({ payload_json: '{}', report_subject: '{"t":"post"}' });
const decision = form({
  payload_json: '{}',
  moderation_uri: 'at://did:plc:author/com.suibari.nagi.post/1',
  moderation_cid: 'bafy',
  moderation_decision: 'label',
});
const outage = form({ payload_json: '{}' });

test('explanation notices go to the dedicated channel', () => {
  const config = { channelId: 'mod', reportChannelId: 'reports', explanationChannelId: 'emoji' };
  assert.equal(noticeChannelId(config, explanation), 'emoji');
  // ほかの通知の行き先は変わらない。
  assert.equal(noticeChannelId(config, report), 'reports');
  assert.equal(noticeChannelId(config, decision), 'mod');
  assert.equal(noticeChannelId(config, outage), 'mod');
});

test('without a dedicated channel, explanation notices stay in the moderation channel', () => {
  const config = { channelId: 'mod', reportChannelId: 'reports' };
  assert.equal(noticeChannelId(config, explanation), 'mod');
  assert.equal(noticeChannelId(config, report), 'reports');
  assert.equal(noticeChannelId(config, decision), 'mod');
  assert.equal(noticeChannelId({ channelId: 'mod' }, report), 'mod');
});

const CONFIG = {
  channelId: 'mod',
  reportChannelId: 'reports',
  explanationChannelId: 'emoji',
  moderatorRoleId: 'role',
  port: 0,
  appviewOverrideUrl: '',
  appviewReportActionUrl: '',
  appviewEmojiAuthorUrl: '',
  appviewExplanationActionUrl: 'http://127.0.0.1:3004/internal/emoji-explanations/action',
  appviewExplanationDescriptionUrl: 'http://127.0.0.1:3004/internal/emoji-explanations/description',
} satisfies ModerationConfig;

function approve(channelId: string) {
  const calls = { reply: [] as any[], edit: [] as any[] };
  const value = {
    isButton: () => true,
    isModalSubmit: () => false,
    isFromMessage: () => true,
    channelId,
    member: { roles: ['role'] },
    memberPermissions: { has: () => false },
    user: { tag: 'op', id: '1' },
    client: { user: { id: 'bot' } },
    message: { author: { id: 'bot' }, content: '通知', embeds: [{ footer: { text: explanationFooter(SUBJECT) }, fields: [] }] },
    reply: async (v: any) => void calls.reply.push(v),
    deferUpdate: async () => undefined,
    editReply: async (v: any) => void calls.edit.push(v),
  } as any;
  return { calls, value };
}

test('explanation buttons work in the dedicated channel and in notices posted before the split', async () => {
  for (const channelId of ['emoji', 'mod']) {
    const it = approve(channelId);
    const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ status: 'done' }));
    try {
      await handleExplanation(it.value, CONFIG, 'approve');
    } finally {
      fetchMock.mock.restore();
    }
    assert.equal(fetchMock.mock.callCount(), 1, channelId);
    assert.equal(it.calls.reply.length, 0, channelId);
    assert.equal(it.calls.edit.length, 1, channelId);
  }
  const elsewhere = approve('elsewhere');
  await handleExplanation(elsewhere.value, CONFIG, 'approve');
  assert.match(elsewhere.calls.reply[0].content, /^❌/);
});
