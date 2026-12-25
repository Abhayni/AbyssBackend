-- Abyss Launcher — Migration 0003: Atomic Server-Side RPC Functions & Auth Trigger
-- All functions run with SECURITY DEFINER and fixed search_path = public,
-- enforcing ownership, friendship rules, blocks, privacy, and atomic coin ledger writes.

-- Auto-create profile, starter cosmetics & 1000 starter coins when a user signs up via Supabase Auth
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  raw_name TEXT;
  clean_name TEXT;
BEGIN
  raw_name := COALESCE(NEW.raw_user_meta_data->>'username', split_part(COALESCE(NEW.email, 'player'), '@', 1));
  clean_name := regexp_replace(raw_name, '[^A-Za-z0-9_]', '', 'g');
  IF char_length(clean_name) < 3 THEN
    clean_name := 'Abyss_' || substr(replace(NEW.id::text, '-', ''), 1, 6);
  END IF;
  clean_name := substr(clean_name, 1, 24);

  -- Append short suffix on collision
  IF EXISTS (SELECT 1 FROM public.profiles WHERE lower(username) = lower(clean_name)) THEN
    clean_name := substr(clean_name, 1, 18) || '_' || substr(replace(NEW.id::text, '-', ''), 1, 4);
  END IF;

  INSERT INTO public.profiles (id, username, display_name, coins, equipped)
  VALUES (
    NEW.id,
    clean_name,
    COALESCE(NULLIF(NEW.raw_user_meta_data->>'display_name', ''), clean_name),
    1000,
    '{"cape":"cape_abyss_void","emote":"emote_cosmic_wave"}'::jsonb
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.presence_state (user_id, status, last_active_at)
  VALUES (NEW.id, 'online', now())
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.user_cosmetics (user_id, cosmetic_id, source)
  VALUES
    (NEW.id, 'cape_abyss_void', 'starter'),
    (NEW.id, 'emote_cosmic_wave', 'starter')
  ON CONFLICT (user_id, cosmetic_id) DO NOTHING;

  INSERT INTO public.coin_transactions (user_id, delta, balance_after, kind, idempotency_key, metadata)
  VALUES (NEW.id, 1000, 1000, 'starter', 'starter:' || NEW.id::text, '{"note":"Starter Abyss Coins"}'::jsonb)
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

-- 1. Atomic Cosmetic Purchase (prevents duplicate purchases & negative coins)
CREATE OR REPLACE FUNCTION public.abyss_buy_cosmetic(
  p_cosmetic_id TEXT,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_item public.cosmetics_catalog%ROWTYPE;
  v_profile public.profiles%ROWTYPE;
  v_new_balance INT;
  v_idem TEXT := COALESCE(p_idempotency_key, 'buy:' || v_uid::text || ':' || p_cosmetic_id);
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  SELECT * INTO v_item FROM public.cosmetics_catalog WHERE id = p_cosmetic_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cosmetic not found'; END IF;

  -- Lock profile row to serialize concurrent purchases
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Profile not found'; END IF;

  -- Idempotency / duplicate-ownership check
  IF EXISTS (SELECT 1 FROM public.user_cosmetics WHERE user_id = v_uid AND cosmetic_id = p_cosmetic_id) THEN
    RETURN jsonb_build_object('ok', true, 'alreadyOwned', true, 'coins', v_profile.coins);
  END IF;

  IF v_profile.coins < v_item.price_coins THEN
    RAISE EXCEPTION 'Not enough ABYSS COINS (need %, have %)', v_item.price_coins, v_profile.coins;
  END IF;

  v_new_balance := v_profile.coins - v_item.price_coins;
  UPDATE public.profiles SET coins = v_new_balance WHERE id = v_uid;
  INSERT INTO public.user_cosmetics (user_id, cosmetic_id, source) VALUES (v_uid, p_cosmetic_id, 'purchase');
  INSERT INTO public.coin_transactions (user_id, delta, balance_after, kind, ref_id, idempotency_key, metadata)
  VALUES (v_uid, -v_item.price_coins, v_new_balance, 'purchase', p_cosmetic_id, v_idem, jsonb_build_object('name', v_item.name));

  RETURN jsonb_build_object('ok', true, 'coins', v_new_balance, 'cosmeticId', p_cosmetic_id);
END;
$$;

-- 2. Atomic Cosmetic Gifting (validates privacy, blocks, ownership, balance)
CREATE OR REPLACE FUNCTION public.abyss_gift_cosmetic(
  p_recipient_id UUID,
  p_cosmetic_id TEXT,
  p_message TEXT DEFAULT '',
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_item public.cosmetics_catalog%ROWTYPE;
  v_sender public.profiles%ROWTYPE;
  v_recipient public.profiles%ROWTYPE;
  v_new_balance INT;
  v_idem TEXT := COALESCE(p_idempotency_key, 'gift:' || v_uid::text || ':' || p_recipient_id::text || ':' || p_cosmetic_id);
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  IF p_recipient_id = v_uid THEN RAISE EXCEPTION 'Cannot gift to yourself'; END IF;
  IF public.is_blocked_between(v_uid, p_recipient_id) THEN RAISE EXCEPTION 'User is blocked'; END IF;

  SELECT * INTO v_item FROM public.cosmetics_catalog WHERE id = p_cosmetic_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cosmetic not found'; END IF;

  SELECT * INTO v_recipient FROM public.profiles WHERE id = p_recipient_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Recipient not found'; END IF;
  IF NOT COALESCE((v_recipient.privacy->>'allowGifts')::boolean, true) THEN
    RAISE EXCEPTION 'Recipient has disabled gifting';
  END IF;

  IF EXISTS (SELECT 1 FROM public.user_cosmetics WHERE user_id = p_recipient_id AND cosmetic_id = p_cosmetic_id) THEN
    RAISE EXCEPTION 'Recipient already owns this cosmetic';
  END IF;

  SELECT * INTO v_sender FROM public.profiles WHERE id = v_uid FOR UPDATE;
  IF v_sender.coins < v_item.price_coins THEN
    RAISE EXCEPTION 'Not enough ABYSS COINS (need %, have %)', v_item.price_coins, v_sender.coins;
  END IF;

  v_new_balance := v_sender.coins - v_item.price_coins;
  UPDATE public.profiles SET coins = v_new_balance WHERE id = v_uid;
  INSERT INTO public.user_cosmetics (user_id, cosmetic_id, source, gifted_by, gift_message)
  VALUES (p_recipient_id, p_cosmetic_id, 'gift', v_uid, left(COALESCE(p_message, ''), 140));
  INSERT INTO public.coin_transactions (user_id, delta, balance_after, kind, ref_id, idempotency_key, metadata)
  VALUES (v_uid, -v_item.price_coins, v_new_balance, 'gift_sent', p_cosmetic_id, v_idem, jsonb_build_object('recipientId', p_recipient_id));
  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (
    p_recipient_id,
    'gift',
    'You received a Cosmetic Gift!',
    v_sender.username || ' gifted you "' || v_item.name || '" (' || upper(v_item.rarity) || ')!',
    jsonb_build_object('cosmeticId', p_cosmetic_id, 'fromId', v_uid)
  );

  RETURN jsonb_build_object('ok', true, 'coins', v_new_balance, 'giftedTo', v_recipient.username);
END;
$$;

-- 3. Server-Side Validated Equip Cosmetic
CREATE OR REPLACE FUNCTION public.abyss_equip_cosmetic(
  p_slot TEXT,
  p_cosmetic_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_next JSONB;
  v_slot TEXT := p_slot;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  SELECT equipped INTO v_next FROM public.profiles WHERE id = v_uid FOR UPDATE;

  IF p_cosmetic_id IS NULL THEN
    v_next := v_next - v_slot;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM public.user_cosmetics WHERE user_id = v_uid AND cosmetic_id = p_cosmetic_id) THEN
      RAISE EXCEPTION 'You do not own this cosmetic';
    END IF;
    SELECT slot INTO v_slot FROM public.cosmetics_catalog WHERE id = p_cosmetic_id;
    v_next := jsonb_set(v_next, ARRAY[v_slot], to_jsonb(p_cosmetic_id), true);
  END IF;

  UPDATE public.profiles SET equipped = v_next WHERE id = v_uid;
  RETURN jsonb_build_object('ok', true, 'equipped', v_next);
END;
$$;

-- 4. Send Friend Request (by username, abyss_id, or uuid)
CREATE OR REPLACE FUNCTION public.abyss_send_friend_request(p_target_ref TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_sender public.profiles%ROWTYPE;
  v_target public.profiles%ROWTYPE;
  v_req_id UUID;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  SELECT * INTO v_sender FROM public.profiles WHERE id = v_uid;
  SELECT * INTO v_target FROM public.profiles
  WHERE lower(username) = lower(trim(p_target_ref))
     OR lower(abyss_id) = lower(trim(p_target_ref))
     OR id::text = trim(p_target_ref)
  LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'Player not found'; END IF;
  IF v_target.id = v_uid THEN RAISE EXCEPTION 'Cannot add yourself'; END IF;
  IF public.is_blocked_between(v_uid, v_target.id) THEN RAISE EXCEPTION 'User is blocked'; END IF;
  IF NOT COALESCE((v_target.privacy->>'allowFriendRequests')::boolean, true) THEN
    RAISE EXCEPTION 'Player has disabled friend requests';
  END IF;
  IF public.are_friends(v_uid, v_target.id) THEN RAISE EXCEPTION 'Already friends'; END IF;

  INSERT INTO public.friend_requests (from_id, to_id, status)
  VALUES (v_uid, v_target.id, 'pending')
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_req_id;

  IF v_req_id IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, type, title, body, data)
    VALUES (v_target.id, 'friend_request', 'New Friend Request', v_sender.username || ' (' || v_sender.abyss_id || ') sent you a request!', jsonb_build_object('requestId', v_req_id));
  END IF;

  RETURN jsonb_build_object('ok', true, 'requestId', v_req_id);
END;
$$;

-- 5. Respond to Friend Request (accept / reject / cancel)
CREATE OR REPLACE FUNCTION public.abyss_respond_friend_request(p_request_id UUID, p_action TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_req public.friend_requests%ROWTYPE;
  v_me public.profiles%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  SELECT * INTO v_req FROM public.friend_requests WHERE id = p_request_id AND status = 'pending' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pending friend request not found'; END IF;

  IF p_action = 'accept' THEN
    IF v_req.to_id <> v_uid THEN RAISE EXCEPTION 'Only recipient can accept'; END IF;
    UPDATE public.friend_requests SET status = 'accepted', updated_at = now() WHERE id = p_request_id;
    INSERT INTO public.friendships (user_a, user_b)
    VALUES (LEAST(v_req.from_id, v_req.to_id), GREATEST(v_req.from_id, v_req.to_id))
    ON CONFLICT DO NOTHING;
    SELECT * INTO v_me FROM public.profiles WHERE id = v_uid;
    INSERT INTO public.notifications (user_id, type, title, body)
    VALUES (v_req.from_id, 'friend_accepted', 'Friend Request Accepted', v_me.username || ' accepted your friend request!');
  ELSIF p_action = 'reject' THEN
    IF v_req.to_id <> v_uid THEN RAISE EXCEPTION 'Only recipient can reject'; END IF;
    UPDATE public.friend_requests SET status = 'rejected', updated_at = now() WHERE id = p_request_id;
  ELSIF p_action = 'cancel' THEN
    IF v_req.from_id <> v_uid THEN RAISE EXCEPTION 'Only sender can cancel'; END IF;
    UPDATE public.friend_requests SET status = 'canceled', updated_at = now() WHERE id = p_request_id;
  ELSE
    RAISE EXCEPTION 'Invalid action';
  END IF;

  RETURN jsonb_build_object('ok', true, 'action', p_action);
END;
$$;

-- 6. Remove Friend & Block User
CREATE OR REPLACE FUNCTION public.abyss_remove_friend(p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  DELETE FROM public.friendships WHERE user_a = LEAST(v_uid, p_user_id) AND user_b = GREATEST(v_uid, p_user_id);
  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.abyss_block_user(p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_uid UUID := auth.uid();
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  IF p_user_id = v_uid THEN RAISE EXCEPTION 'Cannot block yourself'; END IF;
  DELETE FROM public.friendships WHERE user_a = LEAST(v_uid, p_user_id) AND user_b = GREATEST(v_uid, p_user_id);
  DELETE FROM public.friend_requests
  WHERE (from_id = v_uid AND to_id = p_user_id) OR (from_id = p_user_id AND to_id = v_uid);
  INSERT INTO public.user_blocks (blocker_id, blocked_id) VALUES (v_uid, p_user_id) ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('ok', true);
END;
$$;

-- 7. Send Private Message & Read Receipts (block + privacy enforced)
CREATE OR REPLACE FUNCTION public.abyss_send_message(p_to_id UUID, p_body TEXT, p_emoji TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_sender public.profiles%ROWTYPE;
  v_peer public.profiles%ROWTYPE;
  v_msg public.messages%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  IF public.is_blocked_between(v_uid, p_to_id) THEN RAISE EXCEPTION 'Messaging blocked'; END IF;
  SELECT * INTO v_peer FROM public.profiles WHERE id = p_to_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Recipient not found'; END IF;
  IF NOT COALESCE((v_peer.privacy->>'allowDms')::boolean, true) THEN
    RAISE EXCEPTION 'Recipient disabled direct messages';
  END IF;
  IF char_length(trim(COALESCE(p_body, ''))) = 0 THEN RAISE EXCEPTION 'Message cannot be empty'; END IF;

  INSERT INTO public.messages (from_id, to_id, body, emoji)
  VALUES (v_uid, p_to_id, left(trim(p_body), 1000), p_emoji)
  RETURNING * INTO v_msg;

  SELECT * INTO v_sender FROM public.profiles WHERE id = v_uid;
  INSERT INTO public.notifications (user_id, type, title, body, data)
  VALUES (p_to_id, 'message', v_sender.username, left(v_msg.body, 80), jsonb_build_object('peerId', v_uid, 'messageId', v_msg.id));

  RETURN to_jsonb(v_msg);
END;
$$;

CREATE OR REPLACE FUNCTION public.abyss_mark_messages_read(p_peer_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_count INT;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Unauthorized'; END IF;
  UPDATE public.messages SET read_at = now()
  WHERE from_id = p_peer_id AND to_id = v_uid AND read_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'updated', v_count);
END;
$$;

-- 8. Public read-only companion mod lookup (for AbyssWardrobeMod)
CREATE OR REPLACE FUNCTION public.abyss_ingame_cosmetics(p_player_ref TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT jsonb_build_object(
        'abyssId', p.abyss_id,
        'username', p.username,
        'equipped', p.equipped,
        'items', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', c.id, 'name', c.name, 'slot', c.slot, 'category', c.category,
            'rarity', c.rarity, 'colors', c.colors, 'animated', c.animated,
            'inGameSupported', c.in_game_supported
          ))
          FROM jsonb_each_text(p.equipped) eq
          JOIN public.cosmetics_catalog c ON c.id = eq.value
        ), '[]'::jsonb),
        'multiplayerSyncNote', 'Visible to other players running AbyssWardrobeMod connected to this same Supabase project.'
      )
      FROM public.profiles p
      WHERE lower(p.username) = lower(trim(p_player_ref))
         OR lower(p.abyss_id) = lower(trim(p_player_ref))
         OR p.legacy_user_id = trim(p_player_ref)
         OR p.id::text = trim(p_player_ref)
      LIMIT 1
    ),
    jsonb_build_object('error', 'Player not found')
  );
$$;
