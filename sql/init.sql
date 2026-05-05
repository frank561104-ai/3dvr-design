-- ============================================================
-- init.sql — 3DVR Design 数据库初始化
-- 直接粘贴到 Supabase SQL Editor 执行
-- ============================================================

-- ============================================================
-- 1. 创建 projects 表
-- ============================================================
CREATE TABLE IF NOT EXISTS public.projects (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name          text NOT NULL,
    description   text,
    panorama_url  text,
    status        text NOT NULL DEFAULT 'generating'
                  CHECK (status IN ('generating', 'done')),
    created_at    timestamptz NOT NULL DEFAULT now(),
    user_id       uuid
);

-- ============================================================
-- 2. 开启 Row Level Security
-- ============================================================
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- 3. RLS 策略 — 仅在不存在时创建，避免重复执行报错
-- ============================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow SELECT for all users'
                     AND tablename = 'projects') THEN
        CREATE POLICY "Allow SELECT for all users"
            ON public.projects
            FOR SELECT
            TO anon, authenticated
            USING (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow INSERT for all users'
                     AND tablename = 'projects') THEN
        CREATE POLICY "Allow INSERT for all users"
            ON public.projects
            FOR INSERT
            TO anon, authenticated
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow UPDATE for all users'
                     AND tablename = 'projects') THEN
        CREATE POLICY "Allow UPDATE for all users"
            ON public.projects
            FOR UPDATE
            TO anon, authenticated
            USING (true)
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow DELETE for all users'
                     AND tablename = 'projects') THEN
        CREATE POLICY "Allow DELETE for all users"
            ON public.projects
            FOR DELETE
            TO anon, authenticated
            USING (true);
    END IF;
END $$;

-- ============================================================
-- 4. Storage — 创建 panoramas 存储桶
--    public=true / 10MB / jpg+png
-- ============================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'panoramas',
    'panoramas',
    true,
    10485760,
    ARRAY['image/jpeg', 'image/png']
)
ON CONFLICT (id) DO NOTHING;

-- ============================================================
-- 5. Storage 策略 — 公开读取 + 允许上传
--    用 DO 块检查存在性，不执行 DROP
-- ============================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow public read panoramas'
                     AND schemaname = 'storage'
                     AND tablename = 'objects') THEN
        CREATE POLICY "Allow public read panoramas"
            ON storage.objects
            FOR SELECT
            TO anon, authenticated
            USING (bucket_id = 'panoramas');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow upload to panoramas'
                     AND schemaname = 'storage'
                     AND tablename = 'objects') THEN
        CREATE POLICY "Allow upload to panoramas"
            ON storage.objects
            FOR INSERT
            TO anon, authenticated
            WITH CHECK (
                bucket_id = 'panoramas'
                AND name ~* '\.(jpg|jpeg|png)$'
            );
    END IF;
END $$;

-- ============================================================
-- 6. Rooms 表 — 一个项目可包含多个房间（全景图）
-- ============================================================
CREATE TABLE IF NOT EXISTS public.rooms (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id    uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
    name          text NOT NULL,
    description   text,
    panorama_url  text,
    sort_order    integer NOT NULL DEFAULT 0,
    created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow SELECT for all users'
                     AND tablename = 'rooms') THEN
        CREATE POLICY "Allow SELECT for all users"
            ON public.rooms
            FOR SELECT
            TO anon, authenticated
            USING (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow INSERT for all users'
                     AND tablename = 'rooms') THEN
        CREATE POLICY "Allow INSERT for all users"
            ON public.rooms
            FOR INSERT
            TO anon, authenticated
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow UPDATE for all users'
                     AND tablename = 'rooms') THEN
        CREATE POLICY "Allow UPDATE for all users"
            ON public.rooms
            FOR UPDATE
            TO anon, authenticated
            USING (true)
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow DELETE for all users'
                     AND tablename = 'rooms') THEN
        CREATE POLICY "Allow DELETE for all users"
            ON public.rooms
            FOR DELETE
            TO anon, authenticated
            USING (true);
    END IF;
END $$;

-- ============================================================
-- 7. Storage DELETE 策略 — 允许删除 panorama 文件
-- ============================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE policyname = 'Allow delete from panoramas'
                     AND schemaname = 'storage'
                     AND tablename = 'objects') THEN
        CREATE POLICY "Allow delete from panoramas"
            ON storage.objects
            FOR DELETE
            TO anon, authenticated
            USING (bucket_id = 'panoramas');
    END IF;
END $$;
