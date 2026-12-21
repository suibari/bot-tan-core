import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import {
  appendResult,
  explanationButtons,
  explanationFooter,
  explanationModal,
  failedExplanationModal,
  noticeHint,
  parseExplanationCustomId,
  parseExplanationSubject,
  stillEnabled,
} from '../src/explanationNotice.js';
import { handleExplanation, type ModerationConfig } from '../src/moderation.js';

const URI = 'at://did:plc:maker/blue.moji.collection.item/blessing';
const REPORTED = { k: 'published' as const, u: URI, c: 'bafycid', v: '0123abcd' };
const HELD = { ...REPORTED, k: 'held' as const };
const FAILED = { ...REPORTED, k: 'failed' as const };
const HINT_FIELD = { name: 'ヒント：報告した人の記入（未確認）', value: '```\n水星の魔女「目一杯の祝福を君に」\n```' };

test('the footer round-trips and rejects malformed subjects', () => {
  for (const subject of [REPORTED, HELD, FAILED])
    assert.deepEqual(parseExplanationSubject(explanationFooter(subject)), subject);
  for (const bad of [{ k: 'x' }, { u: 'at://did:plc:a/app.bsky.feed.post/1' }, { c: '' }, { v: 'not hex' }])
    assert.equal(parseExplanationSubject(`explanation: ${JSON.stringify({ ...REPORTED, ...bad })}`), null);
  assert.equal(parseExplanationSubject('subject: at://x cid'), null);
});

test('reported and held notices get their own buttons', () => {
  const ids = (subject: typeof HELD | typeof REPORTED | typeof FAILED) => explanationButtons(subject).map((b) => b.customId);
  assert.deepEqual(ids(REPORTED), ['exp:dismiss', 'exp:withdraw', 'exp:regenerate']);
  assert.deepEqual(ids(HELD), ['exp:approve', 'exp:reject', 'exp:regenerate']);
  assert.deepEqual(ids(FAILED), ['exp:regenerate']);
  for (const id of [...ids(REPORTED), ...ids(HELD)]) assert.ok(parseExplanationCustomId(id));
  assert.equal(parseExplanationCustomId('exp:delete'), null);
  assert.deepEqual(stillEnabled('withdraw', 'done'), ['regenerate']);
  assert.deepEqual(stillEnabled('approve', 'done'), []);
  assert.deepEqual(stillEnabled('regenerate', 'already'), []);
});

test('the modal is prefilled from the notice and stays within the Discord limits', () => {
  assert.equal(noticeHint([HINT_FIELD]), '水星の魔女「目一杯の祝福を君に」');
  assert.equal(noticeHint([{ name: '別の欄', value: '```\nx\n```' }]), '');
  assert.equal(noticeHint(undefined), '');
  // 絵文字は UTF-16 で2つと数えるので、500を超えないように切る。
  const long = noticeHint([{ ...HINT_FIELD, value: `\`\`\`\n${'😀'.repeat(400)}\n\`\`\`` }]);
  assert.equal(long.length, 500);
  const input = explanationModal('h').components[0].components[0];
  assert.equal(input.value, 'h');
  assert.equal(input.max_length, 500);
  assert.equal(input.required, false);
  assert.ok(input.label.length <= 45 && input.placeholder.length <= 100);
  assert.equal('value' in explanationModal('').components[0].components[0], false);
});

test('the result line survives a long notice', () => {
  const text = appendResult('あ'.repeat(2_000), '✅ 結果');
  assert.equal(text.length, 2_000);
  assert.ok(text.endsWith('\n✅ 結果'));
});

const CONFIG = {
  channelId: 'mod', moderatorRoleId: 'role', port: 0,
  appviewOverrideUrl: '', appviewReportActionUrl: '', appviewEmojiAuthorUrl: '',
  appviewExplanationActionUrl: 'http://127.0.0.1:3004/internal/emoji-explanations/action',
} satisfies ModerationConfig;

function interaction(opts: {
  modal?: string; words?: string; subject?: object; channelId?: string; roles?: string[]; author?: string; fields?: object[];
}) {
  const calls: { reply: any[]; modal: any[]; edit: any[]; deferred: number } = { reply: [], modal: [], edit: [], deferred: 0 };
  return {
    calls,
    value: {
      isButton: () => opts.modal === undefined,
      isModalSubmit: () => opts.modal !== undefined,
      isFromMessage: () => true,
      channelId: opts.channelId ?? 'mod',
      member: { roles: opts.roles ?? ['role'] },
      memberPermissions: { has: () => false },
      user: { tag: 'op', id: '1' },
      client: { user: { id: 'bot' } },
      message: {
        author: { id: opts.author ?? 'bot' },
        content: '通知',
        embeds: [{ footer: { text: explanationFooter((opts.subject ?? REPORTED) as any) }, fields: opts.fields ?? [HINT_FIELD] }],
      },
      fields: {
        // 無い欄を読むと discord.js は例外を投げる。
        getTextInputValue: (id: string) => {
          if (id === 'hint') return opts.modal;
          if (id === 'words' && opts.words !== undefined) return opts.words;
          throw new Error(`no such field: ${id}`);
        },
      },
      reply: async (v: any) => void calls.reply.push(v),
      showModal: async (v: any) => void calls.modal.push(v),
      deferUpdate: async () => void calls.deferred++,
      editReply: async (v: any) => void calls.edit.push(v),
    } as any,
  };
}

/** AppView への依頼を記録し、決まった結果を返す。 */
async function withAppView(status: string, run: () => Promise<void>): Promise<any[]> {
  const bodies: any[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ status });
  });
  try {
    await run();
  } finally {
    fetchMock.mock.restore();
  }
  return bodies;
}

test('regenerate opens a prefilled modal without calling AppView', async () => {
  const it = interaction({});
  const sent = await withAppView('done', () => handleExplanation(it.value, CONFIG, 'regenerate'));
  assert.equal(sent.length, 0);
  assert.equal(it.calls.deferred, 0);
  assert.equal(it.calls.modal[0].components[0].components[0].value, '水星の魔女「目一杯の祝福を君に」');
});

test('submitting the modal sends the hint and closes the buttons', async () => {
  const it = interaction({ modal: ' 直した記入 ' });
  const sent = await withAppView('done', () => handleExplanation(it.value, CONFIG, 'regenerate'));
  assert.deepEqual(sent, [
    { uri: URI, cid: 'bafycid', version: '0123abcd', action: 'regenerate', actor: 'op (1)', hint: '直した記入' },
  ]);
  assert.match(it.calls.edit[0].content, /作り直しを頼みました.*ヒントあり（op）/);
  assert.ok(it.calls.edit[0].components[0].components.every((b: any) => b.disabled));
  // 空で送ればヒントなし。
  const blank = interaction({ modal: ' ' });
  const [body] = await withAppView('done', () => handleExplanation(blank.value, CONFIG, 'regenerate'));
  assert.equal('hint' in body, false);
});

test('the no-explanation notice asks for the words and the origin separately', async () => {
  const fields = failedExplanationModal('').components.map((row) => row.components[0] as any);
  assert.deepEqual(fields.map((f) => f.custom_id), ['words', 'hint']);
  // 2欄をまとめても、ヒントの上限（500）に収まる。
  assert.equal(fields[0].max_length + fields[1].max_length + 2, 500);
  for (const f of fields) {
    assert.ok(f.label.length <= 45 && f.placeholder.length <= 100);
    assert.equal('value' in f, false);
  }
  // 前回のヒントは2欄に分けて初期値にする。
  const open = interaction({ subject: FAILED });
  await withAppView('done', () => handleExplanation(open.value, CONFIG, 'regenerate'));
  assert.deepEqual(open.calls.modal[0].components.map((row: any) => row.components[0].value), [
    '目一杯の祝福を君に', '水星の魔女',
  ]);

  const send = async (words: string, modal: string) => {
    const it = interaction({ subject: FAILED, words, modal });
    const [body] = await withAppView('done', () => handleExplanation(it.value, CONFIG, 'regenerate'));
    assert.ok(it.calls.edit[0].components[0].components.every((b: any) => b.disabled));
    return body.hint;
  };
  assert.equal(await send(' 目一杯の祝福を君に ', ' 水星の魔女 '), '水星の魔女「目一杯の祝福を君に」');
  assert.equal(await send('「目一杯の祝福を君に」', ''), '「目一杯の祝福を君に」');
  assert.equal(await send('', '水星の魔女'), '水星の魔女');
  assert.equal(await send(' ', ''), undefined);
});

test('withdraw leaves only regenerate, and a stale notice closes every button', async () => {
  const enabled = async (status: string) => {
    const it = interaction({});
    await withAppView(status, () => handleExplanation(it.value, CONFIG, 'withdraw'));
    return it.calls.edit[0].components[0].components.filter((b: any) => !b.disabled).map((b: any) => b.custom_id);
  };
  assert.deepEqual(await enabled('done'), ['exp:regenerate']);
  assert.deepEqual(await enabled('stale'), []);
});

test('non-moderators, other channels, forged notices and foreign actions never reach AppView', async () => {
  const cases: [Parameters<typeof interaction>[0], 'withdraw' | 'regenerate' | 'approve'][] = [
    [{ roles: [] }, 'withdraw'],
    [{ roles: [], modal: 'h' }, 'regenerate'],
    [{ channelId: 'elsewhere' }, 'withdraw'],
    [{ author: 'someone' }, 'withdraw'],
    // 公開中の解説の通知に「承認」は無い。
    [{}, 'approve'],
  ];
  for (const [opts, action] of cases) {
    const it = interaction(opts);
    const sent = await withAppView('done', () => handleExplanation(it.value, CONFIG, action));
    assert.equal(sent.length, 0);
    assert.equal(it.calls.modal.length + it.calls.edit.length, 0);
    assert.match(it.calls.reply[0].content, /^❌/);
    assert.equal(it.calls.reply[0].ephemeral, true);
  }
});
