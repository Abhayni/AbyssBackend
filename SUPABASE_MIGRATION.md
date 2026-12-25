# Abyss Launcher — Supabase Production Migration Guide

Replaces the local dev backend (`http://10.0.2.2:8787` / `http://127.0.0.1:8787`) with **Supabase** (Auth, PostgreSQL, Realtime, Storage, Edge Functions) as the single shared backend for **PC** and **Android** — while keeping the legacy Node.js backend (`server.mjs`) operational for zero-downtime migration & instant rollback.

## Security Model
- **Client-safe variables** (safe in PC / Android builds):
  - `SUPABASE_URL`
  - `SUPABASE_PUBLISHABLE_KEY`
- **Server-only secret** (**NEVER** commit or embed in PC or Android apps):
  - `SUPABASE_SECRET_KEY` (used only in Supabase Edge Function secrets & `migrate_to_supabase.mjs`)
- **Row-Level Security (RLS)** is enabled on **all 12 PostgreSQL tables**.
- Direct client edits to `profiles.coins`, `profiles.abyss_id`, `profiles.legacy_user_id`, or `profiles.equipped` are blocked by a database `BEFORE UPDATE` trigger. All balance, purchase, gifting, equip, friend, block, and message mutations run through atomic `SECURITY DEFINER` RPCs with `SET search_path = public`.

## Step-by-Step Production Deployment
1. **Create Supabase project** at https://supabase.com and copy your `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY`.
2. **Apply version-controlled SQL migrations** (via Supabase CLI):
   ```bash
   npx supabase login
   npx supabase link --project-ref <YOUR_PROJECT_REF>
   npx supabase db push
   ```
   Migrations applied in order:
   - `20261225000001_abyss_schema.sql` — 12 tables + constraints + unique indexes
   - `20261225000002_abyss_rls_and_storage.sql` — RLS policies, tamper trigger, Storage buckets (`abyss-skins`, `abyss-capes`, `abyss-cosmetics`), Realtime publication
   - `20261225000003_abyss_rpc_functions.sql` — Auth signup trigger + 10 atomic RPCs
   - `20261225000004_abyss_seed_catalog.sql` — 16 Abyss cosmetics seeded idempotently
3. **Deploy Edge Functions & secrets**:
   ```bash
   npx supabase secrets set SUPABASE_SECRET_KEY=<YOUR_SECRET_KEY>
   npx supabase functions deploy abyss-friends abyss-cosmetics abyss-messages abyss-ingame-cosmetics
   ```
4. **Migrate existing legacy JSON data (zero downtime & automatic backup)**:
   ```bash
   node scripts/migrate_to_supabase.mjs --source data/abyss_db.json --dry-run
   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SECRET_KEY=<secret> \
     node scripts/migrate_to_supabase.mjs --source data/abyss_db.json --verify
   ```
5. **Configure clients (with automatic legacy fallback while unconfigured)**:
   - **Desktop (`millida/launcher` / `AbyssDesktop-Tauri`)**: Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (or configure in the Abyss Hub UI).
   - **Android (`millida/launcher-mobile` / `AbyssLauncher`)**: Configure `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` via `BuildConfig` or the in-app **Backend Settings** field.
   - **Companion Mod (`AbyssWardrobeMod`)**: Point `backend_url` in `abyss_wardrobe/cosmetics.json` to `https://<ref>.supabase.co/functions/v1/abyss-ingame-cosmetics?player=`.
6. **Cutover & Rollback**: Keep `server.mjs` running until Supabase Auth, friends sync, messages, cosmetics purchase/gift, and both PC & Android smoke tests pass. If needed, switch clients back to the legacy backend URL immediately with zero data loss.

## Official Android SDK Note (`supabase-kt`)
For CI/Maven environments with full Maven Central access, you can additionally add:
- `io.github.jan-tennert.supabase:auth-kt:3.1.4`
- `io.github.jan-tennert.supabase:postgrest-kt:3.1.4`
- `io.github.jan-tennert.supabase:realtime-kt:3.1.4`
- `io.github.jan-tennert.supabase:storage-kt:3.1.4`
- `io.github.jan-tennert.supabase:functions-kt:3.1.4`

Our bundled `AbyssSupabaseClient.kt` speaks Supabase's native GoTrue / PostgREST / Storage / Edge Functions / Realtime Phoenix WebSocket APIs directly over the launcher's existing **OkHttp** library so it builds cleanly everywhere with zero extra dependency risk.
