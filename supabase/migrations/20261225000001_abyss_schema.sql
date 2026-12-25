-- Abyss Launcher — Migration 0001: Core PostgreSQL Schema
-- Preserves legacy user IDs (`legacy_user_id`), unique `abyss_id`, strict constraints,
-- duplicate-purchase protection, and immutable ABYSS COINS transaction ledger.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Helper: generates readable ABY-XXXX-XXXX player ID
CREATE OR REPLACE FUNCTION public.generate_abyss_id()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  chars CONSTANT TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  result TEXT := 'ABY-';
  i INT;
BEGIN
  FOR i IN 1..4 LOOP
    result := result || substr(chars, 1 + floor(random() * length(chars))::int, 1);
  END LOOP;
  result := result || '-';
  FOR i IN 1..4 LOOP
    result := result || substr(chars, 1 + floor(random() * length(chars))::int, 1);
  END LOOP;
  RETURN result;
END;
$$;

-- 1. User Profiles (1:1 with Supabase auth.users)
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  legacy_user_id TEXT UNIQUE,
  abyss_id TEXT NOT NULL UNIQUE DEFAULT public.generate_abyss_id(),
  username TEXT NOT NULL CHECK (char_length(username) BETWEEN 3 AND 24 AND username ~ '^[A-Za-z0-9_]+$'),
  display_name TEXT NOT NULL DEFAULT '',
  mc_uuid TEXT,
  avatar_url TEXT,
  coins INT NOT NULL DEFAULT 1000 CHECK (coins >= 0),
  equipped JSONB NOT NULL DEFAULT '{}'::jsonb,
  privacy JSONB NOT NULL DEFAULT '{"showOnline":true,"showServer":true,"allowFriendRequests":true,"allowDms":true,"allowGifts":true}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_username_ci ON public.profiles (lower(username));
CREATE INDEX IF NOT EXISTS idx_profiles_abyss_id_ci ON public.profiles (lower(abyss_id));

-- 2. Presence State (separate table so frequent heartbeats don't lock profiles)
CREATE TABLE IF NOT EXISTS public.presence_state (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'in_game', 'offline')),
  server_ip TEXT,
  mc_version TEXT,
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Friendships (canonical ordering user_a < user_b prevents duplicate pairs)
CREATE TABLE IF NOT EXISTS public.friendships (
  user_a UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  user_b UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  since TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX IF NOT EXISTS idx_friendships_user_b ON public.friendships (user_b);

-- 4. Friend Requests
CREATE TABLE IF NOT EXISTS public.friend_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id TEXT UNIQUE,
  from_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  to_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'canceled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_id <> to_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_requests_unique_pending
  ON public.friend_requests (from_id, to_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_friend_requests_to_pending
  ON public.friend_requests (to_id)
  WHERE status = 'pending';

-- 5. User Blocks
CREATE TABLE IF NOT EXISTS public.user_blocks (
  blocker_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);

-- 6. Private Messages
CREATE TABLE IF NOT EXISTS public.messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id TEXT UNIQUE,
  from_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  to_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  emoji TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_id <> to_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_pair_time
  ON public.messages (LEAST(from_id, to_id), GREATEST(from_id, to_id), created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_unread
  ON public.messages (to_id, from_id)
  WHERE read_at IS NULL;

-- 7. Notifications
CREATE TABLE IF NOT EXISTS public.notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id TEXT UNIQUE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_time ON public.notifications (user_id, created_at DESC);

-- 8. Cosmetics Catalog
CREATE TABLE IF NOT EXISTS public.cosmetics_catalog (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN (
    'cape', 'dragon_wings', 'angel_wings', 'demon_wings', 'hat', 'mask',
    'shoulder_pet', 'floating_pet', 'aura', 'particles', 'footstep_trail', 'emote', 'name_tag'
  )),
  slot TEXT NOT NULL,
  rarity TEXT NOT NULL CHECK (rarity IN ('common', 'rare', 'epic', 'legendary', 'mythic')),
  price_coins INT NOT NULL DEFAULT 0 CHECK (price_coins >= 0),
  animated BOOLEAN NOT NULL DEFAULT false,
  in_game_supported BOOLEAN NOT NULL DEFAULT false,
  colors JSONB NOT NULL DEFAULT '[]'::jsonb,
  description TEXT NOT NULL DEFAULT '',
  asset_path TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 9. User Owned Cosmetics Inventory (PK prevents duplicate ownership)
CREATE TABLE IF NOT EXISTS public.user_cosmetics (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  cosmetic_id TEXT NOT NULL REFERENCES public.cosmetics_catalog(id) ON DELETE RESTRICT,
  source TEXT NOT NULL DEFAULT 'purchase' CHECK (source IN ('starter', 'purchase', 'gift', 'reward', 'migration')),
  gifted_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  gift_message TEXT,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cosmetic_id)
);

-- 10. User Favorites
CREATE TABLE IF NOT EXISTS public.user_favorites (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  cosmetic_id TEXT NOT NULL REFERENCES public.cosmetics_catalog(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cosmetic_id)
);

-- 11. Cosmetic Loadouts
CREATE TABLE IF NOT EXISTS public.cosmetic_loadouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_id TEXT UNIQUE,
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 32),
  equipped JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_loadouts_user ON public.cosmetic_loadouts (user_id);

-- 12. Immutable ABYSS COINS Transaction Ledger
CREATE TABLE IF NOT EXISTS public.coin_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  delta INT NOT NULL,
  balance_after INT NOT NULL CHECK (balance_after >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('starter', 'purchase', 'gift_sent', 'gift_received', 'reward', 'migration')),
  ref_id TEXT,
  idempotency_key TEXT UNIQUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_coin_tx_user_time ON public.coin_transactions (user_id, created_at DESC);
