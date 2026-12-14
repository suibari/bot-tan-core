-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- いまのbotたんのドット絵に、積んだときの横浜の天気の区分（sunny / rainy / snowy）を持たせる。既存の行は null（天気なしの絵）。
ALTER TABLE "affirmative_bot"."bot_mood_sprites" ADD COLUMN IF NOT EXISTS "weather" text;
