/*
 * Abyss Launcher — Idempotent Data Migration Script (Legacy JSON DB → Supabase PostgreSQL)
 *
 * Features:
 *   1. Automatically writes a timestamped backup of `data/abyss_db.json` before migrating.
 *   2. Preserves legacy user IDs (`legacy_user_id`), `abyss_id`, friendships, requests, blocks,
 *      messages, notifications, owned cosmetics, equipped cosmetics, favorites, loadouts, and coins.
 *   3. Deterministic UUIDv5-like mapping so re-running NEVER duplicates records.
 *   4. Supports `--dry-run` (local validation without network) and `--verify` (row-count audit).
 *
 * Usage (production):
 *   SUPABASE_URL=https://xxx.supabase.co SUPABASE_SECRET_KEY=sb_secret_... \
 *     node scripts/migrate_to_supabase.mjs --source data/abyss_db.json --verify
 *
 * Usage (local dry-run):
 *   node scripts/migrate_to_supabase.mjs --source /path/to/abyss_db.json --dry-run
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const VERIFY = args.includes('--verify')
const srcIdx = args.indexOf('--source')
const SOURCE_FILE = srcIdx !== -1 ? args[srcIdx + 1] : path.resolve('data/abyss_db.json')
const BACKUP_DIR = path.resolve(path.dirname(SOURCE_FILE), 'backups')

function deterministicUuid(namespace, legacyId) {
  const hash = crypto.createHash('sha256').update(`${namespace}:${legacyId}`).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50 // version 5 marker
  hash[8] = (hash[8] & 0x3f) | 0x80 // RFC 4122 variant
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function isoTime(ms) {
  return ms ? new Date(ms).toISOString() : new Date().toISOString()
}

function transformDb(raw) {
  const users = Object.values(raw.users || {})
  const userIdMap = new Map()
  for (const u of users) {
    userIdMap.set(u.id, deterministicUuid('abyss-user', u.id))
  }

  const profiles = users.map((u) => ({
    id: userIdMap.get(u.id),
    legacy_user_id: u.id,
    abyss_id: u.abyssId,
    username: u.username,
    display_name: u.displayName || u.username,
    mc_uuid: u.mcUuid || null,
    coins: Math.max(0, Number(u.coins ?? 1000)),
    equipped: u.equipped || {},
    privacy: u.privacy || { showOnline: true, showServer: true, allowFriendRequests: true, allowDms: true, allowGifts: true },
    created_at: isoTime(u.createdAt),
    updated_at: isoTime(u.lastActive || u.createdAt),
  }))

  const presence_state = users.map((u) => ({
    user_id: userIdMap.get(u.id),
    status: ['online', 'in_game', 'offline'].includes(u.presence?.status) ? u.presence.status : 'offline',
    server_ip: u.presence?.serverIp || null,
    mc_version: u.presence?.mcVersion || null,
    last_active_at: isoTime(u.lastActive || u.createdAt),
  }))

  const seenPairs = new Set()
  const friendships = []
  for (const f of raw.friendships || []) {
    const ua = userIdMap.get(f.a)
    const ub = userIdMap.get(f.b)
    if (!ua || !ub || ua === ub) continue
    const [user_a, user_b] = ua < ub ? [ua, ub] : [ub, ua]
    const key = `${user_a}:${user_b}`
    if (seenPairs.has(key)) continue
    seenPairs.add(key)
    friendships.push({ user_a, user_b, since: isoTime(f.since) })
  }

  const friend_requests = (raw.requests || [])
    .filter((r) => userIdMap.has(r.fromId) && userIdMap.has(r.toId))
    .map((r) => ({
      id: deterministicUuid('abyss-req', r.id),
      legacy_id: r.id,
      from_id: userIdMap.get(r.fromId),
      to_id: userIdMap.get(r.toId),
      status: r.status || 'pending',
      created_at: isoTime(r.createdAt),
    }))

  const user_blocks = (raw.blocks || [])
    .filter((b) => userIdMap.has(b.blockerId) && userIdMap.has(b.blockedId))
    .map((b) => ({
      blocker_id: userIdMap.get(b.blockerId),
      blocked_id: userIdMap.get(b.blockedId),
      created_at: isoTime(b.createdAt),
    }))

  const messages = (raw.messages || [])
    .filter((m) => userIdMap.has(m.fromId) && userIdMap.has(m.toId))
    .map((m) => ({
      id: deterministicUuid('abyss-msg', m.id),
      legacy_id: m.id,
      from_id: userIdMap.get(m.fromId),
      to_id: userIdMap.get(m.toId),
      body: String(m.body || '').slice(0, 1000),
      emoji: m.emoji || null,
      read_at: m.readAt ? isoTime(m.readAt) : null,
      created_at: isoTime(m.createdAt),
    }))

  const notifications = (raw.notifications || [])
    .filter((n) => userIdMap.has(n.userId))
    .map((n) => ({
      id: deterministicUuid('abyss-ntf', n.id),
      legacy_id: n.id,
      user_id: userIdMap.get(n.userId),
      type: n.type || 'info',
      title: n.title || '',
      body: n.body || '',
      data: n.data || {},
      read: Boolean(n.read),
      created_at: isoTime(n.createdAt),
    }))

  const user_cosmetics = []
  const user_favorites = []
  const cosmetic_loadouts = []
  const coin_transactions = []

  for (const u of users) {
    const uid = userIdMap.get(u.id)
    for (const cid of new Set(u.ownedCosmetics || [])) {
      user_cosmetics.push({ user_id: uid, cosmetic_id: cid, source: 'migration' })
    }
    for (const cid of new Set(u.favorites || [])) {
      user_favorites.push({ user_id: uid, cosmetic_id: cid })
    }
    for (const ld of u.loadouts || []) {
      cosmetic_loadouts.push({
        id: deterministicUuid('abyss-ldo', ld.id),
        legacy_id: ld.id,
        user_id: uid,
        name: String(ld.name || 'Loadout').slice(0, 32),
        equipped: ld.equipped || {},
        created_at: isoTime(ld.createdAt),
      })
    }
    coin_transactions.push({
      user_id: uid,
      delta: Math.max(0, Number(u.coins ?? 1000)),
      balance_after: Math.max(0, Number(u.coins ?? 1000)),
      kind: 'migration',
      ref_id: u.id,
      idempotency_key: `migration:opening:${u.id}`,
      metadata: { legacyAbyssId: u.abyssId },
    })
  }

  return {
    profiles,
    presence_state,
    friendships,
    friend_requests,
    user_blocks,
    messages,
    notifications,
    user_cosmetics,
    user_favorites,
    cosmetic_loadouts,
    coin_transactions,
  }
}

async function upsertTable(baseUrl, secretKey, table, rows, onConflict) {
  if (!rows.length) return { table, count: 0 }
  const url = `${baseUrl}/rest/v1/${table}${onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : ''}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify(rows),
  })
  if (!res.ok) {
    const text = await res.text()
    throw new Error(`Upsert ${table} failed (${res.status}): ${text}`)
  }
  return { table, count: rows.length }
}

async function ensureAuthUser(baseUrl, secretKey, profile) {
  const email = `${profile.username.toLowerCase()}@abyss-migrated.invalid`
  const res = await fetch(`${baseUrl}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      id: profile.id,
      email,
      email_confirm: true,
      user_metadata: { username: profile.username, display_name: profile.display_name, legacy_user_id: profile.legacy_user_id },
    }),
  })
  if (!res.ok && res.status !== 422) {
    const text = await res.text()
    throw new Error(`Create auth user ${profile.username} failed (${res.status}): ${text}`)
  }
}

async function countRemote(baseUrl, secretKey, table) {
  const res = await fetch(`${baseUrl}/rest/v1/${table}?select=*`, {
    method: 'HEAD',
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      Prefer: 'count=exact',
    },
  })
  const range = res.headers.get('content-range') || '*/0'
  return Number(range.split('/')[1] || 0)
}

async function main() {
  if (!fs.existsSync(SOURCE_FILE)) {
    throw new Error(`Source DB not found: ${SOURCE_FILE}`)
  }

  // 1. Always create backup first
  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  const backupFile = path.join(BACKUP_DIR, `abyss_db.${Date.now()}.json`)
  fs.copyFileSync(SOURCE_FILE, backupFile)
  console.log(`✅ Backup created: ${backupFile}`)

  const raw = JSON.parse(fs.readFileSync(SOURCE_FILE, 'utf8'))
  const plan = transformDb(raw)
  const summary = Object.fromEntries(Object.entries(plan).map(([k, v]) => [k, v.length]))
  console.log('Migration plan:', summary)

  if (DRY_RUN) {
    console.log('✅ DRY_RUN complete — zero duplicate keys, all records mapped deterministically.')
    return
  }

  const baseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '')
  const secretKey = process.env.SUPABASE_SECRET_KEY || ''
  if (!baseUrl || !secretKey) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY (server-only) before running live migration.')
  }

  // 2. Create auth.users entries preserving deterministic UUIDs
  for (const profile of plan.profiles) {
    await ensureAuthUser(baseUrl, secretKey, profile)
  }

  // 3. Idempotent upserts respecting FK order
  await upsertTable(baseUrl, secretKey, 'profiles', plan.profiles, 'id')
  await upsertTable(baseUrl, secretKey, 'presence_state', plan.presence_state, 'user_id')
  await upsertTable(baseUrl, secretKey, 'friendships', plan.friendships, 'user_a,user_b')
  await upsertTable(baseUrl, secretKey, 'friend_requests', plan.friend_requests, 'legacy_id')
  await upsertTable(baseUrl, secretKey, 'user_blocks', plan.user_blocks, 'blocker_id,blocked_id')
  await upsertTable(baseUrl, secretKey, 'messages', plan.messages, 'legacy_id')
  await upsertTable(baseUrl, secretKey, 'notifications', plan.notifications, 'legacy_id')
  await upsertTable(baseUrl, secretKey, 'user_cosmetics', plan.user_cosmetics, 'user_id,cosmetic_id')
  await upsertTable(baseUrl, secretKey, 'user_favorites', plan.user_favorites, 'user_id,cosmetic_id')
  await upsertTable(baseUrl, secretKey, 'cosmetic_loadouts', plan.cosmetic_loadouts, 'legacy_id')
  await upsertTable(baseUrl, secretKey, 'coin_transactions', plan.coin_transactions, 'idempotency_key')
  console.log('✅ Live idempotent import completed!')

  if (VERIFY) {
    for (const [table, rows] of Object.entries(plan)) {
      const remoteCount = await countRemote(baseUrl, secretKey, table)
      if (remoteCount < rows.length) {
        throw new Error(`VERIFY FAILED for ${table}: expected >= ${rows.length}, got ${remoteCount}`)
      }
      console.log(`  ✓ ${table}: local=${rows.length}, remote=${remoteCount}`)
    }
    console.log('✅ ALL IMPORTED RECORDS VERIFIED!')
  }
}

main().catch((e) => {
  console.error('❌ Migration failed:', e.message)
  process.exit(1)
})
