/*
 * Abyss Launcher — Central Cross-Platform Backend (REST + RFC-6455 WebSocket)
 * Zero external npm dependencies (Node.js 20+ built-ins only).
 * Serves BOTH Desktop (Tauri 2 + React 19 + Rust) & Android (Kotlin + Jetpack Compose)
 * plus read-only public endpoint for the Minecraft companion mod.
 *
 * Created by Abhay (@Abhayni) — License: GPL-3.0
 */

import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COSMETICS_CATALOG, COSMETIC_CATEGORIES, RARITIES, STARTER_COINS, STARTER_OWNED_IDS } from './catalog.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.ABYSS_PORT || 8787)
const HOST = process.env.ABYSS_HOST || '0.0.0.0'
const DATA_DIR = process.env.ABYSS_DATA_DIR || path.join(__dirname, 'data')
const DB_FILE = path.join(DATA_DIR, 'abyss_db.json')
const TOKEN_SECRET = process.env.ABYSS_TOKEN_SECRET || 'abyss-dev-secret-change-in-production'

fs.mkdirSync(DATA_DIR, { recursive: true })

// ============ Persistent Atomic Store ============
function createEmptyDb() {
  return {
    users: {},         // userId -> user record
    sessions: {},      // tokenHash -> userId
    friendships: [],   // [{ a, b, since }] (a < b)
    requests: [],      // [{ id, fromId, toId, status, createdAt }]
    blocks: [],        // [{ blockerId, blockedId, createdAt }]
    messages: [],      // [{ id, fromId, toId, body, emoji, createdAt, readAt }]
    notifications: [], // [{ id, userId, type, title, body, data, read, createdAt }]
  }
}

let db = createEmptyDb()
if (fs.existsSync(DB_FILE)) {
  try {
    db = { ...createEmptyDb(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }
  } catch (e) {
    console.error('[abyss-backend] Failed to read DB, starting fresh:', e.message)
  }
}

function saveDb() {
  const tmp = `${DB_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2))
  fs.renameSync(tmp, DB_FILE)
}

// ============ Crypto & Auth Helpers ============
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(password, stored) {
  const [salt, key] = String(stored || '').split(':')
  if (!salt || !key) return false
  const derived = crypto.scryptSync(String(password), salt, 32)
  return crypto.timingSafeEqual(derived, Buffer.from(key, 'hex'))
}

function hashToken(token) {
  return crypto.createHmac('sha256', TOKEN_SECRET).update(token).digest('hex')
}

function generateAbyssId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const pick = (n) => Array.from(crypto.randomBytes(n), (b) => chars[b % chars.length]).join('')
  return `ABY-${pick(4)}-${pick(4)}`
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`
}

function isBlockedBetween(u1, u2) {
  return db.blocks.some((b) => (b.blockerId === u1 && b.blockedId === u2) || (b.blockerId === u2 && b.blockedId === u1))
}

function areFriends(u1, u2) {
  const [a, b] = u1 < u2 ? [u1, u2] : [u2, u1]
  return db.friendships.some((f) => f.a === a && f.b === b)
}

function sanitizeUser(u, viewerId = null) {
  const isSelf = viewerId === u.id
  const privacy = u.privacy || { showOnline: true, showServer: true, allowFriendRequests: true, allowDms: true, allowGifts: true }
  const wsOnline = activeSockets.has(u.id)
  const visibleOnline = isSelf || (privacy.showOnline && wsOnline)
  const rawStatus = wsOnline ? (u.presence?.status || 'online') : 'offline'
  const status = visibleOnline ? rawStatus : 'offline'
  const serverIp = (isSelf || (visibleOnline && privacy.showServer && status === 'in_game'))
    ? (u.presence?.serverIp || null)
    : null
  return {
    id: u.id,
    abyssId: u.abyssId,
    username: u.username,
    displayName: u.displayName || u.username,
    mcUuid: u.mcUuid || null,
    status,
    online: visibleOnline && status !== 'offline',
    inGame: visibleOnline && status === 'in_game',
    serverIp,
    mcVersion: visibleOnline ? (u.presence?.mcVersion || null) : null,
    lastActive: u.lastActive || u.createdAt,
    equipped: u.equipped || {},
    ...(isSelf ? {
      coins: u.coins ?? STARTER_COINS,
      ownedCosmetics: u.ownedCosmetics || [],
      favorites: u.favorites || [],
      loadouts: u.loadouts || [],
      privacy,
    } : {}),
  }
}

function resolveUserByRef(ref) {
  if (!ref) return null
  const r = String(ref).trim().toLowerCase()
  return Object.values(db.users).find(
    (u) => u.id.toLowerCase() === r || u.abyssId.toLowerCase() === r || u.username.toLowerCase() === r
  ) || null
}

function getAuthUser(req) {
  const auth = req.headers.authorization || ''
  const match = auth.match(/^Bearer\s+(.+)$/i)
  if (!match) return null
  const tokenHash = hashToken(match[1].trim())
  const userId = db.sessions[tokenHash]
  if (!userId) return null
  return db.users[userId] || null
}

function pushNotification(userId, type, title, body, data = {}) {
  const note = { id: newId('ntf'), userId, type, title, body, data, read: false, createdAt: Date.now() }
  db.notifications.push(note)
  if (db.notifications.length > 5000) db.notifications = db.notifications.slice(-4000)
  emitToUser(userId, 'notification:new', note)
  return note
}

function getFriendIds(userId) {
  const out = []
  for (const f of db.friendships) {
    if (f.a === userId) out.push(f.b)
    else if (f.b === userId) out.push(f.a)
  }
  return out
}

function broadcastPresence(user) {
  const friends = getFriendIds(user.id)
  for (const fid of friends) {
    if (!isBlockedBetween(user.id, fid)) {
      emitToUser(fid, 'presence:update', sanitizeUser(user, fid))
    }
  }
}

// ============ Minimal RFC-6455 WebSocket Hub ============
const activeSockets = new Map() // userId -> Set<net.Socket>

function encodeWsText(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function emitToUser(userId, event, data) {
  const set = activeSockets.get(userId)
  if (!set || set.size === 0) return
  const frame = encodeWsText({ event, data, ts: Date.now() })
  for (const sock of set) {
    if (!sock.destroyed) {
      try { sock.write(frame) } catch {}
    }
  }
}

function decodeWsFrames(buffer, onMessage) {
  let offset = 0
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset] & 0x0f
    const masked = (buffer[offset + 1] & 0x80) !== 0
    let payloadLen = buffer[offset + 1] & 0x7f
    let headerLen = 2
    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break
      payloadLen = buffer.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2))
      headerLen = 10
    }
    const maskLen = masked ? 4 : 0
    if (offset + headerLen + maskLen + payloadLen > buffer.length) break
    let payload = buffer.subarray(offset + headerLen + maskLen, offset + headerLen + maskLen + payloadLen)
    if (masked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4)
      const unmasked = Buffer.alloc(payloadLen)
      for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i % 4]
      payload = unmasked
    }
    offset += headerLen + maskLen + payloadLen
    if (opcode === 0x8) return { close: true, rest: Buffer.alloc(0) }
    if (opcode === 0x1) onMessage(payload.toString('utf8'))
  }
  return { close: false, rest: buffer.subarray(offset) }
}

// ============ HTTP Helpers ============
function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  })
  res.end(body)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 2_000_000) {
        req.destroy()
        reject(new Error('Body too large'))
      }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('Invalid JSON')) }
    })
    req.on('error', reject)
  })
}

function buildFriendsPayload(meId) {
  return getFriendIds(meId)
    .filter((fid) => !isBlockedBetween(meId, fid) && db.users[fid])
    .map((fid) => {
      const f = db.users[fid]
      const unreadCount = db.messages.filter((m) => m.fromId === fid && m.toId === meId && !m.readAt).length
      const lastMsg = [...db.messages]
        .reverse()
        .find((m) => (m.fromId === fid && m.toId === meId) || (m.fromId === meId && m.toId === fid))
      return {
        ...sanitizeUser(f, meId),
        unreadCount,
        lastMessage: lastMsg || null,
      }
    })
}

// ============ Request Router ============
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return sendJson(res, 204, {})
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  // Normalize millida `/v2/*` compatibility aliases to `/api/v1/*`
  let p = url.pathname
  if (p.startsWith('/v2/')) p = '/api/v1/' + p.slice(4)

  try {
    // Health
    if (p === '/health' || p === '/api/v1/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'abyss-backend',
        version: '1.0.0',
        users: Object.keys(db.users).length,
        connectedSockets: activeSockets.size,
        categories: COSMETIC_CATEGORIES,
        rarities: RARITIES,
      })
    }

    // ---- Auth ----
    if (p === '/api/v1/auth/register' && req.method === 'POST') {
      const body = await readJson(req)
      const username = String(body.username || '').trim()
      const password = String(body.password || '')
      if (username.length < 3 || username.length > 24 || !/^[a-zA-Z0-9_]+$/.test(username)) {
        return sendJson(res, 400, { error: 'Username must be 3-24 letters, numbers, or underscore' })
      }
      if (password.length < 4) {
        return sendJson(res, 400, { error: 'Password must be at least 4 characters' })
      }
      if (Object.values(db.users).some((u) => u.username.toLowerCase() === username.toLowerCase())) {
        return sendJson(res, 409, { error: 'Username already taken' })
      }
      const id = newId('usr')
      const user = {
        id,
        abyssId: generateAbyssId(),
        username,
        displayName: String(body.displayName || username).slice(0, 32),
        mcUuid: body.mcUuid || null,
        passwordHash: hashPassword(password),
        coins: STARTER_COINS,
        ownedCosmetics: [...STARTER_OWNED_IDS],
        equipped: { cape: 'cape_abyss_void', emote: 'emote_cosmic_wave' },
        favorites: ['cape_abyss_void'],
        loadouts: [{ id: newId('ldo'), name: 'Default Void', equipped: { cape: 'cape_abyss_void', emote: 'emote_cosmic_wave' } }],
        privacy: { showOnline: true, showServer: true, allowFriendRequests: true, allowDms: true, allowGifts: true },
        presence: { status: 'online', serverIp: null, mcVersion: null },
        createdAt: Date.now(),
        lastActive: Date.now(),
      }
      db.users[id] = user
      const token = crypto.randomBytes(32).toString('hex')
      db.sessions[hashToken(token)] = id
      saveDb()
      return sendJson(res, 201, { token, user: sanitizeUser(user, id) })
    }

    if (p === '/api/v1/auth/login' && req.method === 'POST') {
      const body = await readJson(req)
      const user = resolveUserByRef(body.username || body.abyssId)
      if (!user || !verifyPassword(body.password || '', user.passwordHash)) {
        return sendJson(res, 401, { error: 'Invalid username/Abyss ID or password' })
      }
      user.lastActive = Date.now()
      const token = crypto.randomBytes(32).toString('hex')
      db.sessions[hashToken(token)] = user.id
      saveDb()
      return sendJson(res, 200, { token, user: sanitizeUser(user, user.id) })
    }

    if (p === '/api/v1/auth/logout' && req.method === 'POST') {
      const auth = req.headers.authorization || ''
      const m = auth.match(/^Bearer\s+(.+)$/i)
      if (m) {
        delete db.sessions[hashToken(m[1].trim())]
        saveDb()
      }
      return sendJson(res, 200, { ok: true })
    }

    // ---- Public Cosmetics Catalog & Companion Mod Read Endpoint ----
    if (p === '/api/v1/cosmetics/catalog' && req.method === 'GET') {
      return sendJson(res, 200, { items: COSMETICS_CATALOG, categories: COSMETIC_CATEGORIES, rarities: RARITIES })
    }

    if (p.startsWith('/api/v1/cosmetics/ingame/') && req.method === 'GET') {
      const ref = decodeURIComponent(p.slice('/api/v1/cosmetics/ingame/'.length))
      const target = resolveUserByRef(ref)
      if (!target) return sendJson(res, 404, { error: 'Player not found' })
      const items = Object.entries(target.equipped || {})
        .filter(([, id]) => Boolean(id))
        .map(([slot, id]) => COSMETICS_CATALOG.find((c) => c.id === id))
        .filter(Boolean)
        .map((c) => ({
          id: c.id,
          name: c.name,
          slot: c.slot,
          category: c.category,
          rarity: c.rarity,
          colors: c.colors,
          animated: c.animated,
          inGameSupported: c.inGameSupported,
        }))
      return sendJson(res, 200, {
        abyssId: target.abyssId,
        username: target.username,
        equipped: target.equipped || {},
        items,
        multiplayerSyncNote: 'Visible to other players running AbyssWardrobeMod connected to this same Abyss backend.',
      })
    }

    // ---- Protected Routes Below ----
    const me = getAuthUser(req)
    if (!me) return sendJson(res, 401, { error: 'Unauthorized — please sign in with your Abyss account' })

    if (p === '/api/v1/me' && req.method === 'GET') {
      return sendJson(res, 200, { user: sanitizeUser(me, me.id) })
    }

    if (p === '/api/v1/me/privacy' && req.method === 'PUT') {
      const body = await readJson(req)
      me.privacy = {
        showOnline: body.showOnline ?? me.privacy.showOnline,
        showServer: body.showServer ?? me.privacy.showServer,
        allowFriendRequests: body.allowFriendRequests ?? me.privacy.allowFriendRequests,
        allowDms: body.allowDms ?? me.privacy.allowDms,
        allowGifts: body.allowGifts ?? me.privacy.allowGifts,
      }
      saveDb()
      broadcastPresence(me)
      return sendJson(res, 200, { privacy: me.privacy })
    }

    if (p === '/api/v1/presence' && req.method === 'POST') {
      const body = await readJson(req)
      const status = ['online', 'in_game', 'offline'].includes(body.status) ? body.status : 'online'
      me.presence = {
        status,
        serverIp: status === 'in_game' ? (body.serverIp || null) : null,
        mcVersion: status === 'in_game' ? (body.mcVersion || null) : null,
      }
      me.lastActive = Date.now()
      saveDb()
      broadcastPresence(me)
      return sendJson(res, 200, { ok: true, presence: me.presence })
    }

    // ---- Friends ----
    if (p === '/api/v1/friends' && req.method === 'GET') {
      return sendJson(res, 200, { friends: buildFriendsPayload(me.id) })
    }

    if (p === '/api/v1/friends/requests' && req.method === 'GET') {
      const incoming = db.requests
        .filter((r) => r.toId === me.id && r.status === 'pending' && db.users[r.fromId])
        .map((r) => ({ id: r.id, from: sanitizeUser(db.users[r.fromId], me.id), createdAt: r.createdAt }))
      const outgoing = db.requests
        .filter((r) => r.fromId === me.id && r.status === 'pending' && db.users[r.toId])
        .map((r) => ({ id: r.id, to: sanitizeUser(db.users[r.toId], me.id), createdAt: r.createdAt }))
      return sendJson(res, 200, { incoming, outgoing })
    }

    if (p === '/api/v1/friends/search' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
      if (q.length < 2) return sendJson(res, 200, { results: [] })
      const results = Object.values(db.users)
        .filter((u) => u.id !== me.id && !isBlockedBetween(me.id, u.id))
        .filter((u) => u.username.toLowerCase().includes(q) || u.abyssId.toLowerCase().includes(q))
        .slice(0, 20)
        .map((u) => ({
          ...sanitizeUser(u, me.id),
          isFriend: areFriends(me.id, u.id),
          pendingOut: db.requests.some((r) => r.fromId === me.id && r.toId === u.id && r.status === 'pending'),
          pendingIn: db.requests.some((r) => r.fromId === u.id && r.toId === me.id && r.status === 'pending'),
        }))
      return sendJson(res, 200, { results })
    }

    if (p === '/api/v1/friends/request' && req.method === 'POST') {
      const body = await readJson(req)
      const target = resolveUserByRef(body.targetUserId || body.abyssId || body.username || body.nickname)
      if (!target) return sendJson(res, 404, { error: 'Player not found' })
      if (target.id === me.id) return sendJson(res, 400, { error: 'Cannot add yourself' })
      if (isBlockedBetween(me.id, target.id)) return sendJson(res, 403, { error: 'User is blocked' })
      if (target.privacy && !target.privacy.allowFriendRequests) return sendJson(res, 403, { error: 'Player has disabled friend requests' })
      if (areFriends(me.id, target.id)) return sendJson(res, 409, { error: 'Already friends' })
      const existing = db.requests.find((r) => r.status === 'pending' && r.fromId === me.id && r.toId === target.id)
      if (existing) return sendJson(res, 200, { request: existing, duplicate: true })

      const request = { id: newId('frq'), fromId: me.id, toId: target.id, status: 'pending', createdAt: Date.now() }
      db.requests.push(request)
      saveDb()
      const payload = { id: request.id, from: sanitizeUser(me, target.id), to: sanitizeUser(target, me.id), createdAt: request.createdAt }
      emitToUser(target.id, 'friend:request', payload)
      pushNotification(target.id, 'friend_request', 'New Friend Request', `${me.username} (${me.abyssId}) sent you a friend request!`, { requestId: request.id })
      return sendJson(res, 201, { request: payload })
    }

    if (p === '/api/v1/friends/accept' && req.method === 'POST') {
      const body = await readJson(req)
      const reqId = body.requestId || body.id
      const fr = db.requests.find((r) => r.id === reqId && r.toId === me.id && r.status === 'pending')
      if (!fr) return sendJson(res, 404, { error: 'Friend request not found' })
      fr.status = 'accepted'
      const [a, b] = fr.fromId < fr.toId ? [fr.fromId, fr.toId] : [fr.toId, fr.fromId]
      if (!db.friendships.some((f) => f.a === a && f.b === b)) {
        db.friendships.push({ a, b, since: Date.now() })
      }
      saveDb()
      const sender = db.users[fr.fromId]
      if (sender) {
        emitToUser(sender.id, 'friend:accepted', { friend: sanitizeUser(me, sender.id) })
        pushNotification(sender.id, 'friend_accepted', 'Friend Request Accepted', `${me.username} accepted your friend request!`)
      }
      emitToUser(me.id, 'friend:accepted', { friend: sender ? sanitizeUser(sender, me.id) : null })
      return sendJson(res, 200, { ok: true, friend: sender ? sanitizeUser(sender, me.id) : null })
    }

    if ((p === '/api/v1/friends/reject' || p === '/api/v1/friends/decline') && req.method === 'POST') {
      const body = await readJson(req)
      const reqId = body.requestId || body.id
      const fr = db.requests.find((r) => r.id === reqId && r.toId === me.id && r.status === 'pending')
      if (!fr) return sendJson(res, 404, { error: 'Friend request not found' })
      fr.status = 'rejected'
      saveDb()
      return sendJson(res, 200, { ok: true })
    }

    if (p === '/api/v1/friends/cancel' && req.method === 'POST') {
      const body = await readJson(req)
      const reqId = body.requestId || body.id
      const fr = db.requests.find((r) => r.id === reqId && r.fromId === me.id && r.status === 'pending')
      if (!fr) return sendJson(res, 404, { error: 'Friend request not found' })
      fr.status = 'canceled'
      saveDb()
      return sendJson(res, 200, { ok: true })
    }

    if (p === '/api/v1/friends/remove' && req.method === 'POST') {
      const body = await readJson(req)
      const uid = body.userId
      const [a, b] = me.id < uid ? [me.id, uid] : [uid, me.id]
      db.friendships = db.friendships.filter((f) => !(f.a === a && f.b === b))
      saveDb()
      emitToUser(uid, 'friend:removed', { userId: me.id })
      return sendJson(res, 200, { ok: true })
    }

    if (p === '/api/v1/friends/block' && req.method === 'POST') {
      const body = await readJson(req)
      const uid = body.userId
      if (!uid || uid === me.id) return sendJson(res, 400, { error: 'Invalid userId' })
      const [a, b] = me.id < uid ? [me.id, uid] : [uid, me.id]
      db.friendships = db.friendships.filter((f) => !(f.a === a && f.b === b))
      db.requests = db.requests.filter((r) => !((r.fromId === me.id && r.toId === uid) || (r.fromId === uid && r.toId === me.id)))
      if (!db.blocks.some((bl) => bl.blockerId === me.id && bl.blockedId === uid)) {
        db.blocks.push({ blockerId: me.id, blockedId: uid, createdAt: Date.now() })
      }
      saveDb()
      return sendJson(res, 200, { ok: true })
    }

    if ((p === '/api/v1/friends/blocked' || p === '/api/v1/core/blocks') && req.method === 'GET') {
      const items = db.blocks
        .filter((b) => b.blockerId === me.id)
        .map((b) => ({ blockedId: b.blockedId, user: db.users[b.blockedId] ? sanitizeUser(db.users[b.blockedId], me.id) : null }))
      return sendJson(res, 200, { items })
    }

    if ((p.startsWith('/api/v1/friends/block/') || p.startsWith('/api/v1/core/blocks/')) && req.method === 'DELETE') {
      const uid = decodeURIComponent(p.split('/').pop())
      db.blocks = db.blocks.filter((b) => !(b.blockerId === me.id && b.blockedId === uid))
      saveDb()
      return sendJson(res, 200, { ok: true })
    }

    // ---- Messages & Read Receipts ----
    if (p.startsWith('/api/v1/messages/') && req.method === 'GET') {
      const peerId = decodeURIComponent(p.slice('/api/v1/messages/'.length))
      const msgs = db.messages.filter(
        (m) => (m.fromId === me.id && m.toId === peerId) || (m.fromId === peerId && m.toId === me.id)
      )
      return sendJson(res, 200, { messages: msgs })
    }

    if (p.endsWith('/read') && p.startsWith('/api/v1/messages/') && req.method === 'POST') {
      const peerId = decodeURIComponent(p.slice('/api/v1/messages/'.length, -'/read'.length))
      const now = Date.now()
      let updated = 0
      for (const m of db.messages) {
        if (m.fromId === peerId && m.toId === me.id && !m.readAt) {
          m.readAt = now
          updated++
        }
      }
      if (updated > 0) {
        saveDb()
        emitToUser(peerId, 'message:read', { byUserId: me.id, readAt: now })
      }
      return sendJson(res, 200, { ok: true, updated })
    }

    if (p.startsWith('/api/v1/messages/') && req.method === 'POST') {
      const peerId = decodeURIComponent(p.slice('/api/v1/messages/'.length))
      const peer = db.users[peerId]
      if (!peer) return sendJson(res, 404, { error: 'Recipient not found' })
      if (isBlockedBetween(me.id, peerId)) return sendJson(res, 403, { error: 'Messaging blocked' })
      if (peer.privacy && !peer.privacy.allowDms) return sendJson(res, 403, { error: 'Recipient disabled direct messages' })
      const body = await readJson(req)
      const text = String(body.body || '').trim()
      if (!text) return sendJson(res, 400, { error: 'Message cannot be empty' })
      const msg = {
        id: newId('msg'),
        fromId: me.id,
        toId: peerId,
        body: text.slice(0, 1000),
        emoji: body.emoji || null,
        createdAt: Date.now(),
        readAt: null,
      }
      db.messages.push(msg)
      saveDb()
      emitToUser(peerId, 'message:new', { message: msg, from: sanitizeUser(me, peerId) })
      emitToUser(me.id, 'message:new', { message: msg, from: sanitizeUser(me, me.id) })
      pushNotification(peerId, 'message', me.username, text.slice(0, 80), { peerId: me.id, messageId: msg.id })
      return sendJson(res, 201, { message: msg })
    }

    // ---- Notifications ----
    if (p === '/api/v1/notifications' && req.method === 'GET') {
      const items = db.notifications.filter((n) => n.userId === me.id).slice(-50).reverse()
      return sendJson(res, 200, { notifications: items, unread: items.filter((n) => !n.read).length })
    }

    if (p === '/api/v1/notifications/read' && req.method === 'POST') {
      for (const n of db.notifications) {
        if (n.userId === me.id) n.read = true
      }
      saveDb()
      return sendJson(res, 200, { ok: true })
    }

    // ---- Cosmetics Inventory, Shop, Equip, Favorites, Loadouts & Gifting ----
    if ((p === '/api/v1/cosmetics/inventory' || p === '/api/v1/cosmetics/owned') && req.method === 'GET') {
      return sendJson(res, 200, {
        coins: me.coins ?? STARTER_COINS,
        ownedCosmetics: me.ownedCosmetics || [],
        equipped: me.equipped || {},
        favorites: me.favorites || [],
        loadouts: me.loadouts || [],
        catalog: COSMETICS_CATALOG,
      })
    }

    if (p === '/api/v1/cosmetics/worn' && req.method === 'GET') {
      return sendJson(res, 200, { equipped: me.equipped || {} })
    }

    if (p === '/api/v1/rubies/balance' && req.method === 'GET') {
      return sendJson(res, 200, { balance: me.coins ?? STARTER_COINS, currency: 'ABYSS COINS' })
    }

    if (p === '/api/v1/cosmetics/buy' && req.method === 'POST') {
      const body = await readJson(req)
      const item = COSMETICS_CATALOG.find((c) => c.id === body.cosmeticId)
      if (!item) return sendJson(res, 404, { error: 'Cosmetic not found' })
      me.ownedCosmetics = me.ownedCosmetics || []
      if (me.ownedCosmetics.includes(item.id)) {
        return sendJson(res, 200, { ok: true, alreadyOwned: true, coins: me.coins, ownedCosmetics: me.ownedCosmetics })
      }
      if ((me.coins ?? 0) < item.priceCoins) {
        return sendJson(res, 400, { error: `Not enough ABYSS COINS (need ${item.priceCoins}, have ${me.coins})` })
      }
      me.coins -= item.priceCoins
      me.ownedCosmetics.push(item.id)
      saveDb()
      emitToUser(me.id, 'cosmetics:inventory', { coins: me.coins, ownedCosmetics: me.ownedCosmetics })
      return sendJson(res, 200, { ok: true, item, coins: me.coins, ownedCosmetics: me.ownedCosmetics })
    }

    if (p === '/api/v1/cosmetics/equip' && req.method === 'POST') {
      const body = await readJson(req)
      const slot = String(body.slot || '')
      const cosmeticId = body.cosmeticId || null
      if (!slot) return sendJson(res, 400, { error: 'slot required' })
      if (cosmeticId) {
        const item = COSMETICS_CATALOG.find((c) => c.id === cosmeticId)
        if (!item) return sendJson(res, 404, { error: 'Cosmetic not found' })
        if (!(me.ownedCosmetics || []).includes(cosmeticId)) {
          return sendJson(res, 403, { error: 'You do not own this cosmetic yet' })
        }
        me.equipped = { ...(me.equipped || {}), [item.slot]: item.id }
      } else {
        const next = { ...(me.equipped || {}) }
        delete next[slot]
        me.equipped = next
      }
      saveDb()
      // Sync live to ALL of this user's connected devices (PC + Android) & friends
      emitToUser(me.id, 'cosmetics:equipped', { equipped: me.equipped })
      broadcastPresence(me)
      return sendJson(res, 200, { ok: true, equipped: me.equipped })
    }

    if (p === '/api/v1/cosmetics/favorite' && req.method === 'POST') {
      const body = await readJson(req)
      const id = String(body.cosmeticId || '')
      const favs = new Set(me.favorites || [])
      if (favs.has(id)) favs.delete(id)
      else favs.add(id)
      me.favorites = Array.from(favs)
      saveDb()
      emitToUser(me.id, 'cosmetics:favorites', { favorites: me.favorites })
      return sendJson(res, 200, { ok: true, favorites: me.favorites })
    }

    if (p === '/api/v1/cosmetics/loadouts' && req.method === 'POST') {
      const body = await readJson(req)
      me.loadouts = me.loadouts || []
      if (body.action === 'apply') {
        const ld = me.loadouts.find((l) => l.id === body.loadoutId)
        if (!ld) return sendJson(res, 404, { error: 'Loadout not found' })
        me.equipped = { ...ld.equipped }
        saveDb()
        emitToUser(me.id, 'cosmetics:equipped', { equipped: me.equipped })
        broadcastPresence(me)
        return sendJson(res, 200, { ok: true, equipped: me.equipped })
      }
      if (body.action === 'delete') {
        me.loadouts = me.loadouts.filter((l) => l.id !== body.loadoutId)
        saveDb()
        return sendJson(res, 200, { ok: true, loadouts: me.loadouts })
      }
      const name = String(body.name || 'Custom Loadout').trim().slice(0, 32)
      const ld = { id: newId('ldo'), name, equipped: { ...(me.equipped || {}) }, createdAt: Date.now() }
      me.loadouts.push(ld)
      saveDb()
      return sendJson(res, 201, { ok: true, loadout: ld, loadouts: me.loadouts })
    }

    if (p === '/api/v1/cosmetics/gift' && req.method === 'POST') {
      const body = await readJson(req)
      const recipient = resolveUserByRef(body.recipientUserId || body.abyssId || body.username)
      const item = COSMETICS_CATALOG.find((c) => c.id === body.cosmeticId)
      if (!recipient) return sendJson(res, 404, { error: 'Recipient not found' })
      if (!item) return sendJson(res, 404, { error: 'Cosmetic not found' })
      if (recipient.id === me.id) return sendJson(res, 400, { error: 'Cannot gift to yourself' })
      if (recipient.privacy && !recipient.privacy.allowGifts) return sendJson(res, 403, { error: 'Recipient disabled gifting' })
      if (isBlockedBetween(me.id, recipient.id)) return sendJson(res, 403, { error: 'User is blocked' })
      recipient.ownedCosmetics = recipient.ownedCosmetics || []
      if (recipient.ownedCosmetics.includes(item.id)) return sendJson(res, 409, { error: 'Recipient already owns this cosmetic' })
      const cost = item.priceCoins
      if ((me.coins ?? 0) < cost) return sendJson(res, 400, { error: `Not enough ABYSS COINS (need ${cost}, have ${me.coins})` })

      me.coins -= cost
      recipient.ownedCosmetics.push(item.id)
      saveDb()
      emitToUser(me.id, 'cosmetics:inventory', { coins: me.coins, ownedCosmetics: me.ownedCosmetics })
      emitToUser(recipient.id, 'cosmetics:gifted', {
        item,
        from: sanitizeUser(me, recipient.id),
        message: String(body.message || '').slice(0, 140),
        ownedCosmetics: recipient.ownedCosmetics,
      })
      pushNotification(
        recipient.id,
        'gift',
        'You received a Cosmetic Gift!',
        `${me.username} gifted you "${item.name}" (${item.rarity.toUpperCase()})!`,
        { cosmeticId: item.id, fromId: me.id }
      )
      return sendJson(res, 200, { ok: true, coins: me.coins, giftedTo: recipient.username, item })
    }

    return sendJson(res, 404, { error: `Unknown route: ${req.method} ${p}` })
  } catch (e) {
    console.error('[abyss-backend] Error:', e)
    return sendJson(res, 500, { error: e.message || 'Internal error' })
  }
})

// ============ WebSocket Upgrade Handler ============
server.on('upgrade', (req, socket) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (url.pathname !== '/ws') {
    socket.destroy()
    return
  }
  const token = url.searchParams.get('token') || ''
  const userId = db.sessions[hashToken(token)]
  const user = userId ? db.users[userId] : null
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }

  const key = req.headers['sec-websocket-key']
  const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  )

  if (!activeSockets.has(user.id)) activeSockets.set(user.id, new Set())
  activeSockets.get(user.id).add(socket)
  user.lastActive = Date.now()
  if (!user.presence) user.presence = { status: 'online', serverIp: null, mcVersion: null }
  else if (user.presence.status === 'offline') user.presence.status = 'online'
  broadcastPresence(user)

  socket.write(encodeWsText({ event: 'ready', data: { user: sanitizeUser(user, user.id) }, ts: Date.now() }))

  let pending = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk])
    const { close, rest } = decodeWsFrames(pending, (txt) => {
      try {
        const msg = JSON.parse(txt)
        if (msg.type === 'ping') socket.write(encodeWsText({ event: 'pong', ts: Date.now() }))
      } catch {}
    })
    pending = rest
    if (close) socket.end()
  })

  const cleanup = () => {
    const set = activeSockets.get(user.id)
    if (set) {
      set.delete(socket)
      if (set.size === 0) {
        activeSockets.delete(user.id)
        user.lastActive = Date.now()
        saveDb()
        broadcastPresence(user)
      }
    }
  }
  socket.on('close', cleanup)
  socket.on('error', cleanup)
})

server.listen(PORT, HOST, () => {
  console.log(`[abyss-backend] Listening on http://${HOST}:${PORT} (WebSocket: ws://${HOST}:${PORT}/ws)`)
})
