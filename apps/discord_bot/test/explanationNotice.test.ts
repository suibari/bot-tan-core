import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { Client, ModalBuilder, ModalSubmitInteraction } from 'discord.js';
import {
  appendResult,
  explanationButtons,
  explanationFooter,
  explanationModal,
  noticeHint,
  noticePhrase,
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

const PHRASE_FIELD = { name: '正しい言葉：作り直しに使ったもの', value: '```\n全肯定\n```' };

/** モーダルの入力欄（注意書きの Text Display を除く）。 */
const inputs = (modal: any): any[] => modal.components.filter((c: any) => c.type === 18);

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
  const modal = explanationModal('h', '全肯定');
  // 内部の扱い（承認済みか、裏取りするか）は画面に書かない。注意書きは1つだけ。
  assert.equal(modal.title, '絵文字の解説を作り直す');
  assert.deepEqual(modal.components[0], { type: 10, content: '分からなければ空欄でよいです' });
  assert.deepEqual(
    inputs(modal).map(({ label, component: c }) => [c.custom_id, label, c.placeholder, c.max_length, c.required, c.value]),
    [
      ['phrase', '書いてある文字（任意）', '例: 全肯定！', 40, false, '全肯定'],
      ['description', '絵柄・使う場面（任意）', '例: botたんが喜んでいる。うれしいときに使う', 200, false, undefined],
      ['hint', '元ネタ（任意）', '例: 機動戦士ガンダム 水星の魔女', 500, false, 'h'],
    ],
  );
  // 空の初期値は送らない。
  for (const { component } of inputs(explanationModal(''))) assert.equal('value' in component, false);
  assert.equal(noticePhrase([HINT_FIELD, PHRASE_FIELD]), '全肯定');
  // 利用者の記入は、正しい言葉の欄に入れない。
  assert.equal(noticePhrase([HINT_FIELD]), '');
});

test('discord.js accepts the modal and reads the submitted values past the note', async () => {
  const modal = explanationModal('');
  // 文字数・必須項目・部品の組み合わせの検証は builders に任せる。
  assert.doesNotThrow(() => new ModalBuilder(modal as any).toJSON());
  const client = new Client({ intents: [] });
  const values: Record<string, string> = { phrase: '全肯定！', description: 'botたんが喜んでいる', hint: '' };
  // Discord が返す形。Text Display は中身も custom_id も無い。
  const components = modal.components.map((c: any, i) =>
    c.type === 18
      ? { type: 18, id: i + 1, component: { type: 4, id: i + 10, custom_id: c.component.custom_id, value: values[c.component.custom_id] } }
      : { type: 10, id: i + 1 },
  );
  try {
    const submitted = new (ModalSubmitInteraction as any)(client, {
      id: '1', application_id: '2', type: 5, token: 't', version: 1, entitlements: [], authorizing_integration_owners: {},
      user: { id: '3', username: 'op', discriminator: '0' },
      data: { custom_id: modal.custom_id, components },
    }) as ModalSubmitInteraction;
    for (const [id, value] of Object.entries(values)) assert.equal(submitted.fields.getTextInputValue(id), value);
  } finally {
    await client.destroy();
  }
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
  appviewExplanationDescriptionUrl: 'http://127.0.0.1:3004/internal/emoji-explanations/description',
} satisfies ModerationConfig;

function interaction(opts: {
  modal?: string; phrase?: string; description?: string; subject?: object; channelId?: string; roles?: string[]; author?: string; fields?: object[];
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
      fields: { getTextInputValue: (id: string) => (id === 'phrase' ? opts.phrase ?? '' : id === 'description' ? opts.description ?? '' : opts.modal) },
      reply: async (v: any) => void calls.reply.push(v),
      showModal: async (v: any) => void calls.modal.push(v),
      deferUpdate: async () => void calls.deferred++,
      editReply: async (v: any) => void calls.edit.push(v),
    } as any,
  };
}

/** AppView への依頼を記録し、決まった結果を返す。 */
async function withAppView(status: string, run: () => Promise<void>, description?: string | Error): Promise<any[]> {
  const bodies: any[] = [];
  const fetchMock = mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url).startsWith(CONFIG.appviewExplanationDescriptionUrl)) {
      const asked = new URL(String(url)).searchParams;
      assert.deepEqual([asked.get('uri'), asked.get('cid')], [URI, 'bafycid']);
      if (description instanceof Error) throw description;
      return Response.json(description ? { description } : {});
    }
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
  assert.equal('value' in inputs(it.calls.modal[0])[0].component, false);
  assert.equal(inputs(it.calls.modal[0])[2].component.value, '水星の魔女「目一杯の祝福を君に」');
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
  assert.equal('hint' in body || 'phrase' in body, false);
  // 正しい言葉だけでも送れる。中身は結果の行に書かない。
  const corrected = interaction({ modal: '', phrase: ' 全肯定 ' });
  const [fixed] = await withAppView('done', () => handleExplanation(corrected.value, CONFIG, 'regenerate'));
  assert.equal(fixed.phrase, '全肯定');
  assert.equal('hint' in fixed, false);
  assert.match(corrected.calls.edit[0].content, /正しい言葉あり。ヒントなし（op）/);
  assert.doesNotMatch(corrected.calls.edit[0].content, /全肯定/);
});

test('the no-explanation notice regenerates with the word and the origin', async () => {
  const open = interaction({ subject: FAILED, fields: [PHRASE_FIELD, HINT_FIELD] });
  await withAppView('done', () => handleExplanation(open.value, CONFIG, 'regenerate'));
  assert.deepEqual(inputs(open.calls.modal[0]).map((row) => [row.component.custom_id, row.component.value]), [
    ['phrase', '全肯定'], ['description', undefined], ['hint', '水星の魔女「目一杯の祝福を君に」'],
  ]);
  const it = interaction({ subject: FAILED, phrase: '目一杯の祝福を君に', modal: '水星の魔女' });
  const sent = await withAppView('done', () => handleExplanation(it.value, CONFIG, 'regenerate'));
  assert.deepEqual(sent, [{
    uri: URI, cid: 'bafycid', version: '0123abcd', action: 'regenerate', actor: 'op (1)',
    hint: '水星の魔女', phrase: '目一杯の祝福を君に',
  }]);
  assert.ok(it.calls.edit[0].components[0].components.every((b: any) => b.disabled));
  // 解説が無いので、取り下げは受けない。
  const wrong = interaction({ subject: FAILED });
  assert.equal((await withAppView('done', () => handleExplanation(wrong.value, CONFIG, 'withdraw'))).length, 0);
});

const modalValues = (it: ReturnType<typeof interaction>) =>
  Object.fromEntries(inputs(it.calls.modal[0]).map((row) => [row.component.custom_id, row.component.value]));

test('a report only prefills the origin; the word and the description come from the operator', async () => {
  // 利用者の報告の通知（HINT_FIELD だけ）では、言葉と描写は空。
  const reported = interaction({});
  await withAppView('done', () => handleExplanation(reported.value, CONFIG, 'regenerate'));
  assert.deepEqual(modalValues(reported), {
    phrase: undefined, description: undefined, hint: '水星の魔女「目一杯の祝福を君に」',
  });
  // 前回運営が書いた描写は AppView から入る。
  const again = interaction({ fields: [PHRASE_FIELD, { name: '描写・使う場面', value: '描写あり' }] });
  await withAppView('done', () => handleExplanation(again.value, CONFIG, 'regenerate'), 'botたんが喜んでいる');
  assert.deepEqual(modalValues(again), { phrase: '全肯定', description: 'botたんが喜んでいる', hint: undefined });
  // 読めなくても入力欄は開く。
  const down = interaction({});
  await withAppView('done', () => handleExplanation(down.value, CONFIG, 'regenerate'), new Error('down'));
  assert.equal(modalValues(down).description, undefined);
});

test('the description is sent but only its presence is shown', async () => {
  const it = interaction({ modal: '', description: ' botたんが喜んでいる ' });
  const [body] = await withAppView('done', () => handleExplanation(it.value, CONFIG, 'regenerate'));
  assert.equal(body.description, 'botたんが喜んでいる');
  assert.equal('hint' in body || 'phrase' in body, false);
  assert.match(it.calls.edit[0].content, /描写あり。ヒントなし（op）/);
  assert.doesNotMatch(it.calls.edit[0].content, /喜んでいる/);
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
