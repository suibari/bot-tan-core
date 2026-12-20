CREATE SCHEMA "affirmative_bot";
--> statement-breakpoint
CREATE SCHEMA "nagi";
--> statement-breakpoint
CREATE TYPE "nagi"."bot_job_state" AS ENUM('pending', 'processing', 'posted', 'failed');--> statement-breakpoint
CREATE TYPE "nagi"."card_draw_source" AS ENUM('my_nagi', 'reaction');--> statement-breakpoint
CREATE TYPE "nagi"."emoji_generation_state" AS ENUM('queued', 'running', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "nagi"."mute_subject_type" AS ENUM('actor', 'channel', 'tag', 'post', 'reaction', 'emoji');--> statement-breakpoint
CREATE TYPE "nagi"."ai_reply_mode" AS ENUM('ai', 'template');--> statement-breakpoint
CREATE TYPE "nagi"."news_review_state" AS ENUM('pending', 'processing', 'approved', 'rejected', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "nagi"."notification_type" AS ENUM('reply', 'reaction', 'mention', 'diary', 'analysis', 'gift', 'emoji', 'chronicle', 'mood', 'advent');--> statement-breakpoint
CREATE TYPE "nagi"."zenny_ledger_reason" AS ENUM('donate', 'take', 'shelf', 'welcome');--> statement-breakpoint
CREATE TABLE "affirmative_bot"."affirmations" (
	"id" serial PRIMARY KEY NOT NULL,
	"did" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."biorhythm_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"mood" text NOT NULL,
	"mood_en" text,
	"energy" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_known_songs" (
	"song_key" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"mood_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"genre_tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"sung_language" text,
	"selection_count" integer DEFAULT 0 NOT NULL,
	"last_selected_at" timestamp with time zone NOT NULL,
	"tagged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_known_song_language_check" CHECK ("affirmative_bot"."bot_known_songs"."sung_language" is null or "affirmative_bot"."bot_known_songs"."sung_language" in ('ja', 'en', 'other'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_daily_digests" (
	"digest_date" text PRIMARY KEY NOT NULL,
	"summary_ja" text NOT NULL,
	"highlights" jsonb,
	"source_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_documents" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"source_uri" text,
	"author_id" text,
	"content" text NOT NULL,
	"bot_response" text,
	"visibility" text DEFAULT 'public' NOT NULL,
	"salience" smallint,
	"occurred_at" timestamp with time zone NOT NULL,
	"affirmation_score" integer,
	"metadata" jsonb,
	"content_hash" text NOT NULL,
	"embedding_model" text,
	"embedding" vector(1024),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "bot_memory_visibility_check" CHECK ("affirmative_bot"."bot_memory_documents"."visibility" in ('public', 'kossori')),
	CONSTRAINT "bot_memory_salience_range_check" CHECK ("affirmative_bot"."bot_memory_documents"."salience" is null or ("affirmative_bot"."bot_memory_documents"."salience" >= 0 and "affirmative_bot"."bot_memory_documents"."salience" <= 100))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_followups" (
	"id" serial PRIMARY KEY NOT NULL,
	"document_id" integer NOT NULL,
	"author_id" text NOT NULL,
	"text" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"offered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_impression_scans" (
	"document_id" integer PRIMARY KEY NOT NULL,
	"content_hash" text NOT NULL,
	"scanned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_impressions" (
	"id" serial PRIMARY KEY NOT NULL,
	"document_id" integer NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"relation" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_memory_impression_kind_check" CHECK ("affirmative_bot"."bot_memory_impressions"."kind" in ('work', 'word')),
	CONSTRAINT "bot_memory_impression_relation_check" CHECK ("affirmative_bot"."bot_memory_impressions"."relation" in ('recommended', 'liked', 'discussed'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_pronunciation_scans" (
	"impression_id" integer PRIMARY KEY NOT NULL,
	"scanned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_pronunciations" (
	"surface" text PRIMARY KEY NOT NULL,
	"spoken_form" text,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"origin" text NOT NULL,
	"evidence_count" integer DEFAULT 1 NOT NULL,
	"conflict_count" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_memory_pronunciation_kind_check" CHECK ("affirmative_bot"."bot_memory_pronunciations"."kind" in ('work', 'proper_noun')),
	CONSTRAINT "bot_memory_pronunciation_status_check" CHECK ("affirmative_bot"."bot_memory_pronunciations"."status" in ('active', 'ignored', 'disabled')),
	CONSTRAINT "bot_memory_pronunciation_origin_check" CHECK ("affirmative_bot"."bot_memory_pronunciations"."origin" in ('auto', 'manual')),
	CONSTRAINT "bot_memory_pronunciation_spoken_form_check" CHECK (("affirmative_bot"."bot_memory_pronunciations"."status" = 'active' and "affirmative_bot"."bot_memory_pronunciations"."spoken_form" is not null) or ("affirmative_bot"."bot_memory_pronunciations"."status" = 'ignored' and "affirmative_bot"."bot_memory_pronunciations"."spoken_form" is null) or "affirmative_bot"."bot_memory_pronunciations"."status" = 'disabled')
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_research_jobs" (
	"subject_hash" text PRIMARY KEY NOT NULL,
	"subject" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_memory_research_jobs_state_check" CHECK ("affirmative_bot"."bot_memory_research_jobs"."state" in ('pending', 'processing', 'posted', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_memory_usages" (
	"id" serial PRIMARY KEY NOT NULL,
	"document_id" integer NOT NULL,
	"purpose" text NOT NULL,
	"output_ref" text,
	"used_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_mood_sprites" (
	"id" serial PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"mood" text NOT NULL,
	"school_nap" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"plan" jsonb,
	"image" text,
	"reused_from" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "bot_mood_sprites_state_check" CHECK ("affirmative_bot"."bot_mood_sprites"."state" in ('queued', 'done', 'failed', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_song_selections" (
	"id" serial PRIMARY KEY NOT NULL,
	"video_id" text,
	"song_key" text NOT NULL,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"purpose" text NOT NULL,
	"subject_did" text,
	"output_ref" text,
	"status" text DEFAULT 'published' NOT NULL,
	"reservation_expires_at" timestamp with time zone,
	"selected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bot_song_selection_purpose_check" CHECK ("affirmative_bot"."bot_song_selections"."purpose" in ('scheduled_post', 'dj')),
	CONSTRAINT "bot_song_selection_scope_check" CHECK (("affirmative_bot"."bot_song_selections"."purpose" = 'scheduled_post' and "affirmative_bot"."bot_song_selections"."subject_did" is null) or ("affirmative_bot"."bot_song_selections"."purpose" = 'dj' and "affirmative_bot"."bot_song_selections"."subject_did" is not null)),
	CONSTRAINT "bot_song_selection_status_check" CHECK ("affirmative_bot"."bot_song_selections"."status" in ('reserved', 'publishing', 'published')),
	CONSTRAINT "bot_song_selection_reservation_check" CHECK (("affirmative_bot"."bot_song_selections"."status" in ('reserved', 'publishing') and "affirmative_bot"."bot_song_selections"."reservation_expires_at" is not null) or ("affirmative_bot"."bot_song_selections"."status" = 'published' and "affirmative_bot"."bot_song_selections"."reservation_expires_at" is null))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."bot_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."daily_metrics" (
	"date" text PRIMARY KEY NOT NULL,
	"metrics" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."diary_jobs" (
	"did" text NOT NULL,
	"diary_date" text NOT NULL,
	"surface" text NOT NULL,
	"status" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"timezone" text NOT NULL,
	"start_hour" smallint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "diary_jobs_did_diary_date_pk" PRIMARY KEY("did","diary_date"),
	CONSTRAINT "diary_jobs_surface_check" CHECK ("affirmative_bot"."diary_jobs"."surface" in ('nagi', 'bsky', 'none')),
	CONSTRAINT "diary_jobs_status_check" CHECK ("affirmative_bot"."diary_jobs"."status" in ('pending', 'running', 'done', 'skipped', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."drawing_claims" (
	"surface" text NOT NULL,
	"did" text NOT NULL,
	"day" text NOT NULL,
	"source_uri" text NOT NULL,
	"kind" text DEFAULT 'request' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "drawing_claims_surface_source_uri_day_pk" PRIMARY KEY("surface","source_uri","day"),
	CONSTRAINT "drawing_claims_kind_check" CHECK ("affirmative_bot"."drawing_claims"."kind" in ('request', 'gift'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."fedi_followers" (
	"user_id" text PRIMARY KEY NOT NULL,
	"acct" text NOT NULL,
	"reply_freq" integer DEFAULT 100 NOT NULL,
	"last_replied_at" timestamp with time zone,
	"last_fortune_at" timestamp with time zone,
	"last_analyze_at" timestamp with time zone,
	"question_note_id" text,
	"last_whimsical_note_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."followers" (
	"did" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"is_u18" integer DEFAULT 0,
	"is_ai_only" integer DEFAULT 0,
	"last_uranai_at" timestamp,
	"reply_freq" integer DEFAULT 100,
	"reply_length" text,
	"last_conv_at" timestamp,
	"conv_history" jsonb,
	"conv_root_cid" text,
	"last_analyze_at" timestamp,
	"last_cheer_at" timestamp,
	"last_dj_at" timestamp,
	"user_anniv_name" text,
	"user_anniv_date" text,
	"last_anniv_execed_at" timestamp,
	"last_anniv_registered_at" timestamp,
	"last_status_at" timestamp,
	"question_root_uri" text,
	"last_answered_at" timestamp,
	"last_recap_at" timestamp,
	"is_diary" integer DEFAULT 0,
	"last_diary_date" text,
	"diary_bsky_lang" text,
	"is_anniv" integer DEFAULT 1,
	"last_whimsical_responded_uri" text,
	"positivity_level" integer DEFAULT 0,
	"current_title_ja" text,
	"current_title_en" text,
	"last_room_visit_at" timestamp,
	"room_invite_sent" integer DEFAULT 0,
	"room_badge_pending" integer DEFAULT 0,
	"regular_level" integer DEFAULT 0,
	"last_regular_badge_at" timestamp,
	"room_interaction_count" integer DEFAULT 0,
	CONSTRAINT "followers_reply_length_check" CHECK ("affirmative_bot"."followers"."reply_length" is null or "affirmative_bot"."followers"."reply_length" in ('short', 'normal', 'long'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."gifts" (
	"id" serial PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"decor_visual" text,
	"decor_holdable" boolean,
	"decor_size" text,
	"decor_status" text DEFAULT 'none' NOT NULL,
	"decor_image_key" text,
	"decor_display_until" timestamp with time zone,
	"decor_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "gifts_decor_status_check" CHECK ("affirmative_bot"."gifts"."decor_status" in ('none', 'pending', 'generating', 'ready', 'failed', 'hidden')),
	CONSTRAINT "gifts_decor_size_check" CHECK ("affirmative_bot"."gifts"."decor_size" is null or "affirmative_bot"."gifts"."decor_size" in ('S', 'M', 'L'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."interaction" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"did" text,
	"details" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."likes" (
	"did" text PRIMARY KEY NOT NULL,
	"liked_post" text,
	"uri" text,
	"updated_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."night_videos" (
	"id" serial PRIMARY KEY NOT NULL,
	"video_date" text NOT NULL,
	"post_uri" text NOT NULL,
	"post_cid" text NOT NULL,
	"hook" text,
	"caption" text,
	"source_network" text,
	"source_uri" text,
	"source_display_name" text,
	"themes" jsonb,
	"status" text DEFAULT 'new' NOT NULL,
	"introduced_uri" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "night_videos_video_date_unique" UNIQUE("video_date")
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."polarity_samples" (
	"id" serial PRIMARY KEY NOT NULL,
	"content_hash" text NOT NULL,
	"language_name" text NOT NULL,
	"label" text NOT NULL,
	"label_model" text NOT NULL,
	"label_version" text NOT NULL,
	"embedding_model" text NOT NULL,
	"embedding" vector(1024) NOT NULL,
	"text_chars" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "polarity_samples_label_check" CHECK ("affirmative_bot"."polarity_samples"."label" in ('positive', 'neutral', 'negative'))
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."posts" (
	"did" text PRIMARY KEY NOT NULL,
	"post" text,
	"score" integer,
	"updated_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"uri" text,
	"comment" text,
	"embedding" vector(1024)
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."replies" (
	"did" text PRIMARY KEY NOT NULL,
	"reply" text,
	"uri" text,
	"isRead" integer DEFAULT 0,
	"updated_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."repo_write_points" (
	"id" serial PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"action" text NOT NULL,
	"points" integer NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."room_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"type" text NOT NULL,
	"detail" text,
	"is_read" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."subscribers" (
	"id" serial PRIMARY KEY NOT NULL,
	"discord_id" text,
	"did" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "subscribers_discord_id_unique" UNIQUE("discord_id"),
	CONSTRAINT "subscribers_did_unique" UNIQUE("did")
);
--> statement-breakpoint
CREATE TABLE "affirmative_bot"."youtube_shorts" (
	"id" serial PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"title" text,
	"status" text DEFAULT 'new' NOT NULL,
	"corners" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "youtube_shorts_url_unique" UNIQUE("url")
);
--> statement-breakpoint
CREATE TABLE "nagi"."actor_analyses" (
	"did" text PRIMARY KEY NOT NULL,
	"analysis_ja" text NOT NULL,
	"analysis_en" text NOT NULL,
	"tagline_ja" text,
	"tagline_en" text,
	"tags_ja" text[],
	"tags_en" text[],
	"source" text NOT NULL,
	"post_count_at" integer,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."actor_apps" (
	"did" text PRIMARY KEY NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"last_used" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"choices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."actor_interest_genres" (
	"did" text NOT NULL,
	"genre" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actor_interest_genres_did_genre_pk" PRIMARY KEY("did","genre")
);
--> statement-breakpoint
CREATE TABLE "nagi"."actor_interest_keywords" (
	"did" text NOT NULL,
	"keyword" text NOT NULL,
	"source" text NOT NULL,
	"post_count" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actor_interest_keywords_did_keyword_pk" PRIMARY KEY("did","keyword")
);
--> statement-breakpoint
CREATE TABLE "nagi"."actor_interest_probes" (
	"did" text NOT NULL,
	"position" integer NOT NULL,
	"embedding" vector(1024) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actor_interest_probes_did_position_pk" PRIMARY KEY("did","position")
);
--> statement-breakpoint
CREATE TABLE "nagi"."actors" (
	"did" text PRIMARY KEY NOT NULL,
	"handle" text NOT NULL,
	"pds_url" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"themes_checked_at" timestamp with time zone,
	"news_reasons_checked_at" timestamp with time zone,
	"news_reasons_attempted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."advent_cards" (
	"year" integer NOT NULL,
	"day" integer NOT NULL,
	"did" text,
	"post_uri" text,
	"post_cid" text,
	"title_ja" text,
	"title_en" text,
	"comment_ja" text,
	"comment_en" text,
	"display_name" text,
	"handle" text,
	"avatar_cid" text,
	"publish_at" timestamp with time zone NOT NULL,
	"notified_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advent_cards_year_day_pk" PRIMARY KEY("year","day"),
	CONSTRAINT "nagi_advent_cards_author_present" CHECK ("nagi"."advent_cards"."withdrawn_at" IS NOT NULL OR ("nagi"."advent_cards"."did" IS NOT NULL AND "nagi"."advent_cards"."post_uri" IS NOT NULL
        AND "nagi"."advent_cards"."post_cid" IS NOT NULL AND "nagi"."advent_cards"."title_ja" IS NOT NULL AND "nagi"."advent_cards"."title_en" IS NOT NULL
        AND "nagi"."advent_cards"."comment_ja" IS NOT NULL AND "nagi"."advent_cards"."comment_en" IS NOT NULL
        AND "nagi"."advent_cards"."display_name" IS NOT NULL AND "nagi"."advent_cards"."handle" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "nagi"."advent_jobs" (
	"year" integer NOT NULL,
	"day" integer NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advent_jobs_year_day_pk" PRIMARY KEY("year","day")
);
--> statement-breakpoint
CREATE TABLE "nagi"."advent_ornaments" (
	"year" integer NOT NULL,
	"did" text NOT NULL,
	"x" integer NOT NULL,
	"y" integer NOT NULL,
	"present_token" text NOT NULL,
	"present_title_ja" text,
	"present_title_en" text,
	"present_comment_ja" text,
	"present_comment_en" text,
	"present_written_at" timestamp with time zone,
	"present_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advent_ornaments_year_did_pk" PRIMARY KEY("year","did")
);
--> statement-breakpoint
CREATE TABLE "nagi"."advent_read_states" (
	"did" text NOT NULL,
	"year" integer NOT NULL,
	"last_seen_day" integer DEFAULT 0 NOT NULL,
	"opened_days" integer[] DEFAULT '{}' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advent_read_states_did_year_pk" PRIMARY KEY("did","year")
);
--> statement-breakpoint
CREATE TABLE "nagi"."advent_rejections" (
	"year" integer NOT NULL,
	"post_uri" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "advent_rejections_year_post_uri_pk" PRIMARY KEY("year","post_uri")
);
--> statement-breakpoint
CREATE TABLE "nagi"."age_assurance" (
	"did" text PRIMARY KEY NOT NULL,
	"birth_date" date,
	"parental_consent_at" timestamp with time zone,
	"source" text NOT NULL,
	"assured_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."ai_reply_requests" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."analysis_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"source" text NOT NULL,
	"post_count_at" integer,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."announcement_closures" (
	"did" text NOT NULL,
	"announcement_id" text NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "announcement_closures_did_announcement_id_pk" PRIMARY KEY("did","announcement_id")
);
--> statement-breakpoint
CREATE TABLE "nagi"."announcement_pushes" (
	"announcement_id" text PRIMARY KEY NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."bluesky_mood_imports" (
	"did" text PRIMARY KEY NOT NULL,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"error" text,
	"window_start" timestamp with time zone,
	"window_end" timestamp with time zone,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."bluesky_post_moods" (
	"post_uri" text PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"post_created_at" timestamp with time zone NOT NULL,
	"pending_text" text,
	"valence" smallint,
	"expressive" boolean DEFAULT false NOT NULL,
	"version" text,
	"scored_at" timestamp with time zone,
	CONSTRAINT "nagi_bluesky_post_moods_valence_range" CHECK ("nagi"."bluesky_post_moods"."valence" IS NULL OR "nagi"."bluesky_post_moods"."valence" BETWEEN -5 AND 5)
);
--> statement-breakpoint
CREATE TABLE "nagi"."bookmark_folders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_did" text NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."bookmark_preferences" (
	"did" text PRIMARY KEY NOT NULL,
	"last_folder_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."bookmarks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_did" text NOT NULL,
	"folder_id" uuid NOT NULL,
	"subject_uri" text NOT NULL,
	"subject_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nagi_bookmarks_subject_type_check" CHECK ("nagi"."bookmarks"."subject_type" IN ('post', 'news', 'diary'))
);
--> statement-breakpoint
CREATE TABLE "nagi"."bot_auto_reactions" (
	"subject_uri" text PRIMARY KEY NOT NULL,
	"subject_cid" text NOT NULL,
	"subject_did" text NOT NULL,
	"kind" text NOT NULL,
	"state" text NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"reaction_uri" text,
	"emoji_key" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."bot_reply_jobs" (
	"source_uri" text PRIMARY KEY NOT NULL,
	"source_cid" text NOT NULL,
	"author_did" text NOT NULL,
	"record_json" jsonb NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reply_uri" text,
	"score" integer,
	"last_error" text,
	"generation_mode" "nagi"."ai_reply_mode",
	"limit_reason" text,
	"mode_decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_board_stock" (
	"donor_did" text NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "card_board_stock_donor_did_card_volume_card_number_pk" PRIMARY KEY("donor_did","card_volume","card_number"),
	CONSTRAINT "nagi_card_board_stock_count_check" CHECK ("nagi"."card_board_stock"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_comment_jobs" (
	"instance_id" uuid PRIMARY KEY NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_draws" (
	"did" text NOT NULL,
	"draw_date" text NOT NULL,
	"draw_source" "nagi"."card_draw_source" DEFAULT 'my_nagi' NOT NULL,
	"trigger_uri" text,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"instance_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_draws_reaction_trigger_check" CHECK (("nagi"."card_draws"."draw_source" = 'my_nagi' AND "nagi"."card_draws"."trigger_uri" IS NULL) OR ("nagi"."card_draws"."draw_source" = 'reaction' AND "nagi"."card_draws"."trigger_uri" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_gets" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"draw_date" text NOT NULL,
	"source" text NOT NULL,
	"rarity" text NOT NULL,
	"drawn_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"owner_did" text NOT NULL,
	"first_owner_did" text NOT NULL,
	"comment_ja" text,
	"comment_en" text,
	"comment_model" text,
	"comment_prompt_version" text,
	"duplicate_count" integer DEFAULT 1 NOT NULL,
	"drawn_total" integer DEFAULT 0 NOT NULL,
	"anniversary_label" text,
	"received_from_did" text,
	"acquired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."card_wants" (
	"did" text NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_wants_did_card_volume_card_number_pk" PRIMARY KEY("did","card_volume","card_number")
);
--> statement-breakpoint
CREATE TABLE "nagi"."channels" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"rkey" text NOT NULL,
	"did" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"banner_cid" text,
	"moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"moderation_version" text DEFAULT 'legacy',
	"pinned_post_uri" text,
	"pinned_post_cid" text,
	"record_created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."chronicle_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_did" text NOT NULL,
	"event_date" text NOT NULL,
	"kind" text NOT NULL,
	"source_month" text NOT NULL,
	"source_week" text,
	"dedupe_key" text NOT NULL,
	"title_ja" text NOT NULL,
	"title_en" text NOT NULL,
	"detail_ja" text,
	"detail_en" text,
	"evidence" text,
	"diary_uri" text,
	"news_uri" text,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."chronicle_jobs" (
	"subject_did" text NOT NULL,
	"month" text NOT NULL,
	"diary_count" integer NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chronicle_jobs_subject_did_month_pk" PRIMARY KEY("subject_did","month")
);
--> statement-breakpoint
CREATE TABLE "nagi"."chronicle_news" (
	"month" text PRIMARY KEY NOT NULL,
	"news_uri" text,
	"candidate_count" integer DEFAULT 0 NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."chronicle_read_years" (
	"did" text NOT NULL,
	"year" integer NOT NULL,
	"revision" text NOT NULL,
	CONSTRAINT "chronicle_read_years_did_year_pk" PRIMARY KEY("did","year")
);
--> statement-breakpoint
CREATE TABLE "nagi"."chronicle_week_jobs" (
	"subject_did" text NOT NULL,
	"week_start" text NOT NULL,
	"diary_count" integer NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chronicle_week_jobs_subject_did_week_start_pk" PRIMARY KEY("subject_did","week_start")
);
--> statement-breakpoint
CREATE TABLE "nagi"."diaries" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"subject_did" text NOT NULL,
	"diary_date" text NOT NULL,
	"text" text NOT NULL,
	"title_ja" text,
	"title_en" text,
	"emoji" text,
	"post_count" integer,
	"is_private" boolean DEFAULT false NOT NULL,
	"langs" jsonb,
	"record_created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nagi_diaries_post_count_positive" CHECK ("nagi"."diaries"."post_count" IS NULL OR "nagi"."diaries"."post_count" > 0)
);
--> statement-breakpoint
CREATE TABLE "nagi"."diary_day_preferences" (
	"did" text PRIMARY KEY NOT NULL,
	"detected_timezone" text,
	"detected_at" timestamp with time zone,
	"manual_timezone" text,
	"start_hour" smallint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."diary_day_schedules" (
	"did" text NOT NULL,
	"effective_from" text NOT NULL,
	"timezone" text NOT NULL,
	"start_hour" smallint NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "diary_day_schedules_did_effective_from_pk" PRIMARY KEY("did","effective_from"),
	CONSTRAINT "nagi_diary_day_schedules_start_hour" CHECK ("nagi"."diary_day_schedules"."start_hour" BETWEEN 0 AND 6 OR "nagi"."diary_day_schedules"."start_hour" BETWEEN 18 AND 23)
);
--> statement-breakpoint
CREATE TABLE "nagi"."drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_did" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."emoji_favorites" (
	"did" text PRIMARY KEY NOT NULL,
	"choices" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."emoji_generations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"did" text NOT NULL,
	"prompt" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"subject" text NOT NULL,
	"lettering" text,
	"drawing" boolean DEFAULT false NOT NULL,
	"aspect" text NOT NULL,
	"outfit" text DEFAULT 'none' NOT NULL,
	"state" "nagi"."emoji_generation_state" DEFAULT 'queued' NOT NULL,
	"candidates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."emojis" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"name" text NOT NULL,
	"alt" text,
	"formats" jsonb NOT NULL,
	"adult_only" boolean DEFAULT false NOT NULL,
	"moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"moderation_version" text DEFAULT 'legacy',
	"created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"search_text" text,
	"search_text_cid" text,
	"embedding" vector(1024)
);
--> statement-breakpoint
CREATE TABLE "nagi"."feed_tabs" (
	"did" text PRIMARY KEY NOT NULL,
	"tabs" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."guest_affirmation_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"access_token_hash" text NOT NULL,
	"text" text NOT NULL,
	"language" text NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"reply" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."guest_card_draws" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"device_token_hash" text NOT NULL,
	"draw_date" text NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	"claimed_by_did" text,
	"claimed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."indexer_requests" (
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"payload" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexer_requests_kind_subject_pk" PRIMARY KEY("kind","subject")
);
--> statement-breakpoint
CREATE TABLE "nagi"."ingest_state" (
	"key" text PRIMARY KEY NOT NULL,
	"cursor" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."language_preferences" (
	"did" text PRIMARY KEY NOT NULL,
	"post_language" text NOT NULL,
	"translation_language" text NOT NULL,
	"translation_provider" text NOT NULL,
	"auto_translate" boolean NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."moderation_decisions" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"collection" text NOT NULL,
	"decision" text NOT NULL,
	"labels" text[] DEFAULT '{}' NOT NULL,
	"category" text,
	"score" double precision,
	"rule_version" text NOT NULL,
	"override" text,
	"override_cid" text,
	"override_by" text,
	"override_at" timestamp with time zone,
	"override_applied_at" timestamp with time zone,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."moderation_preferences" (
	"did" text PRIMARY KEY NOT NULL,
	"automatic" text NOT NULL,
	"self_ai" text NOT NULL,
	"self_nsfw" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nagi_moderation_preferences_values_check" CHECK ("nagi"."moderation_preferences"."automatic" IN ('warn', 'hide', 'ignore') AND "nagi"."moderation_preferences"."self_ai" IN ('warn', 'hide', 'ignore') AND "nagi"."moderation_preferences"."self_nsfw" IN ('warn', 'hide', 'ignore'))
);
--> statement-breakpoint
CREATE TABLE "nagi"."mutes" (
	"muter_did" text NOT NULL,
	"subject_type" "nagi"."mute_subject_type" NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mutes_muter_did_subject_type_subject_pk" PRIMARY KEY("muter_did","subject_type","subject")
);
--> statement-breakpoint
CREATE TABLE "nagi"."news" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"rkey" text NOT NULL,
	"did" text NOT NULL,
	"article_id" text NOT NULL,
	"url" text NOT NULL,
	"normalized_url" text NOT NULL,
	"title_ja" text NOT NULL,
	"source_name" text,
	"source_url" text,
	"moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"moderation_version" text DEFAULT 'legacy',
	"published_at" timestamp with time zone,
	"langs" jsonb,
	"embedding" vector(1024),
	"record_created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_approvals" (
	"news_uri" text NOT NULL,
	"news_cid" text NOT NULL,
	"status" text NOT NULL,
	"reason_code" text,
	"bot_comment_ja" text,
	"title_en" text,
	"bot_comment_en" text,
	"talk_score" integer,
	"snapshot_article_id" text,
	"snapshot_url" text,
	"snapshot_title_ja" text,
	"snapshot_source_name" text,
	"snapshot_source_url" text,
	"snapshot_image_url" text,
	"snapshot_published_at" timestamp with time zone,
	"snapshot_created_at" timestamp with time zone,
	"model" text,
	"prompt_version" text,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"hidden_at" timestamp with time zone,
	CONSTRAINT "news_approvals_news_uri_news_cid_pk" PRIMARY KEY("news_uri","news_cid")
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_candidates" (
	"article_id" text PRIMARY KEY NOT NULL,
	"normalized_url" text,
	"url" text NOT NULL,
	"title_ja" text NOT NULL,
	"description" text,
	"source_name" text,
	"source_url" text,
	"image_url" text,
	"published_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"promoted_news_uri" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_interest_topics" (
	"topic" text PRIMARY KEY NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"label_count" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_accepted_count" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_reasons" (
	"did" text NOT NULL,
	"news_uri" text NOT NULL,
	"genre" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "news_reasons_did_news_uri_pk" PRIMARY KEY("did","news_uri")
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_review_jobs" (
	"news_uri" text NOT NULL,
	"news_cid" text NOT NULL,
	"did" text NOT NULL,
	"normalized_url" text NOT NULL,
	"status" "nagi"."news_review_state" DEFAULT 'pending' NOT NULL,
	"reason_code" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "news_review_jobs_news_uri_news_cid_pk" PRIMARY KEY("news_uri","news_cid")
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_screening" (
	"cache_key" text PRIMARY KEY NOT NULL,
	"article_id" text NOT NULL,
	"decision" text NOT NULL,
	"reason_code" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."news_update_runs" (
	"slot" timestamp with time zone PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"published_count" integer DEFAULT 0 NOT NULL,
	"newsdata_credits" integer DEFAULT 0 NOT NULL,
	"retry_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."notification_preferences" (
	"did" text PRIMARY KEY NOT NULL,
	"preferences" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"recipient_did" text NOT NULL,
	"type" "nagi"."notification_type" NOT NULL,
	"actor_did" text NOT NULL,
	"subject_uri" text NOT NULL,
	"reason_uri" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"group_key" uuid
);
--> statement-breakpoint
CREATE TABLE "nagi"."omikuji_draws" (
	"did" text NOT NULL,
	"year" integer NOT NULL,
	"title" text NOT NULL,
	"items" text[] NOT NULL,
	"comment_ja" text,
	"comment_en" text,
	"item_comments" jsonb,
	"comment_state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"slot" integer,
	"tied_at" timestamp with time zone,
	"record_uri" text,
	"record_cid" text,
	"drawn_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "omikuji_draws_did_year_pk" PRIMARY KEY("did","year")
);
--> statement-breakpoint
CREATE TABLE "nagi"."operator_actions" (
	"target_type" text NOT NULL,
	"target_key" text NOT NULL,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operator_actions_target_type_target_key_pk" PRIMARY KEY("target_type","target_key"),
	CONSTRAINT "nagi_operator_actions_target_check" CHECK (("nagi"."operator_actions"."target_type" = 'post' AND "nagi"."operator_actions"."action" IN ('blur', 'hide'))
        OR ("nagi"."operator_actions"."target_type" IN ('reaction', 'emoji') AND "nagi"."operator_actions"."action" = 'hide')
        OR ("nagi"."operator_actions"."target_type" = 'emoji_author' AND "nagi"."operator_actions"."action" IN ('hide', 'exclude')))
);
--> statement-breakpoint
CREATE TABLE "nagi"."post_moods" (
	"post_uri" text PRIMARY KEY NOT NULL,
	"did" text NOT NULL,
	"cid" text NOT NULL,
	"valence" smallint,
	"expressive" boolean DEFAULT false NOT NULL,
	"version" text NOT NULL,
	"scored_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_valence" smallint,
	"user_edited_at" timestamp with time zone,
	CONSTRAINT "nagi_post_moods_valence_range" CHECK ("nagi"."post_moods"."valence" IS NULL OR "nagi"."post_moods"."valence" BETWEEN -5 AND 5),
	CONSTRAINT "nagi_post_moods_user_valence_range" CHECK ("nagi"."post_moods"."user_valence" IS NULL OR ("nagi"."post_moods"."user_valence" BETWEEN -5 AND 5 AND "nagi"."post_moods"."user_valence" <> 0))
);
--> statement-breakpoint
CREATE TABLE "nagi"."post_scores" (
	"post_uri" text PRIMARY KEY NOT NULL,
	"score" integer NOT NULL,
	"bot_reply_uri" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."posts" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"rkey" text NOT NULL,
	"did" text NOT NULL,
	"text" text NOT NULL,
	"facets" jsonb,
	"tags" text[],
	"langs" jsonb,
	"record_json" jsonb,
	"moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"moderation_version" text DEFAULT 'legacy',
	"self_labels" text[] DEFAULT '{}' NOT NULL,
	"reply_root_uri" text,
	"reply_parent_uri" text,
	"embed_images" jsonb,
	"embed_video" jsonb,
	"quote_uri" text,
	"quote_cid" text,
	"quote_valid" boolean DEFAULT false NOT NULL,
	"kossori" boolean DEFAULT false NOT NULL,
	"channel_uri" text,
	"appview_only" boolean DEFAULT false NOT NULL,
	"repo_rev" text,
	"record_created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited" boolean DEFAULT false NOT NULL,
	"embedding" vector(1024),
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."preferred_names" (
	"did" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."private_list_members" (
	"owner_did" text NOT NULL,
	"member_did" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "private_list_members_owner_did_member_did_pk" PRIMARY KEY("owner_did","member_did"),
	CONSTRAINT "private_list_members_not_self" CHECK ("nagi"."private_list_members"."owner_did" <> "nagi"."private_list_members"."member_did")
);
--> statement-breakpoint
CREATE TABLE "nagi"."private_spaces" (
	"did" text PRIMARY KEY NOT NULL,
	"storage" text NOT NULL,
	"space_uri" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notify_token" text NOT NULL,
	"synced_rev" text,
	"synced_at" timestamp with time zone,
	"dirty_at" timestamp with time zone,
	"last_error" text,
	"skipped_records" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nagi_private_spaces_storage_check" CHECK ("nagi"."private_spaces"."storage" IN ('appview', 'migrating', 'space'))
);
--> statement-breakpoint
CREATE TABLE "nagi"."processed_events" (
	"id" text PRIMARY KEY NOT NULL,
	"time_us" bigint NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."profiles" (
	"did" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"description" text,
	"avatar_cid" text,
	"moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"moderation_version" text DEFAULT 'legacy',
	"embedding" vector(1024),
	"created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."push_subscriptions" (
	"endpoint" text NOT NULL,
	"recipient_did" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"installation_id" uuid,
	"capability_hash" text,
	"locale" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_confirmed_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"invalidation_reason" text,
	CONSTRAINT "push_subscriptions_endpoint_recipient_did_pk" PRIMARY KEY("endpoint","recipient_did")
);
--> statement-breakpoint
CREATE TABLE "nagi"."radio_read_states" (
	"subject_did" text PRIMARY KEY NOT NULL,
	"last_seen_slot_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."radio_shares" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"slot_key" text NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "nagi"."radio_tracks" (
	"subject_did" text NOT NULL,
	"slot_key" text NOT NULL,
	"status" text NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"title" text,
	"artist" text,
	"comment_ja" text,
	"comment_en" text,
	"video_id" text,
	"video_title" text,
	"song_url" text,
	"thumbnail_url" text,
	"source_url" text,
	"published_at" timestamp with time zone,
	CONSTRAINT "radio_tracks_subject_did_slot_key_pk" PRIMARY KEY("subject_did","slot_key"),
	CONSTRAINT "nagi_radio_tracks_status_check" CHECK ("nagi"."radio_tracks"."status" IN ('pending', 'ready'))
);
--> statement-breakpoint
CREATE TABLE "nagi"."reaction_notice_ledger" (
	"recipient_did" text NOT NULL,
	"actor_did" text NOT NULL,
	"subject_uri" text NOT NULL,
	"emoji_key" text NOT NULL,
	"group_id" uuid NOT NULL,
	"notified_at" timestamp with time zone NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "reaction_notice_ledger_pk" PRIMARY KEY("recipient_did","actor_did","subject_uri","emoji_key")
);
--> statement-breakpoint
CREATE TABLE "nagi"."reactions" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"subject_uri" text NOT NULL,
	"emoji" text NOT NULL,
	"emoji_uri" text,
	"emoji_key" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."read_positions" (
	"did" text NOT NULL,
	"section" text NOT NULL,
	"indexed_at" timestamp with time zone NOT NULL,
	"uri" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "read_positions_did_section_pk" PRIMARY KEY("did","section")
);
--> statement-breakpoint
CREATE TABLE "nagi"."registrations" (
	"did" text PRIMARY KEY NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"terms_version" text NOT NULL,
	"profile_uri" text
);
--> statement-breakpoint
CREATE TABLE "nagi"."seasonal_read_states" (
	"did" text NOT NULL,
	"event" text NOT NULL,
	"year" integer NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seasonal_read_states_did_event_year_pk" PRIMARY KEY("did","event","year")
);
--> statement-breakpoint
CREATE TABLE "nagi"."tag_favorites" (
	"did" text PRIMARY KEY NOT NULL,
	"tags" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."translations" (
	"post_uri" text NOT NULL,
	"target_lang" text NOT NULL,
	"text" text NOT NULL,
	"cache_version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'mt' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "translations_post_uri_target_lang_pk" PRIMARY KEY("post_uri","target_lang")
);
--> statement-breakpoint
CREATE TABLE "nagi"."unicode_emojis" (
	"emoji" text PRIMARY KEY NOT NULL,
	"label_ja" text NOT NULL,
	"label_en" text NOT NULL,
	"labels" text NOT NULL,
	"keywords" text NOT NULL,
	"sort_order" integer NOT NULL,
	"embed_text" text NOT NULL,
	"embedding" vector(1024),
	"data_version" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."wrapped_results" (
	"did" text NOT NULL,
	"year" integer NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"stats" jsonb NOT NULL,
	"review_input" jsonb,
	"review" text,
	"buzzwords" jsonb,
	"review_lang" text,
	"prompt_version" text,
	"shared_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wrapped_results_did_year_pk" PRIMARY KEY("did","year")
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_award_jobs" (
	"theme_date" text PRIMARY KEY NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_cards" (
	"submission_uri" text NOT NULL,
	"position" integer NOT NULL,
	"card_volume" integer NOT NULL,
	"card_number" integer NOT NULL,
	CONSTRAINT "zenkatsu_cards_submission_uri_position_pk" PRIMARY KEY("submission_uri","position")
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_combo_discoveries" (
	"combo_volume" integer NOT NULL,
	"combo_number" integer NOT NULL,
	"did" text NOT NULL,
	"submission_uri" text NOT NULL,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zenkatsu_combo_discoveries_combo_volume_combo_number_pk" PRIMARY KEY("combo_volume","combo_number")
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_comment_jobs" (
	"submission_uri" text PRIMARY KEY NOT NULL,
	"state" "nagi"."bot_job_state" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_daily" (
	"theme_date" text PRIMARY KEY NOT NULL,
	"theme_volume" integer NOT NULL,
	"theme_number" integer NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_submissions" (
	"uri" text PRIMARY KEY NOT NULL,
	"cid" text NOT NULL,
	"did" text NOT NULL,
	"theme_date" text NOT NULL,
	"theme_volume" integer NOT NULL,
	"theme_number" integer NOT NULL,
	"comment_ja" text,
	"comment_en" text,
	"comment_model" text,
	"comment_prompt_version" text,
	"note" text,
	"note_langs" text[],
	"note_moderation_labels" text[] DEFAULT '{}' NOT NULL,
	"note_moderation_version" text DEFAULT 'legacy',
	"reading" jsonb NOT NULL,
	"is_highlight" boolean DEFAULT false NOT NULL,
	"score" integer DEFAULT 100 NOT NULL,
	"combos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenkatsu_trophies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"theme_date" text NOT NULL,
	"did" text NOT NULL,
	"kind" text NOT NULL,
	"submission_uri" text NOT NULL,
	"comment_ja" text,
	"comment_en" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenny_balances" (
	"did" text PRIMARY KEY NOT NULL,
	"balance" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "nagi_zenny_balances_balance_check" CHECK ("nagi"."zenny_balances"."balance" >= 0)
);
--> statement-breakpoint
CREATE TABLE "nagi"."zenny_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"did" text NOT NULL,
	"delta" integer NOT NULL,
	"reason" "nagi"."zenny_ledger_reason" NOT NULL,
	"card_volume" integer,
	"card_number" integer,
	"quantity" integer DEFAULT 1 NOT NULL,
	"counterparty_did" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."bot_memory_followups" ADD CONSTRAINT "bot_memory_followups_document_id_bot_memory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "affirmative_bot"."bot_memory_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affirmative_bot"."bot_memory_impression_scans" ADD CONSTRAINT "bot_memory_impression_scans_document_id_bot_memory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "affirmative_bot"."bot_memory_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affirmative_bot"."bot_memory_impressions" ADD CONSTRAINT "bot_memory_impressions_document_id_bot_memory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "affirmative_bot"."bot_memory_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affirmative_bot"."bot_memory_pronunciation_scans" ADD CONSTRAINT "bot_memory_pronunciation_scans_impression_id_bot_memory_impressions_id_fk" FOREIGN KEY ("impression_id") REFERENCES "affirmative_bot"."bot_memory_impressions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affirmative_bot"."bot_memory_usages" ADD CONSTRAINT "bot_memory_usages_document_id_bot_memory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "affirmative_bot"."bot_memory_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nagi"."bookmark_preferences" ADD CONSTRAINT "bookmark_preferences_last_folder_id_bookmark_folders_id_fk" FOREIGN KEY ("last_folder_id") REFERENCES "nagi"."bookmark_folders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "nagi"."bookmarks" ADD CONSTRAINT "nagi_bookmarks_folder_fk" FOREIGN KEY ("folder_id") REFERENCES "nagi"."bookmark_folders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bot_known_song_untagged_idx" ON "affirmative_bot"."bot_known_songs" USING btree ("tagged_at");--> statement-breakpoint
CREATE UNIQUE INDEX "bot_memory_source_key_idx" ON "affirmative_bot"."bot_memory_documents" USING btree ("source_type","source_id");--> statement-breakpoint
CREATE INDEX "bot_memory_source_occurred_idx" ON "affirmative_bot"."bot_memory_documents" USING btree ("source_type","occurred_at");--> statement-breakpoint
CREATE INDEX "bot_memory_author_occurred_idx" ON "affirmative_bot"."bot_memory_documents" USING btree ("author_id","occurred_at");--> statement-breakpoint
CREATE INDEX "bot_memory_visibility_occurred_idx" ON "affirmative_bot"."bot_memory_documents" USING btree ("visibility","occurred_at");--> statement-breakpoint
CREATE INDEX "bot_memory_pending_embedding_idx" ON "affirmative_bot"."bot_memory_documents" USING btree ("embedding_model","updated_at") WHERE "affirmative_bot"."bot_memory_documents"."deleted_at" is null and "affirmative_bot"."bot_memory_documents"."embedding" is null;--> statement-breakpoint
CREATE INDEX "bot_memory_embedding_hnsw_idx" ON "affirmative_bot"."bot_memory_documents" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "bot_memory_content_trgm_idx" ON "affirmative_bot"."bot_memory_documents" USING gin ("content" gin_trgm_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "bot_memory_followup_document_idx" ON "affirmative_bot"."bot_memory_followups" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "bot_memory_followup_author_due_idx" ON "affirmative_bot"."bot_memory_followups" USING btree ("author_id","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "bot_memory_impression_document_label_idx" ON "affirmative_bot"."bot_memory_impressions" USING btree ("document_id","label");--> statement-breakpoint
CREATE INDEX "bot_memory_impression_last_used_idx" ON "affirmative_bot"."bot_memory_impressions" USING btree ("last_used_at");--> statement-breakpoint
CREATE INDEX "bot_memory_pronunciation_status_idx" ON "affirmative_bot"."bot_memory_pronunciations" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "bot_memory_research_jobs_ready_idx" ON "affirmative_bot"."bot_memory_research_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "bot_memory_usage_document_used_idx" ON "affirmative_bot"."bot_memory_usages" USING btree ("document_id","used_at");--> statement-breakpoint
CREATE INDEX "bot_memory_usage_purpose_used_idx" ON "affirmative_bot"."bot_memory_usages" USING btree ("purpose","used_at");--> statement-breakpoint
CREATE INDEX "bot_mood_sprites_state_idx" ON "affirmative_bot"."bot_mood_sprites" USING btree ("state","id");--> statement-breakpoint
CREATE INDEX "bot_song_selection_video_selected_idx" ON "affirmative_bot"."bot_song_selections" USING btree ("purpose","subject_did","video_id","selected_at");--> statement-breakpoint
CREATE INDEX "bot_song_selection_key_selected_idx" ON "affirmative_bot"."bot_song_selections" USING btree ("purpose","subject_did","song_key","selected_at");--> statement-breakpoint
CREATE INDEX "bot_song_selection_selected_idx" ON "affirmative_bot"."bot_song_selections" USING btree ("selected_at");--> statement-breakpoint
CREATE INDEX "bot_song_selection_reservation_expiry_idx" ON "affirmative_bot"."bot_song_selections" USING btree ("status","reservation_expires_at");--> statement-breakpoint
CREATE INDEX "diary_jobs_surface_status_idx" ON "affirmative_bot"."diary_jobs" USING btree ("surface","status");--> statement-breakpoint
CREATE INDEX "drawing_claims_surface_day_idx" ON "affirmative_bot"."drawing_claims" USING btree ("surface","day");--> statement-breakpoint
CREATE UNIQUE INDEX "polarity_samples_hash_model_idx" ON "affirmative_bot"."polarity_samples" USING btree ("content_hash","embedding_model");--> statement-breakpoint
CREATE INDEX "repo_write_points_did_created_idx" ON "affirmative_bot"."repo_write_points" USING btree ("did","created_at");--> statement-breakpoint
CREATE INDEX "room_events_unread_idx" ON "affirmative_bot"."room_events" USING btree ("is_read","created_at");--> statement-breakpoint
CREATE INDEX "nagi_advent_cards_did_idx" ON "nagi"."advent_cards" USING btree ("did");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_advent_cards_post_idx" ON "nagi"."advent_cards" USING btree ("post_uri");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_advent_ornaments_present_token_idx" ON "nagi"."advent_ornaments" USING btree ("present_token");--> statement-breakpoint
CREATE INDEX "nagi_advent_ornaments_did_idx" ON "nagi"."advent_ornaments" USING btree ("did");--> statement-breakpoint
CREATE INDEX "nagi_ai_reply_requests_time_idx" ON "nagi"."ai_reply_requests" USING btree ("requested_at");--> statement-breakpoint
CREATE INDEX "nagi_analysis_jobs_ready_idx" ON "nagi"."analysis_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_bluesky_mood_imports_state_idx" ON "nagi"."bluesky_mood_imports" USING btree ("state","requested_at");--> statement-breakpoint
CREATE INDEX "nagi_bluesky_post_moods_did_idx" ON "nagi"."bluesky_post_moods" USING btree ("did","post_created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_bookmark_folders_default_idx" ON "nagi"."bookmark_folders" USING btree ("owner_did") WHERE "nagi"."bookmark_folders"."is_default" = true;--> statement-breakpoint
CREATE INDEX "nagi_bookmark_folders_owner_idx" ON "nagi"."bookmark_folders" USING btree ("owner_did","created_at");--> statement-breakpoint
CREATE INDEX "nagi_bookmark_preferences_updated_idx" ON "nagi"."bookmark_preferences" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_bookmarks_owner_subject_idx" ON "nagi"."bookmarks" USING btree ("owner_did","subject_uri");--> statement-breakpoint
CREATE INDEX "nagi_bookmarks_owner_created_idx" ON "nagi"."bookmarks" USING btree ("owner_did","created_at","id");--> statement-breakpoint
CREATE INDEX "nagi_bookmarks_subject_idx" ON "nagi"."bookmarks" USING btree ("subject_uri");--> statement-breakpoint
CREATE INDEX "nagi_bot_auto_reactions_ready_idx" ON "nagi"."bot_auto_reactions" USING btree ("state","scheduled_at","lease_expires_at");--> statement-breakpoint
CREATE INDEX "nagi_bot_auto_reactions_recipient_idx" ON "nagi"."bot_auto_reactions" USING btree ("subject_did","state","updated_at");--> statement-breakpoint
CREATE INDEX "nagi_bot_jobs_ready_idx" ON "nagi"."bot_reply_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_bot_jobs_ai_quota_idx" ON "nagi"."bot_reply_jobs" USING btree ("author_did","generation_mode","mode_decided_at");--> statement-breakpoint
CREATE INDEX "nagi_card_board_stock_card_idx" ON "nagi"."card_board_stock" USING btree ("card_volume","card_number");--> statement-breakpoint
CREATE INDEX "nagi_card_comment_jobs_ready_idx" ON "nagi"."card_comment_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_card_draw_did_date_source_idx" ON "nagi"."card_draws" USING btree ("did","draw_date","draw_source");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_card_gets_draw_idx" ON "nagi"."card_gets" USING btree ("did","draw_date","source","card_volume","card_number");--> statement-breakpoint
CREATE INDEX "nagi_card_gets_news_idx" ON "nagi"."card_gets" USING btree ("rarity","drawn_at");--> statement-breakpoint
CREATE INDEX "nagi_card_gets_owner_idx" ON "nagi"."card_gets" USING btree ("did","drawn_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_card_instance_owner_card_idx" ON "nagi"."card_instances" USING btree ("owner_did","card_volume","card_number");--> statement-breakpoint
CREATE INDEX "nagi_card_wants_card_idx" ON "nagi"."card_wants" USING btree ("card_volume","card_number");--> statement-breakpoint
CREATE INDEX "nagi_channels_idx" ON "nagi"."channels" USING btree ("indexed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_chronicle_events_dedupe_idx" ON "nagi"."chronicle_events" USING btree ("subject_did","dedupe_key");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_events_timeline_idx" ON "nagi"."chronicle_events" USING btree ("subject_did","event_date");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_events_month_idx" ON "nagi"."chronicle_events" USING btree ("subject_did","source_month");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_events_week_idx" ON "nagi"."chronicle_events" USING btree ("subject_did","source_week");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_jobs_ready_idx" ON "nagi"."chronicle_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_news_ready_idx" ON "nagi"."chronicle_news" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_chronicle_week_jobs_ready_idx" ON "nagi"."chronicle_week_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_diary_subject_date_idx" ON "nagi"."diaries" USING btree ("subject_did","diary_date");--> statement-breakpoint
CREATE INDEX "nagi_diary_subject_idx" ON "nagi"."diaries" USING btree ("subject_did","diary_date");--> statement-breakpoint
CREATE INDEX "nagi_drafts_owner_updated_idx" ON "nagi"."drafts" USING btree ("owner_did","updated_at");--> statement-breakpoint
CREATE INDEX "nagi_emoji_generations_did_idx" ON "nagi"."emoji_generations" USING btree ("did","created_at");--> statement-breakpoint
CREATE INDEX "nagi_emoji_generations_queue_idx" ON "nagi"."emoji_generations" USING btree ("state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_emoji_generations_active_idx" ON "nagi"."emoji_generations" USING btree ("did") WHERE "nagi"."emoji_generations"."state" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "nagi_emoji_did_name_idx" ON "nagi"."emojis" USING btree ("did","name");--> statement-breakpoint
CREATE INDEX "nagi_emoji_name_idx" ON "nagi"."emojis" USING btree ("name");--> statement-breakpoint
CREATE INDEX "nagi_guest_affirmation_jobs_ready_idx" ON "nagi"."guest_affirmation_jobs" USING btree ("state","next_attempt_at","lease_expires_at");--> statement-breakpoint
CREATE INDEX "nagi_guest_affirmation_jobs_expiry_idx" ON "nagi"."guest_affirmation_jobs" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_guest_card_draw_device_date_idx" ON "nagi"."guest_card_draws" USING btree ("device_token_hash","draw_date");--> statement-breakpoint
CREATE INDEX "nagi_guest_card_draw_expiry_idx" ON "nagi"."guest_card_draws" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "nagi_language_preferences_updated_idx" ON "nagi"."language_preferences" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "nagi_moderation_decisions_did_idx" ON "nagi"."moderation_decisions" USING btree ("did");--> statement-breakpoint
CREATE INDEX "nagi_moderation_decisions_decision_idx" ON "nagi"."moderation_decisions" USING btree ("decision","decided_at");--> statement-breakpoint
CREATE INDEX "nagi_moderation_preferences_updated_idx" ON "nagi"."moderation_preferences" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "nagi_mutes_muter_idx" ON "nagi"."mutes" USING btree ("muter_did","subject_type");--> statement-breakpoint
CREATE INDEX "nagi_news_article_id_idx" ON "nagi"."news" USING btree ("article_id");--> statement-breakpoint
CREATE INDEX "nagi_news_normalized_url_idx" ON "nagi"."news" USING btree ("normalized_url");--> statement-breakpoint
CREATE INDEX "nagi_news_feed_idx" ON "nagi"."news" USING btree ("indexed_at","uri");--> statement-breakpoint
CREATE INDEX "nagi_news_embedding_hnsw_idx" ON "nagi"."news" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "nagi_news_title_trgm_idx" ON "nagi"."news" USING gin ("title_ja" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "nagi_news_candidates_ready_idx" ON "nagi"."news_candidates" USING btree ("promoted_news_uri","expires_at");--> statement-breakpoint
CREATE INDEX "nagi_news_candidates_url_idx" ON "nagi"."news_candidates" USING btree ("normalized_url");--> statement-breakpoint
CREATE INDEX "nagi_news_interest_topics_pick_idx" ON "nagi"."news_interest_topics" USING btree ("last_used_at","score");--> statement-breakpoint
CREATE INDEX "nagi_news_review_jobs_pending_idx" ON "nagi"."news_review_jobs" USING btree ("status","requested_at");--> statement-breakpoint
CREATE INDEX "nagi_news_review_jobs_did_idx" ON "nagi"."news_review_jobs" USING btree ("did","requested_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_notification_reason_idx" ON "nagi"."notifications" USING btree ("recipient_did","reason_uri");--> statement-breakpoint
CREATE INDEX "nagi_notification_inbox_idx" ON "nagi"."notifications" USING btree ("recipient_did","created_at");--> statement-breakpoint
CREATE INDEX "nagi_notification_group_idx" ON "nagi"."notifications" USING btree ("recipient_did","group_key");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_omikuji_year_slot_idx" ON "nagi"."omikuji_draws" USING btree ("year","slot");--> statement-breakpoint
CREATE INDEX "nagi_omikuji_comment_idx" ON "nagi"."omikuji_draws" USING btree ("comment_state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_post_moods_did_idx" ON "nagi"."post_moods" USING btree ("did");--> statement-breakpoint
CREATE INDEX "nagi_posts_timeline_idx" ON "nagi"."posts" USING btree ("indexed_at","uri");--> statement-breakpoint
CREATE INDEX "nagi_posts_parent_idx" ON "nagi"."posts" USING btree ("reply_parent_uri");--> statement-breakpoint
CREATE INDEX "nagi_posts_reply_root_idx" ON "nagi"."posts" USING btree ("reply_root_uri");--> statement-breakpoint
CREATE INDEX "nagi_posts_quote_idx" ON "nagi"."posts" USING btree ("quote_uri","indexed_at");--> statement-breakpoint
CREATE INDEX "nagi_posts_actor_idx" ON "nagi"."posts" USING btree ("did","indexed_at");--> statement-breakpoint
CREATE INDEX "nagi_posts_channel_idx" ON "nagi"."posts" USING btree ("channel_uri","indexed_at");--> statement-breakpoint
CREATE INDEX "nagi_posts_tags_idx" ON "nagi"."posts" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "nagi_posts_embedding_hnsw_idx" ON "nagi"."posts" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "nagi_posts_text_trgm_idx" ON "nagi"."posts" USING gin ("text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "nagi_private_list_owner_idx" ON "nagi"."private_list_members" USING btree ("owner_did","created_at");--> statement-breakpoint
CREATE INDEX "nagi_private_list_member_idx" ON "nagi"."private_list_members" USING btree ("member_did");--> statement-breakpoint
CREATE INDEX "nagi_private_spaces_storage_idx" ON "nagi"."private_spaces" USING btree ("storage","changed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_private_spaces_notify_idx" ON "nagi"."private_spaces" USING btree ("space_uri","notify_token");--> statement-breakpoint
CREATE INDEX "nagi_profiles_embedding_hnsw_idx" ON "nagi"."profiles" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "nagi_profiles_display_name_trgm_idx" ON "nagi"."profiles" USING gin ("display_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "nagi_push_subscription_did_idx" ON "nagi"."push_subscriptions" USING btree ("recipient_did");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_push_subscription_installation_idx" ON "nagi"."push_subscriptions" USING btree ("installation_id") WHERE "nagi"."push_subscriptions"."installation_id" is not null;--> statement-breakpoint
CREATE INDEX "nagi_radio_shares_did_idx" ON "nagi"."radio_shares" USING btree ("did");--> statement-breakpoint
CREATE INDEX "nagi_radio_tracks_history_idx" ON "nagi"."radio_tracks" USING btree ("subject_did","slot_key");--> statement-breakpoint
CREATE INDEX "nagi_reaction_notice_actor_idx" ON "nagi"."reaction_notice_ledger" USING btree ("actor_did");--> statement-breakpoint
CREATE INDEX "nagi_reaction_notice_subject_idx" ON "nagi"."reaction_notice_ledger" USING btree ("subject_uri");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_reaction_actor_subject_emoji_key_idx" ON "nagi"."reactions" USING btree ("did","subject_uri","emoji_key");--> statement-breakpoint
CREATE INDEX "nagi_reaction_subject_idx" ON "nagi"."reactions" USING btree ("subject_uri");--> statement-breakpoint
CREATE INDEX "nagi_wrapped_results_state_idx" ON "nagi"."wrapped_results" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_award_jobs_ready_idx" ON "nagi"."zenkatsu_award_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_cards_card_idx" ON "nagi"."zenkatsu_cards" USING btree ("card_volume","card_number");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_combo_discoveries_did_idx" ON "nagi"."zenkatsu_combo_discoveries" USING btree ("did","discovered_at");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_comment_jobs_ready_idx" ON "nagi"."zenkatsu_comment_jobs" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_zenkatsu_submission_did_date_idx" ON "nagi"."zenkatsu_submissions" USING btree ("did","theme_date");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_submission_feed_idx" ON "nagi"."zenkatsu_submissions" USING btree ("theme_date","indexed_at","uri");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_submission_owner_idx" ON "nagi"."zenkatsu_submissions" USING btree ("did","indexed_at");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_submission_highlight_idx" ON "nagi"."zenkatsu_submissions" USING btree ("is_highlight","indexed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_zenkatsu_trophies_bottan_day_idx" ON "nagi"."zenkatsu_trophies" USING btree ("theme_date") WHERE "nagi"."zenkatsu_trophies"."kind" = 'bottan';--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_zenkatsu_trophies_day_kind_did_idx" ON "nagi"."zenkatsu_trophies" USING btree ("theme_date","kind","did");--> statement-breakpoint
CREATE INDEX "nagi_zenkatsu_trophies_owner_idx" ON "nagi"."zenkatsu_trophies" USING btree ("did","created_at");--> statement-breakpoint
CREATE INDEX "nagi_zenny_ledger_did_idx" ON "nagi"."zenny_ledger" USING btree ("did","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "nagi_zenny_ledger_welcome_idx" ON "nagi"."zenny_ledger" USING btree ("did") WHERE "nagi"."zenny_ledger"."reason" = 'welcome';