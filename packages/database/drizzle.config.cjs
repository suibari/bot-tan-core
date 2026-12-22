const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '../../.env') });

/** @type { import("drizzle-kit").Config } */
module.exports = {
  schema: ['./src/schema.ts', './src/nagiSchema.ts'],
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
  schemaFilter: ['public', 'affirmative_bot', 'nagi'],
  // migrate の適用記録。既定の drizzle.__drizzle_migrations は、同じDBを使う別アプリと
  // 取り合いになりうるので、このプロジェクト専用のスキーマに置く（#348）。
  // schemaFilter の外なので、generate・push の比較対象にもならない。変えないこと。
  migrations: {
    schema: 'bot_tan_drizzle',
    table: '__drizzle_migrations',
  },
};
