-- Abyss Launcher — Migration 0004: Idempotent Seed for Cosmetics Catalog
-- Matches /home/antigravity/abyss-backend/catalog.mjs 1:1.

INSERT INTO public.cosmetics_catalog
  (id, name, category, slot, rarity, price_coins, animated, in_game_supported, colors, description)
VALUES
  ('cape_abyss_void', 'Abyss Void Pulse Cape', 'cape', 'cape', 'epic', 0, true, true, '["#05050A","#7E22CE","#00E5FF"]'::jsonb, 'Signature cosmic obsidian cape with electric-blue edge glow. Syncs in-game via Abyss Wardrobe Mod.'),
  ('cape_cosmic_nebula', 'Cosmic Nebula Animated Cape', 'cape', 'cape', 'legendary', 250, true, true, '["#1E1B4B","#A855F7","#38BDF8"]'::jsonb, 'Animated starfield drift cape with shifting violet nebula bands.'),
  ('cape_electric_dragon', 'Electric Dragon Cape', 'cape', 'cape', 'mythic', 600, true, true, '["#090D1A","#22D3EE","#C084FC"]'::jsonb, 'Crackling cyan lightning crest across deep midnight silk.'),
  ('wings_dragon_abyss', 'Abyss Dragon Wings', 'dragon_wings', 'wings', 'mythic', 450, true, true, '["#0F0720","#9333EA","#00E5FF"]'::jsonb, 'Flapping obsidian dragon wings with bioluminescent cyan veins.'),
  ('wings_angel_seraph', 'Celestial Angel Wings', 'angel_wings', 'wings', 'legendary', 380, true, true, '["#E0F2FE","#38BDF8","#C084FC"]'::jsonb, 'Soft feathered holographic wings that gently glide while idle.'),
  ('wings_demon_void', 'Void Demon Wings', 'demon_wings', 'wings', 'epic', 320, true, true, '["#1A0618","#E11D48","#A855F7"]'::jsonb, 'Jagged horned wings pulsing with crimson-violet embers.'),
  ('hat_cyber_crown', 'Cyber Sovereign Crown', 'hat', 'head', 'legendary', 280, true, false, '["#00E5FF","#A855F7","#FACC15"]'::jsonb, 'Floating holographic crown hovering above your character (preview; mesh mod planned).'),
  ('mask_void_kitsune', 'Void Kitsune Mask', 'mask', 'face', 'epic', 220, false, false, '["#F8FAFC","#A855F7","#00E5FF"]'::jsonb, 'Glowing spirit mask with neon cyan accents (launcher 3D preview).'),
  ('pet_shoulder_dragon', 'Mini Ender Dragon', 'shoulder_pet', 'shoulder_pet', 'legendary', 350, true, false, '["#09090B","#A855F7","#EC4899"]'::jsonb, 'Tiny perched dragon bobbing gently on your shoulder (launcher 3D preview).'),
  ('pet_floating_wisp', 'Abyss Star Wisp', 'floating_pet', 'floating_pet', 'rare', 180, true, false, '["#00E5FF","#818CF8","#FFFFFF"]'::jsonb, 'Orbiting cosmic energy orb leaving faint starlight rings (launcher 3D preview).'),
  ('aura_electric_storm', 'Electric Storm Aura', 'aura', 'aura', 'mythic', 500, true, true, '["#00E5FF","#6366F1","#A855F7"]'::jsonb, 'Swirling electric-blue plasma rings around your player.'),
  ('particles_void_sparks', 'Void Starlight Sparks', 'particles', 'particles', 'rare', 150, true, true, '["#A855F7","#38BDF8","#E879F9"]'::jsonb, 'Floating purple & electric-blue micro-sparks radiating upward.'),
  ('trail_neon_steps', 'Neon Cyber Footsteps', 'footstep_trail', 'trail', 'epic', 240, true, true, '["#00E5FF","#A855F7","#05050A"]'::jsonb, 'Leaves glowing cyan energy footprints behind you as you sprint.'),
  ('emote_cosmic_wave', 'Cosmic Wave Emote', 'emote', 'emote', 'common', 0, true, false, '["#38BDF8","#A855F7"]'::jsonb, 'Friendly glowing hand wave animation in launcher preview.'),
  ('emote_void_backflip', 'Void Backflip Emote', 'emote', 'emote', 'epic', 260, true, false, '["#A855F7","#00E5FF"]'::jsonb, 'Acrobatic zero-gravity backflip animation in launcher preview.'),
  ('nametag_abyss_glow', 'Abyss Gradient Name Tag', 'name_tag', 'name_tag', 'rare', 120, true, true, '["#00E5FF","#C084FC"]'::jsonb, 'Electric-blue to purple glowing tag displayed above your name.')
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  category = EXCLUDED.category,
  slot = EXCLUDED.slot,
  rarity = EXCLUDED.rarity,
  price_coins = EXCLUDED.price_coins,
  animated = EXCLUDED.animated,
  in_game_supported = EXCLUDED.in_game_supported,
  colors = EXCLUDED.colors,
  description = EXCLUDED.description;
