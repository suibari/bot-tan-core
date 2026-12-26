import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emojiAuthorOfUri,
  parseReportCustomId,
  parseReportSubject,
  reportButtons,
  reportConfirmCustomId,
  reportCustomId,
  reportFooter,
  reportTarget,
  reportUndoCustomId,
} from '../src/reportNotice.js';

const POST = 'at://did:plc:author/com.suibari.nagi.post/3abc';
const EMOJI = 'at://did:plc:maker/blue.moji.collection.item/neko';

test('the footer round-trips and rejects malformed subjects', () => {
  const subject = { t: 'reaction' as const, u: POST, r: 'did:plc:reactor', a: ['did:plc:maker'] };
  assert.deepEqual(parseReportSubject(reportFooter(subject)), subject);
  assert.equal(parseReportSubject('report: {"t":"reaction","u":"at://x"}'), null);
  assert.equal(parseReportSubject('report: not json'), null);
  assert.equal(parseReportSubject('subject: at://x cid'), null);
});

test('custom ids fit Discord and parse back', () => {
  for (const id of [
    reportCustomId('hide'),
    reportCustomId('exclude', 2),
    reportUndoCustomId('blur'),
    reportConfirmCustomId(0, '123456789012345678'),
  ])
    assert.ok(id.length <= 100 && parseReportCustomId(id), id);
  assert.deepEqual(parseReportCustomId('rep:undo:exclude:1'), { kind: 'undo', action: 'exclude', index: 1 });
  assert.equal(parseReportCustomId('rep:exclude'), null);
  assert.equal(parseReportCustomId('rep:hide:1'), null);
  assert.equal(parseReportCustomId('mod:allow'), null);
});

test('buttons and targets follow the subject type', () => {
  const post = { t: 'post' as const, u: POST };
  assert.deepEqual(reportButtons(post).map((b) => b.customId), ['rep:blur', 'rep:hide']);
  assert.deepEqual(reportTarget(post, 'blur'), { targetType: 'post', targetKey: POST, action: 'blur' });

  const reaction = { t: 'reaction' as const, u: POST, r: 'did:plc:reactor', a: ['did:plc:maker'] };
  assert.deepEqual(reportButtons(reaction).map((b) => b.customId), ['rep:hide', 'rep:exclude:0']);
  assert.deepEqual(reportTarget(reaction, 'hide'), {
    targetType: 'reaction',
    targetKey: `did:plc:reactor ${POST}`,
    action: 'hide',
  });
  // 作者単位の全体非表示の対象は、リアクションした人ではなく絵文字の作者。
  assert.deepEqual(reportTarget(reaction, 'exclude', 0), {
    targetType: 'emoji_author',
    targetKey: 'did:plc:maker',
    action: 'exclude',
  });
  assert.equal(reportTarget(reaction, 'blur'), null);
  assert.equal(reportTarget(reaction, 'exclude', 1), null);

  const emoji = { t: 'emoji' as const, u: EMOJI, a: ['did:plc:maker'] };
  assert.deepEqual(reportTarget(emoji, 'hide'), { targetType: 'emoji', targetKey: EMOJI, action: 'hide' });
});

test('an emoji comment gets only the comment hide button', () => {
  const COMMENT = 'at://did:plc:writer/com.suibari.nagi.emojiExplanationComment/3kcomment';
  const comment = { t: 'emoji_comment' as const, u: COMMENT };
  assert.deepEqual(parseReportSubject(reportFooter(comment)), comment);
  assert.deepEqual(
    reportButtons(comment).map((b) => [b.customId, b.label]),
    [['rep:hide', 'コメントを全体非表示']],
  );
  assert.deepEqual(reportTarget(comment, 'hide'), {
    targetType: 'emoji_comment',
    targetKey: COMMENT,
    action: 'hide',
  });
  assert.equal(reportTarget(comment, 'blur'), null);
  assert.equal(reportTarget(comment, 'exclude', 0), null);
});

test('the author of an emoji moderation notice comes from the URI', () => {
  assert.equal(emojiAuthorOfUri(EMOJI), 'did:plc:maker');
  assert.equal(emojiAuthorOfUri(POST), null);
});

test('replaceButton swaps only the pressed button', async () => {
  const { buttonJson, replaceButton, rowsJson, undoButton } = await import('../src/reportNotice.js');
  const rows = rowsJson(reportButtons({ t: 'post', u: POST }).map(buttonJson));
  const next = replaceButton(rows, 'rep:hide', undoButton('hide'));
  assert.deepEqual(next[0].components.map((b) => b.custom_id), ['rep:blur', 'rep:undo:hide']);
});
