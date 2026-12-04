import { sql, type SQL } from 'drizzle-orm';
import { nagiEmojis } from './nagiSchema.js';

/**
 * 運営が全体非表示にした絵文字と、作者単位で全体非表示にした人の絵文字を除く条件（API-19・API-20）。
 * AppView の候補・検索と、botたんの自動リアクション・歓迎の絵文字で同じ式を使う。
 */
export const notOperatorHiddenEmoji = (): SQL<boolean> => sql<boolean>`not exists (
  select 1 from nagi.operator_actions as operator_action
  where (operator_action.target_type = 'emoji' and operator_action.target_key = ${nagiEmojis.uri})
     or (operator_action.target_type = 'emoji_author' and operator_action.target_key = ${nagiEmojis.did})
)`;
