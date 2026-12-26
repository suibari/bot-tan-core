-- Nagi のトップレベル投稿への返信の速さ（投稿の createdAt → botたんの返信が AppView に載るまで）。
-- run.sh から psql -v since=... -v until=... で呼ぶ。
--
-- 1回目で返信できたものだけを数える。再試行・障害で数分以上止まったものは
-- 返信の速さではなく可用性の問題なので、件数だけ別に出して分布からは外す。
\set ON_ERROR_STOP on
with j as (
  select
    extract(epoch from r.indexed_at - p.record_created_at) as total_s,
    extract(epoch from j.created_at - p.record_created_at) as job_lag_s,
    extract(epoch from r.record_created_at - j.created_at) as job_to_reply_s,
    extract(epoch from r.indexed_at - r.record_created_at) as reply_index_s,
    (
      jsonb_array_length(coalesce(j.record_json -> 'linkCards', '[]'::jsonb)) > 0
      or coalesce(j.record_json ->> 'text', '') ~ 'https?://'
    ) as has_link
  from nagi.bot_reply_jobs j
  join nagi.posts p on p.uri = j.source_uri
  join nagi.posts r on r.uri = j.reply_uri
  where j.state = 'posted'
    and j.attempts = 1
    and p.reply_root_uri is null
    and j.source_uri like '%/com.suibari.nagi.post/%'
    and p.record_created_at >= :'since'::timestamptz
    and p.record_created_at < :'until'::timestamptz
),
ok as (select * from j where total_s <= 600)
select 'all' as bucket,
  count(*) as n,
  round(percentile_cont(0.1) within group (order by total_s)::numeric, 1) as p10,
  round(percentile_cont(0.5) within group (order by total_s)::numeric, 1) as p50,
  round(percentile_cont(0.75) within group (order by total_s)::numeric, 1) as p75,
  round(percentile_cont(0.9) within group (order by total_s)::numeric, 1) as p90,
  round(min(total_s)::numeric, 1) as best,
  round(100 * avg((total_s <= 40)::int)::numeric, 1) as pct_le_40s,
  round(percentile_cont(0.5) within group (order by job_lag_s)::numeric, 1) as job_lag_p50,
  round(percentile_cont(0.5) within group (order by job_to_reply_s)::numeric, 1) as job_to_reply_p50,
  round(percentile_cont(0.5) within group (order by reply_index_s)::numeric, 1) as reply_index_p50
from ok
union all
select case when has_link then 'link' else 'no_link' end,
  count(*),
  round(percentile_cont(0.1) within group (order by total_s)::numeric, 1),
  round(percentile_cont(0.5) within group (order by total_s)::numeric, 1),
  round(percentile_cont(0.75) within group (order by total_s)::numeric, 1),
  round(percentile_cont(0.9) within group (order by total_s)::numeric, 1),
  round(min(total_s)::numeric, 1),
  round(100 * avg((total_s <= 40)::int)::numeric, 1),
  round(percentile_cont(0.5) within group (order by job_lag_s)::numeric, 1),
  round(percentile_cont(0.5) within group (order by job_to_reply_s)::numeric, 1),
  round(percentile_cont(0.5) within group (order by reply_index_s)::numeric, 1)
from ok group by has_link
union all
select 'excluded_over_600s', count(*), null, null, null, null, null, null, null, null, null
from j where total_s > 600 or total_s is null
order by 1;
