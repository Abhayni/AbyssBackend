# Abyss Ecosystem — Cross-Platform Architecture & API Guide

One **ABYSS** account, one shared friends list, one shared cosmetics inventory, two native launcher applications, and one real-time WebSocket social backend.

## Components
1. **Central Backend (`/home/antigravity/abyss-backend`)**
   - Zero-dependency Node.js 20+ server (`server.mjs` + `catalog.mjs`) with atomic JSON persistence, scrypt passwords, HMAC-SHA256 sessions, RFC-6455 WebSocket push, and `/v2/*` compatibility aliases matching `millida`.
   - Run: `node server.mjs` (default `http://0.0.0.0:8787`, WS `ws://localhost:8787/ws`)
   - Test: `node test_cross_platform_sync.mjs` (**7/7 PASS**)

2. **Desktop Client (`/home/antigravity/millida-ref`, branch `abyss-desktop`)**
   - Tauri 2 + React 19 + TypeScript + Rust (all original `millida/launcher` features preserved!).
   - Added: `src/styles/abyss-theme.css`, `src/lib/abyssClient.ts`, `src/state/abyssStore.ts`, `src/components/abyss/AbyssPreview3D.tsx`, `src/screens/AbyssHub.tsx`, `src-tauri/src/abyss_sync.rs`.
   - Entry: Floating glowing **`ABYSS HUB`** button overlaid non-intrusively via `src/main.tsx`.

3. **Android Client (`/home/antigravity/millida-mobile-ref`, branch `abyss-android`)**
   - Native Kotlin + Jetpack Compose + OkHttp (all original `millida/launcher-mobile` features preserved!).
   - Added: `core/.../abyss/AbyssModels.kt`, `core/.../abyss/AbyssApiClient.kt`, `app/.../ui/abyss/AbyssTheme.kt`, `app/.../ui/abyss/AbyssCharacterPreview.kt`, `app/.../ui/abyss/AbyssHubScreen.kt`.

4. **Minecraft Companion Mod (`/home/antigravity/AbyssWardrobeMod`)**
   - Added `AbyssCosmeticsSync.java` (both `main` and `mc_1_21_9` sourceSets) reading `<gameDir>/abyss_wardrobe/cosmetics.json` and optionally querying `GET /api/v1/cosmetics/ingame/:playerRef`.

## Honesty & Limitations
- **IN-GAME vs PREVIEW**: Capes, skins, wing/aura/particle metadata and name-tag styles marked `IN-GAME` sync to `AbyssWardrobeMod`; hats, masks, pets, and emotes are marked `PREVIEW` in both launchers until dedicated custom 3D mod meshes are implemented.
- **Multiplayer visibility**: Remote players only see your equipped Abyss cosmetics if they also run `AbyssWardrobeMod` connected to the **same** Abyss backend URL (not official vanilla/Mojang servers).
- **Local vs Hosted Backend**: Default backend URL is `http://127.0.0.1:8787` (PC) / `http://10.0.2.2:8787` (Android emulator). Deploy `abyss-backend/` to a VPS/cloud host with HTTPS/WSS for public internet play.
