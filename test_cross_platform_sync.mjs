// Automated End-to-End Cross-Platform Synchronization Test Suite
// Simulates Desktop (PC) + Android (Mobile) clients connected simultaneously
// over real HTTP REST + real RFC-6455 WebSockets to the central Abyss Backend.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const TEST_PORT = 18787
const BASE = `http://127.0.0.1:${TEST_PORT}`
const WS_BASE = `ws://127.0.0.1:${TEST_PORT}/ws`
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'abyss-sync-test-'))

async function api(route, method = 'GET', body = null, token = null) {
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  return { status: res.status, data: json }
}

function connectWs(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(token)}`)
    const events = []
    ws.addEventListener('open', () => resolve({ ws, events }))
    ws.addEventListener('message', (ev) => {
      try { events.push(JSON.parse(ev.data)) } catch {}
    })
    ws.addEventListener('error', reject)
  })
}

async function waitForEvent(client, eventName, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const hit = client.events.find((e) => e.event === eventName)
    if (hit) return hit
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for WS event "${eventName}". Got: ${client.events.map((e) => e.event).join(', ')}`)
}

async function main() {
  const serverProc = spawn('node', ['server.mjs'], {
    cwd: path.dirname(new URL(import.meta.url).pathname),
    env: { ...process.env, ABYSS_PORT: String(TEST_PORT), ABYSS_DATA_DIR: TMP_DATA },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    // Wait for server health
    let ready = false
    for (let i = 0; i < 40; i++) {
      try {
        const h = await api('/health')
        if (h.status === 200 && h.data.ok) { ready = true; break }
      } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(ready, 'Abyss backend failed to start')
    console.log('✅ Server booted cleanly on', BASE)

    // Register PC user (AbhayPC) & Android user (AbhayMobile)
    const pcReg = await api('/api/v1/auth/register', 'POST', { username: 'AbhayPC', password: 'secret', displayName: 'Abhay PC' })
    const mobReg = await api('/api/v1/auth/register', 'POST', { username: 'AbhayMobile', password: 'secret', displayName: 'Abhay Mobile' })
    assert.equal(pcReg.status, 201)
    assert.equal(mobReg.status, 201)
    assert.match(pcReg.data.user.abyssId, /^ABY-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    assert.match(mobReg.data.user.abyssId, /^ABY-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    const pcToken = pcReg.data.token
    const mobToken = mobReg.data.token
    const pcUser = pcReg.data.user
    const mobUser = mobReg.data.user

    // Connect both WebSockets simultaneously
    const pcWs = await connectWs(pcToken)
    const mobWs = await connectWs(mobToken)
    await waitForEvent(pcWs, 'ready')
    await waitForEvent(mobWs, 'ready')
    console.log('✅ Dual real-time WebSockets connected (PC + Android)')

    // TEST 1: PC searches by Abyss ID & sends friend request -> Android receives it live
    const searchRes = await api(`/api/v1/friends/search?q=${encodeURIComponent(mobUser.abyssId)}`, 'GET', null, pcToken)
    assert.equal(searchRes.data.results.length, 1)
    assert.equal(searchRes.data.results[0].username, 'AbhayMobile')

    const reqRes = await api('/api/v1/friends/request', 'POST', { abyssId: mobUser.abyssId }, pcToken)
    assert.equal(reqRes.status, 201)
    const wsReq = await waitForEvent(mobWs, 'friend:request')
    assert.equal(wsReq.data.from.username, 'AbhayPC')
    console.log('✅ TEST 1 PASSED: PC sends friend request → Android receives it live over WS')

    // TEST 2: Android accepts request -> PC displays friendship live (and via /v2/ millida compat!)
    const acceptRes = await api('/api/v1/friends/accept', 'POST', { requestId: reqRes.data.request.id }, mobToken)
    assert.equal(acceptRes.status, 200)
    const wsAcc = await waitForEvent(pcWs, 'friend:accepted')
    assert.equal(wsAcc.data.friend.username, 'AbhayMobile')
    const pcFriendsCompat = await api('/v2/friends', 'GET', null, pcToken)
    assert.equal(pcFriendsCompat.data.friends.length, 1)
    console.log('✅ TEST 2 PASSED: Android accepts request → PC displays friendship live (+ /v2/ compat)')

    // TEST 3: PC sends message -> Android receives it live + unread count + read receipt
    const msgRes = await api(`/api/v1/messages/${mobUser.id}`, 'POST', { body: 'Hey from PC! 🔥', emoji: '🔥' }, pcToken)
    assert.equal(msgRes.status, 201)
    const wsMsg = await waitForEvent(mobWs, 'message:new')
    assert.equal(wsMsg.data.message.body, 'Hey from PC! 🔥')

    const mobFriends = await api('/api/v1/friends', 'GET', null, mobToken)
    assert.equal(mobFriends.data.friends[0].unreadCount, 1)

    const readRes = await api(`/api/v1/messages/${pcUser.id}/read`, 'POST', {}, mobToken)
    assert.equal(readRes.status, 200)
    await waitForEvent(pcWs, 'message:read')
    console.log('✅ TEST 3 PASSED: PC sends message → Android receives live + unread=1 + read receipt synced to PC')

    // TEST 4: Android buys & equips Dragon Wings -> PC displays equipped status live + in-game endpoint updates
    const buyMob = await api('/api/v1/cosmetics/buy', 'POST', { cosmeticId: 'wings_dragon_abyss' }, mobToken)
    assert.equal(buyMob.status, 200)
    assert.equal(buyMob.data.coins, 550) // 1000 - 450

    const eqMob = await api('/api/v1/cosmetics/equip', 'POST', { slot: 'wings', cosmeticId: 'wings_dragon_abyss' }, mobToken)
    assert.equal(eqMob.status, 200)
    const wsPres = await waitForEvent(pcWs, 'presence:update')
    assert.equal(wsPres.data.equipped.wings, 'wings_dragon_abyss')

    const ingame = await api(`/api/v1/cosmetics/ingame/${encodeURIComponent(mobUser.abyssId)}`)
    assert.equal(ingame.status, 200)
    assert.equal(ingame.data.equipped.wings, 'wings_dragon_abyss')
    console.log('✅ TEST 4 PASSED: Android equips cosmetic → PC displays equipped live + companion mod API updated')

    // TEST 5: PC gifts Cosmic Nebula Cape -> Android inventory & notification update live
    const giftRes = await api('/api/v1/cosmetics/gift', 'POST', {
      recipientUserId: mobUser.id,
      cosmeticId: 'cape_cosmic_nebula',
      message: 'Enjoy the cape!',
    }, pcToken)
    assert.equal(giftRes.status, 200)
    assert.equal(giftRes.data.coins, 750) // 1000 - 250
    const wsGift = await waitForEvent(mobWs, 'cosmetics:gifted')
    assert.equal(wsGift.data.item.id, 'cape_cosmic_nebula')
    assert.ok(wsGift.data.ownedCosmetics.includes('cape_cosmic_nebula'))
    console.log('✅ TEST 5 PASSED: PC gifts cosmetic → Android inventory & notification updated live')

    // TEST 6: Privacy hides server IP when showServer=false
    await api('/api/v1/presence', 'POST', { status: 'in_game', serverIp: 'play.example.net', mcVersion: '1.21.4' }, mobToken)
    await api('/api/v1/me/privacy', 'PUT', { showServer: false }, mobToken)
    const pcFriendsAfterPrivacy = await api('/api/v1/friends', 'GET', null, pcToken)
    assert.equal(pcFriendsAfterPrivacy.data.friends[0].inGame, true)
    assert.equal(pcFriendsAfterPrivacy.data.friends[0].serverIp, null)
    console.log('✅ TEST 6 PASSED: Privacy settings enforced (inGame=true, serverIp hidden)')

    // TEST 7: Logout & re-login preserves ALL data (coins, friends, messages, inventory, equipped)
    await api('/api/v1/auth/logout', 'POST', {}, mobToken)
    const revokedCheck = await api('/api/v1/me', 'GET', null, mobToken)
    assert.equal(revokedCheck.status, 401)
    const relogin = await api('/api/v1/auth/login', 'POST', { username: 'AbhayMobile', password: 'secret' })
    assert.equal(relogin.status, 200)
    assert.equal(relogin.data.user.coins, 550)
    assert.equal(relogin.data.user.equipped.wings, 'wings_dragon_abyss')
    assert.ok(relogin.data.user.ownedCosmetics.includes('cape_cosmic_nebula'))
    const hist = await api(`/api/v1/messages/${pcUser.id}`, 'GET', null, relogin.data.token)
    assert.equal(hist.data.messages.length, 1)
    console.log('✅ TEST 7 PASSED: Logout/login preserves coins, friends, messages, inventory & equipped cosmetics')

    pcWs.ws.close()
    mobWs.ws.close()
    console.log('\n🎉 ALL 7/7 CROSS-PLATFORM SYNCHRONIZATION TESTS PASSED!')
  } finally {
    serverProc.kill('SIGTERM')
    fs.rmSync(TMP_DATA, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('❌ TEST FAILED:', err)
  process.exit(1)
})
