import { readFileSync } from "node:fs";
import type { Sql } from "postgres";

/**
 * 表を手で作るテスト用の nagi.private_spaces と、#421 で取り込みと書き出しが読む設定の表。
 * 雛形 DB（drizzle:push 済み）を使わないテストから呼ぶ。0108 の後に drizzle:push の追加だけで
 * 足した列も、ここでそろえる（列を足したら、ここにも足す）。
 */
export async function createPrivateSpaceTables(client: Sql): Promise<void> {
  await client`create schema if not exists nagi`;
  await client`create schema if not exists affirmative_bot`;
  await client`drop table if exists nagi.private_spaces`;
  await client.unsafe(
    readFileSync(
      new URL("../../../packages/database/drizzle/0108_nagi_private_spaces.sql", import.meta.url),
      "utf8",
    ),
  );
  await client`alter table nagi.private_spaces
    add column settings_moved_at timestamptz,
    add column pending_feature_offs jsonb not null default '{}'::jsonb,
    add column bundled_pause_periods integer not null default 0`;
  await client`drop table if exists affirmative_bot.feature_opt_outs`;
  await client`create table affirmative_bot.feature_opt_outs (
    did text not null, feature text not null, created_at timestamptz not null default now(),
    primary key (did, feature))`;
  await client`drop table if exists nagi.activity_analysis_pauses`;
  await client`create table nagi.activity_analysis_pauses (
    did text not null, started_at timestamptz not null, ended_at timestamptz,
    primary key (did, started_at))`;
}
