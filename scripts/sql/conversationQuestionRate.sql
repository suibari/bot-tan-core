-- 会話モードが質問で返す割合の近似測定（#429）。読み取りだけ。
--
--   psql "$DATABASE_URL" -v bot_did="$NAGI_BOT_DID" -f scripts/sql/conversationQuestionRate.sql
--
-- モードは投稿に残らないので、Nagi の botたんの返信を次のように近似する（issue #429 の表と同じ定義）。
--   会話モード相当: 返信先（親投稿）が botたんにメンションしている、またはスレッドのルートが botたんの投稿
--   全肯定モード相当: それ以外の botたんの返信
-- 「質問で終わる」は末尾の空白・絵文字・記号（！ 。 〜 ♪ など）を除いた最後の文字が「？」「?」。
-- 「質問を含む」は本文のどこかに「？」「?」がある。判定は scripts/evaluateConversationQuestions.mts と同じ。
with bot_replies as (
  select
    reply.uri,
    reply.text,
    reply.record_created_at,
    (
      reply.reply_root_uri like 'at://' || :'bot_did' || '/%'
      or exists (
        select 1
        from jsonb_array_elements(coalesce(parent.facets, '[]'::jsonb)) facet,
             jsonb_array_elements(coalesce(facet -> 'features', '[]'::jsonb)) feature
        where feature ->> '$type' = 'app.bsky.richtext.facet#mention'
          and feature ->> 'did' = :'bot_did'
      )
    ) as conversation_like
  from nagi.posts reply
  left join nagi.posts parent on parent.uri = reply.reply_parent_uri
  where reply.did = :'bot_did'
    and reply.reply_parent_uri is not null
    and reply.record_created_at >= now() - interval '30 days'
),
judged as (
  select
    case when record_created_at >= now() - interval '7 days' then '直近7日' else '8〜30日前' end as period,
    case when conversation_like then '会話モード相当' else '全肯定モード相当' end as kind,
    regexp_replace(
      text,
      '[\s☀-➿\U0001F000-\U0001FAFF️‍♪☆★〜~ー…。.！!）)」』"''w笑]+$',
      ''
    ) ~ '[？?]$' as ends_with_question,
    regexp_replace(text, 'https?://\S+', '', 'g') ~ '[？?]' as contains_question
  from bot_replies
)
select
  period as "期間",
  kind as "種別",
  count(*) as "件数",
  count(*) filter (where ends_with_question) as "質問で終わる",
  round(100.0 * count(*) filter (where ends_with_question) / nullif(count(*), 0), 1) as "質問で終わる%",
  count(*) filter (where contains_question) as "質問を含む",
  round(100.0 * count(*) filter (where contains_question) / nullif(count(*), 0), 1) as "質問を含む%"
from judged
group by period, kind
order by period desc, kind;
