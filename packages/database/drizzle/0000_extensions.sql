-- ベースライン（0001_baseline）より前に必要な拡張。
-- vector: vector(1024) 列、pg_trgm: gin_trgm_ops インデックスで使う。
-- 本番・開発DBには既にあるので IF NOT EXISTS で何もしない。空DBでだけ作られる。
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
