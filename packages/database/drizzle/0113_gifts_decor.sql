-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- お部屋（bot-tan-room）に贈り物の絵を飾るための列（bot-tan-room ops/gift-decor.md）。
-- bot-tan-room の /api/gift はこの列へ書き込むので、**この変更を先に本番へ反映してから** bot-tan-room をデプロイする。
-- 既存の行は decor_status=none（飾らない）になる。
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_visual" text;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_holdable" boolean;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_size" text;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_status" text DEFAULT 'none' NOT NULL;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_image_key" text;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_display_until" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD COLUMN IF NOT EXISTS "decor_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" DROP CONSTRAINT IF EXISTS "gifts_decor_status_check";
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD CONSTRAINT "gifts_decor_status_check" CHECK ("decor_status" in ('none', 'pending', 'generating', 'ready', 'failed', 'hidden'));
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" DROP CONSTRAINT IF EXISTS "gifts_decor_size_check";
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."gifts" ADD CONSTRAINT "gifts_decor_size_check" CHECK ("decor_size" is null or "decor_size" in ('S', 'M', 'L'));
