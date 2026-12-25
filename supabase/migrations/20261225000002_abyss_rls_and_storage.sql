-- Abyss Launcher — Migration 0002: Strict Row-Level Security (RLS), Storage Buckets & Realtime
-- Every user-data table has RLS enabled. Sensitive mutations (coins, purchases, gifting,
-- friendships, blocks, messages) are enforced server-side via SECURITY DEFINER RPCs / Edge Functions.

-- Helper functions
CREATE OR REPLACE FUNCTION public.is_blocked_between(u1 UUID, u2 UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_blocks
    WHERE (blocker_id = u1 AND blocked_id = u2)
       OR (blocker_id = u2 AND blocked_id = u1)
  );
$$;

CREATE OR REPLACE FUNCTION public.are_friends(u1 UUID, u2 UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.friendships
    WHERE user_a = LEAST(u1, u2) AND user_b = GREATEST(u1, u2)
  );
$$;

-- Enable RLS on ALL tables
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.presence_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.friend_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cosmetics_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_cosmetics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cosmetic_loadouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coin_transactions ENABLE ROW LEVEL SECURITY;

-- 1. profiles: Authenticated users can discover non-blocked profiles; only owner can update safe profile fields.
--    Note: `coins` and `equipped` direct client updates are blocked by column grant / trigger!
CREATE POLICY profiles_select_auth ON public.profiles
  FOR SELECT TO authenticated
  USING (id = auth.uid() OR NOT public.is_blocked_between(auth.uid(), id));

CREATE POLICY profiles_update_self ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

-- Prevent direct client tampering with `coins`, `abyss_id`, `legacy_user_id`, or unowned `equipped`
CREATE OR REPLACE FUNCTION public.protect_profile_sensitive_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('role', true) = 'authenticated' THEN
    IF NEW.coins IS DISTINCT FROM OLD.coins THEN
      RAISE EXCEPTION 'Direct balance modification is forbidden. Use server RPC.';
    END IF;
    IF NEW.abyss_id IS DISTINCT FROM OLD.abyss_id OR NEW.legacy_user_id IS DISTINCT FROM OLD.legacy_user_id THEN
      RAISE EXCEPTION 'Immutable identifier cannot be changed.';
    END IF;
    IF NEW.equipped IS DISTINCT FROM OLD.equipped THEN
      RAISE EXCEPTION 'Use abyss_equip_cosmetic RPC to validate ownership.';
    END IF;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_protect_profile_sensitive ON public.profiles;
CREATE TRIGGER trg_protect_profile_sensitive
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_sensitive_columns();

-- 2. presence_state: owner updates self; friends (not blocked) read when showOnline is enabled.
CREATE POLICY presence_select_self_or_friends ON public.presence_state
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR (
      public.are_friends(auth.uid(), user_id)
      AND NOT public.is_blocked_between(auth.uid(), user_id)
      AND COALESCE((SELECT (privacy->>'showOnline')::boolean FROM public.profiles WHERE id = user_id), true)
    )
  );

CREATE POLICY presence_upsert_self ON public.presence_state
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

CREATE POLICY presence_update_self ON public.presence_state
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- 3. friendships: read own friendships; mutations via RPCs only
CREATE POLICY friendships_select_own ON public.friendships
  FOR SELECT TO authenticated
  USING (user_a = auth.uid() OR user_b = auth.uid());

-- 4. friend_requests: sender or recipient can read; mutations via RPCs only
CREATE POLICY friend_requests_select_own ON public.friend_requests
  FOR SELECT TO authenticated
  USING (from_id = auth.uid() OR to_id = auth.uid());

-- 5. user_blocks: only blocker can read/unblock; block via RPC
CREATE POLICY blocks_select_own ON public.user_blocks
  FOR SELECT TO authenticated
  USING (blocker_id = auth.uid());

CREATE POLICY blocks_delete_own ON public.user_blocks
  FOR DELETE TO authenticated
  USING (blocker_id = auth.uid());

-- 6. messages: sender & recipient can read; writes & read-receipts via RPCs only
CREATE POLICY messages_select_participant ON public.messages
  FOR SELECT TO authenticated
  USING (from_id = auth.uid() OR to_id = auth.uid());

-- 7. notifications: owner reads & marks read only
CREATE POLICY notifications_select_own ON public.notifications
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY notifications_update_own ON public.notifications
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- 8. cosmetics_catalog: public read-only
CREATE POLICY catalog_select_public ON public.cosmetics_catalog
  FOR SELECT TO anon, authenticated
  USING (true);

-- 9. user_cosmetics: owner reads; mutations via RPCs/Edge Functions only
CREATE POLICY user_cosmetics_select_own ON public.user_cosmetics
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- 10. user_favorites: owner full CRUD
CREATE POLICY favorites_all_own ON public.user_favorites
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- 11. cosmetic_loadouts: owner full CRUD
CREATE POLICY loadouts_all_own ON public.cosmetic_loadouts
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

-- 12. coin_transactions: IMMUTABLE read-only for owner (no INSERT/UPDATE/DELETE from client!)
CREATE POLICY coin_tx_select_own ON public.coin_transactions
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- Storage Buckets (Skins, Capes, Cosmetics)
INSERT INTO storage.buckets (id, name, public)
VALUES
  ('abyss-skins', 'abyss-skins', true),
  ('abyss-capes', 'abyss-capes', true),
  ('abyss-cosmetics', 'abyss-cosmetics', true)
ON CONFLICT (id) DO NOTHING;

-- Public read for rendering; authenticated owner-folder-only write/delete (`<uid>/...`)
CREATE POLICY storage_abyss_public_read ON storage.objects
  FOR SELECT TO public
  USING (bucket_id IN ('abyss-skins', 'abyss-capes', 'abyss-cosmetics'));

CREATE POLICY storage_abyss_owner_write ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id IN ('abyss-skins', 'abyss-capes')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY storage_abyss_owner_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id IN ('abyss-skins', 'abyss-capes')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY storage_abyss_owner_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id IN ('abyss-skins', 'abyss-capes')
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- Enable Supabase Realtime for live cross-platform sync
ALTER PUBLICATION supabase_realtime ADD TABLE public.profiles;
ALTER PUBLICATION supabase_realtime ADD TABLE public.presence_state;
ALTER PUBLICATION supabase_realtime ADD TABLE public.friendships;
ALTER PUBLICATION supabase_realtime ADD TABLE public.friend_requests;
ALTER PUBLICATION supabase_realtime ADD TABLE public.messages;
ALTER PUBLICATION supabase_realtime ADD TABLE public.notifications;
ALTER PUBLICATION supabase_realtime ADD TABLE public.user_cosmetics;
