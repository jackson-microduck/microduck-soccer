import zlib from 'node:zlib'
import express from 'express'
import http from 'http'
import path from 'path'
import { fileURLToPath } from 'url'
import { WebSocketServer } from 'ws'
import {
  cleanColor,
  cleanChat,
  cleanNick,
  cleanUsername,
  hashPassword,
  randomCode,
  randomToken,
  validLogo,
  verifyPassword,
} from './auth.js'
import {
  acceptFriend,
  addMembership,
  addReport,
  clubSummary,
  createNotification,
  getNotification,
  getUserById,
  getUserByName,
  leaderboards,
  listFriends,
  listNotifications,
  listReports,
  membership,
  myClubs,
  openDatabase,
  SCHEMA,
  ownedCount,
  publicUser,
  recentNames,
  removeFriend,
  requestFriend,
  searchUsers,
  setActiveClub,
  setNotificationStatus,
} from './db.js'
import { rankFor } from '../public/shared/game.js'
import { createHub } from './hub.js'
import { openPostgres } from './pg.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const hits = new Map()

function limited(key, max, windowMs) {
  const now = Date.now()
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs)
  if (recent.length >= max) {
    hits.set(key, recent)
    return true
  }
  recent.push(now)
  hits.set(key, recent)
  return false
}

function readCookie(req, name) {
  const raw = req.headers.cookie || ''
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=')
    if (k === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

function cleanMatchCode(value) {
  const code = String(value || '').trim().toUpperCase()
  return /^MD-[A-Z0-9]{4}$/.test(code) ? code : null
}

function writeCookie(res, req, token, clear = false) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https'
  const parts = [
    `md=${clear ? '' : token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    clear ? 'Max-Age=0' : 'Max-Age=31536000',
  ]
  if (secure) parts.push('Secure')
  res.setHeader('Set-Cookie', parts.join('; '))
}

export async function start(opts = {}) {
  const db = opts.dbPath
    ? openDatabase(opts.dbPath)
    : process.env.DATABASE_URL
      ? await openPostgres(process.env.DATABASE_URL)
      : openDatabase(path.join(root, 'data', 'league.sqlite'))
  if (db.driver === 'postgres') {
    await db.exec(SCHEMA)
    await db.exec('ALTER TABLE feedback ADD COLUMN IF NOT EXISTS user_id INTEGER')
    await db.exec('ALTER TABLE feedback_replies ADD COLUMN IF NOT EXISTS user_id INTEGER')
    await db.exec('ALTER TABLE feedback ADD COLUMN IF NOT EXISTS match_code TEXT')
    await db.exec('ALTER TABLE reports ADD COLUMN IF NOT EXISTS match_code TEXT')
    await db.exec('ALTER TABLE match_recordings ADD COLUMN IF NOT EXISTS match_code TEXT')
  }
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '2mb' }))
  const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

  async function userFrom(req) {
    const token = readCookie(req, 'md')
    if (!token) return null
    const session = await db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token)
    if (!session) return null
    return await getUserById(db, session.user_id)
  }

  async function requireUser(req, res) {
    const user = await userFrom(req)
    if (!user) {
      res.status(401).json({ error: 'Log in first.' })
      return null
    }
    return user
  }

  app.get('/healthz', (_req, res) => {
    res.status(200).type('text/plain').send('ok')
  })

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, game: 'microduck-league' })
  })

  if (process.env.ALLOW_TEST_HOOKS === '1') {
    app.get('/api/test-boom', () => {
      throw new Error('Boom from the server')
    })
  }

  function routeId(value) {
    const n = Number(value)
    return Number.isInteger(n) && n > 0 ? n : null
  }

  app.post('/api/signup', route(async (req, res) => {
    const ip = req.ip || 'local'
    if (limited(`up:${ip}`, 20, 60_000)) return res.status(429).json({ error: 'Too many signups. Wait a minute.' })
    const username = cleanUsername(req.body?.username)
    const password = String(req.body?.password || '')
    if (!username) return res.status(400).json({ error: 'Usernames are 3–16 characters. Letters, numbers, underscores, and single spaces are ok.' })
    if (password.length < 4 || password.length > 72) {
      return res.status(400).json({ error: 'Use a password between 4 and 72 characters.' })
    }
    if (await getUserByName(db, username)) return res.status(409).json({ error: 'That username is taken. Try another.' })
    const now = new Date().toISOString()
    const info = await db.prepare(
      'INSERT INTO users (username, password_hash, color, created_at) VALUES (?, ?, ?, ?)',
    ).run(username, hashPassword(password), cleanColor(req.body?.color), now)
    const token = randomToken()
    await db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, Number(info.lastInsertRowid), now)
    writeCookie(res, req, token)
    res.json({ user: await publicUser(db, await getUserById(db, Number(info.lastInsertRowid))) })
  }))

  app.post('/api/login', route(async (req, res) => {
    const ip = req.ip || 'local'
    if (limited(`in:${ip}`, 30, 60_000)) return res.status(429).json({ error: 'Too many tries. Wait a minute.' })
    const username = cleanUsername(req.body?.username)
    const password = String(req.body?.password || '')
    const user = username ? await getUserByName(db, username) : null
    if (!user || !verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Username or password does not match.' })
    }
    const token = randomToken()
    await db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, user.id, new Date().toISOString())
    writeCookie(res, req, token)
    res.json({ user: await publicUser(db, user) })
  }))

  app.post('/api/logout', route(async (req, res) => {
    const token = readCookie(req, 'md')
    if (token) await db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
    writeCookie(res, req, '', true)
    res.json({ ok: true })
  }))

  app.get('/api/me', route(async (req, res) => {
    const user = await userFrom(req)
    res.json({ user: user ? await publicUser(db, user) : null })
  }))

  app.post('/api/me/username', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const username = cleanUsername(req.body?.username)
    const password = String(req.body?.password || '')
    if (!username) return res.status(400).json({ error: 'Usernames are 3–16 characters. Letters, numbers, underscores, and single spaces are ok.' })
    if (!verifyPassword(password, user.password_hash)) return res.status(401).json({ error: 'Current password does not match.' })
    const taken = await getUserByName(db, username)
    if (taken && taken.id !== user.id) return res.status(409).json({ error: 'That username is taken.' })
    await db.prepare('UPDATE users SET username = ? WHERE id = ?').run(username, user.id)
    res.json({ user: await publicUser(db, await getUserById(db, user.id)) })
  }))

  app.post('/api/me/password', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const current = String(req.body?.current || '')
    const next = String(req.body?.next || '')
    if (!verifyPassword(current, user.password_hash)) return res.status(401).json({ error: 'Current password does not match.' })
    if (next.length < 4 || next.length > 72) return res.status(400).json({ error: 'Use a password between 4 and 72 characters.' })
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id)
    const token = readCookie(req, 'md')
    await db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(user.id, token || '')
    res.json({ ok: true })
  }))

  app.get('/api/nicknames', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const rows = await db.prepare(`SELECT n.target_id AS id, u.username, n.nick
      FROM nicknames n JOIN users u ON u.id = n.target_id
      WHERE n.viewer_id = ? ORDER BY u.username COLLATE NOCASE`).all(user.id)
    res.json({ nicks: rows })
  }))

  app.post('/api/nicknames', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const nick = cleanNick(req.body?.nick)
    if (nick == null) return res.status(400).json({ error: 'Nicknames are up to 16 letters, numbers, underscores, and single spaces.' })
    const target = await getUserByName(db, cleanUsername(req.body?.username) || String(req.body?.username || ''))
    if (!target || target.is_bot) return res.status(404).json({ error: 'No player with that username.' })
    if (target.id === user.id) return res.status(400).json({ error: 'That is your own username.' })
    await db.prepare('DELETE FROM nicknames WHERE viewer_id = ? AND target_id = ?').run(user.id, target.id)
    if (nick) await db.prepare('INSERT INTO nicknames (viewer_id, target_id, nick) VALUES (?, ?, ?)').run(user.id, target.id, nick)
    const rows = await db.prepare(`SELECT n.target_id AS id, u.username, n.nick
      FROM nicknames n JOIN users u ON u.id = n.target_id
      WHERE n.viewer_id = ?`).all(user.id)
    res.json({ nicks: rows })
  }))

  app.patch('/api/me', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const color = cleanColor(req.body?.color)
    await db.prepare('UPDATE users SET color = ? WHERE id = ?').run(color, user.id)
    res.json({ user: await publicUser(db, await getUserById(db, user.id)) })
  }))

  app.get('/api/players', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const data = await searchUsers(db, req.query.q, 40)
    const edges = await db.prepare('SELECT user_id, friend_id, status FROM friend_edges WHERE user_id = ? OR friend_id = ?').all(user.id, user.id)
    const friendOf = (id) => {
      const row = edges.find((edge) => edge.user_id === id || edge.friend_id === id)
      if (!row || row.status !== 'accepted' && row.status !== 'pending') return 'none'
      if (row.status === 'accepted') return 'accepted'
      return row.user_id === user.id ? 'pending' : 'incoming'
    }
    for (const player of data.players) {
      player.online = hub.online.has(player.id)
      player.friend = friendOf(player.id)
    }
    res.json(data)
  }))

  app.get('/api/players/all', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const rows = await db.prepare('SELECT id, username, goals FROM users WHERE COALESCE(is_bot, 0) = 0').all()
    const edges = await db.prepare('SELECT user_id, friend_id, status FROM friend_edges WHERE user_id = ? OR friend_id = ?').all(user.id, user.id)
    const friendOf = (id) => {
      const row = edges.find((edge) => edge.user_id === id || edge.friend_id === id)
      if (!row || (row.status !== 'accepted' && row.status !== 'pending')) return 'none'
      if (row.status === 'accepted') return 'accepted'
      return row.user_id === user.id ? 'pending' : 'incoming'
    }
    const players = rows.map((row) => {
      const spot = hub.presence(row.id)
      return {
        id: row.id,
        username: row.username,
        goals: row.goals || 0,
        rank: rankFor(row.goals),
        online: spot.online,
        inMatch: spot.inMatch,
        friend: friendOf(row.id),
      }
    })
    players.sort((a, b) => Number(b.online) - Number(a.online) || a.username.localeCompare(b.username, undefined, { sensitivity: 'base' }))
    res.json({ players })
  }))

  app.get('/api/players/:username', route(async (req, res) => {
    if (!await requireUser(req, res)) return
    const user = await getUserByName(db, req.params.username)
    if (!user || user.is_bot) return res.status(404).json({ error: 'No player with that username.' })
    res.json({ player: await publicUser(db, user) })
  }))

  app.post('/api/clubs', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    if (await ownedCount(db, user.id) >= 8) {
      return res.status(400).json({ error: 'You can own up to 8 clubs.' })
    }
    const name = String(req.body?.name || '').trim().replace(/\s+/g, ' ')
    if (!/^[A-Za-z0-9 ]{3,24}$/.test(name)) {
      return res.status(400).json({ error: 'Club names are 3–24 letters, numbers, and spaces.' })
    }
    let code = randomCode()
    for (let i = 0; i < 6 && await db.prepare('SELECT id FROM clubs WHERE code = ?').get(code); i++) code = randomCode()
    const now = new Date().toISOString()
    const info = await db.prepare(
      'INSERT INTO clubs (name, code, owner_id, created_at) VALUES (?, ?, ?, ?)',
    ).run(name, code, user.id, now)
    const clubId = Number(info.lastInsertRowid)
    await addMembership(db, user.id, clubId, 'owner')
    await setActiveClub(db, user.id, clubId)
    await hub.refreshClub(user.id)
    res.json({ club: await clubSummary(db, clubId) })
  }))

  app.post('/api/clubs/join', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const code = String(req.body?.code || '').trim().toUpperCase()
    const club = await db.prepare('SELECT * FROM clubs WHERE code = ?').get(code)
    if (!club) return res.status(404).json({ error: 'No club uses that code.' })
    if (await membership(db, user.id, club.id)) return res.status(400).json({ error: 'You are already in that club.' })
    await addMembership(db, user.id, club.id, 'member')
    if (!user.club_id) await setActiveClub(db, user.id, club.id)
    await hub.refreshClub(user.id)
    res.json({ club: await clubSummary(db, club.id) })
  }))

  app.post('/api/clubs/active', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const clubId = Number(req.body?.id)
    if (!await membership(db, user.id, clubId)) return res.status(403).json({ error: 'You are not in that club.' })
    await setActiveClub(db, user.id, clubId)
    await hub.refreshClub(user.id)
    const lists = await myClubs(db, user.id)
    res.json({ club: await clubSummary(db, clubId), owned: lists.owned, joined: lists.joined, user: await publicUser(db, await getUserById(db, user.id)) })
  }))

  app.post('/api/clubs/leave', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const clubId = Number(req.body?.clubId) || user.club_id
    if (!clubId || !await membership(db, user.id, clubId)) {
      return res.json({ ok: true, user: await publicUser(db, await getUserById(db, user.id)) })
    }
    const club = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(clubId)
    await db.prepare('DELETE FROM memberships WHERE user_id = ? AND club_id = ?').run(user.id, clubId)
    if (club && club.owner_id === user.id) {
      const next = await db.prepare('SELECT user_id FROM memberships WHERE club_id = ? ORDER BY user_id LIMIT 1').get(clubId)
      if (next) {
        await db.prepare(`UPDATE memberships SET role = 'owner' WHERE user_id = ? AND club_id = ?`).run(next.user_id, clubId)
        await db.prepare('UPDATE clubs SET owner_id = ? WHERE id = ?').run(next.user_id, clubId)
      } else {
        await db.prepare('DELETE FROM clubs WHERE id = ?').run(clubId)
      }
    }
    if (user.club_id === clubId) {
      const next = await db.prepare('SELECT club_id FROM memberships WHERE user_id = ? ORDER BY club_id LIMIT 1').get(user.id)
      await setActiveClub(db, user.id, next ? next.club_id : null)
    }
    const lists = await myClubs(db, user.id)
    const fresh = await getUserById(db, user.id)
    await hub.refreshClub(user.id)
    res.json({
      ok: true,
      user: await publicUser(db, fresh),
      club: fresh.club_id ? await clubSummary(db, fresh.club_id) : null,
      owned: lists.owned,
      joined: lists.joined,
    })
  }))

  app.get('/api/clubs/mine', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const lists = await myClubs(db, user.id)
    const club = user.club_id ? await clubSummary(db, user.club_id) : null
    if (club?.members) for (const member of club.members) member.online = hub.online.has(member.id)
    res.json({
      club,
      owned: lists.owned,
      joined: lists.joined,
    })
  }))

  app.get('/api/leaderboards', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    res.json(await leaderboards(db, user.id))
  }))

  app.post('/api/clubs/challenge', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    if (!user.club_id) return res.status(400).json({ error: 'Pick a club you own first.' })
    const from = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(user.club_id)
    if (!from || from.owner_id !== user.id) return res.status(403).json({ error: 'Only a club owner can send a challenge.' })
    const name = String(req.body?.name || '').trim()
    const to = await db.prepare('SELECT * FROM clubs WHERE name = ? COLLATE NOCASE').get(name)
    if (!to) return res.status(404).json({ error: 'No club with that name.' })
    if (to.id === from.id) return res.status(400).json({ error: 'Pick a different club.' })
    const mode = req.body?.mode
    const minutes = Number(req.body?.minutes)
    if (!['1v1', '2v2', '3v3'].includes(mode) || ![3, 5].includes(minutes)) {
      return res.status(400).json({ error: 'Pick 1v1, 2v2, or 3v3 and a 3 or 5 minute match.' })
    }
    const goalies = mode === '3v3' && req.body?.goalies !== false && req.body?.goalies !== 0 ? 1 : 0
    const now = new Date().toISOString()
    const info = await db.prepare(
      `INSERT INTO challenges (from_club_id, to_club_id, from_user_id, mode, minutes, goalies, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(from.id, to.id, user.id, mode, minutes, goalies, 'pending', now)
    const keeper = mode === '3v3' ? (goalies ? 'with goalies' : 'with no goalies') : ''
    const note = await createNotification(db, {
      userId: to.owner_id,
      kind: 'club_challenge',
      body: `${from.name} challenged ${to.name} to ${mode} · ${minutes} min${keeper ? ` ${keeper}` : ''}.`,
      payload: {
        challengeId: Number(info.lastInsertRowid),
        fromClub: from.name,
        toClub: to.name,
        mode,
        minutes,
        goalies,
      },
    })
    hub.pushNote(to.owner_id, note)
    res.json({ ok: true })
  }))

  app.get('/api/clubs/:id', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const clubId = routeId(req.params.id)
    const club = clubId ? await clubSummary(db, clubId) : null
    if (!club) return res.status(404).json({ error: 'Club not found.' })
    if (!await membership(db, user.id, club.id)) club.code = null
    res.json({ club })
  }))

  app.post('/api/clubs/logo', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    if (!user.club_id) return res.status(400).json({ error: 'Create or join a club first.' })
    const club = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(user.club_id)
    if (!club || club.owner_id !== user.id) return res.status(403).json({ error: 'Only the club creator can change the logo.' })
    const logo = validLogo(req.body?.logo)
    if (logo === false) return res.status(400).json({ error: 'Logo must be a small PNG or JPEG.' })
    await db.prepare('UPDATE clubs SET logo = ? WHERE id = ?').run(logo, club.id)
    res.json({ club: await clubSummary(db, club.id) })
  }))

  app.post('/api/clubs/invites', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    if (!user.club_id) return res.status(400).json({ error: 'Join a club before inviting friends.' })
    const name = cleanUsername(req.body?.username)
    if (!name) return res.status(400).json({ error: 'Enter a username.' })
    const target = await getUserByName(db, name)
    if (!target || target.is_bot) return res.status(404).json({ error: 'No player with that username.' })
    if (target.id === user.id) return res.status(400).json({ error: 'You are already in your club.' })
    const club = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(user.club_id)
    if (!club || club.owner_id !== user.id) return res.status(403).json({ error: 'Only the club owner can invite.' })
    if (await membership(db, target.id, club.id)) return res.status(400).json({ error: `${target.username} is already in this club.` })
    const existing = await db.prepare(
      'SELECT id FROM club_invites WHERE club_id = ? AND invitee_id = ? AND status = ?',
    ).get(user.club_id, target.id, 'pending')
    if (existing) return res.status(400).json({ error: 'That invite is already waiting.' })
    const now = new Date().toISOString()
    await db.prepare(
      'INSERT INTO club_invites (club_id, inviter_id, invitee_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(club.id, user.id, target.id, 'pending', now)
    const note = await createNotification(db, {
      userId: target.id,
      kind: 'club_invite',
      body: `${user.username} invited you to join ${club.name}`,
      payload: { from: user.username, clubName: club.name, clubId: club.id, logo: club.logo || null },
    })
    hub.pushNote(target.id, note)
    res.json({ ok: true })
  }))

  app.post('/api/feedback', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const text = String(req.body?.text || '').trim().slice(0, 500)
    if (!text) return res.status(400).json({ error: 'Write a short note first.' })
    const matchCode = cleanMatchCode(req.body?.matchCode)
    await db.prepare('INSERT INTO feedback (username, text, created_at, user_id, match_code) VALUES (?, ?, ?, ?, ?)').run(user.username, text, new Date().toISOString(), user.id, matchCode)
    res.json({ ok: true })
  }))

  app.get('/api/feedback', route(async (req, res) => {
    const token = process.env.FEEDBACK_TOKEN
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'Forbidden.' })
    const rows = await db.prepare('SELECT id, username, text, created_at, match_code FROM feedback ORDER BY id DESC LIMIT 100').all()
    const replies = await db.prepare('SELECT id, feedback_id, username, kind, text, seen, created_at FROM feedback_replies ORDER BY id DESC LIMIT 400').all()
    res.json({ feedback: rows, replies })
  }))

  app.post('/api/feedback/reply', route(async (req, res) => {
    const token = process.env.FEEDBACK_TOKEN
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'Forbidden.' })
    const text = String(req.body?.text || '').trim().slice(0, 500)
    if (!text) return res.status(400).json({ error: 'Write a reply.' })
    let feedbackId = Number(req.body?.feedback_id) || null
    let username = String(req.body?.username || '').trim()
    if (feedbackId) {
      const row = await db.prepare('SELECT username FROM feedback WHERE id = ?').get(feedbackId)
      if (!row) return res.status(404).json({ error: 'That note is gone.' })
      username = row.username
    } else if (username) {
      const row = await db.prepare('SELECT id, username FROM feedback WHERE username = ? COLLATE NOCASE ORDER BY id DESC LIMIT 1').get(username)
      if (row) {
        feedbackId = row.id
        username = row.username
      }
    }
    if (!username) return res.status(400).json({ error: 'Pick a note or a username.' })
    const now = new Date().toISOString()
    await db.prepare(
      'INSERT INTO feedback_replies (feedback_id, username, kind, text, seen, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(feedbackId, username, 'staff', text, 0, now)
    const player = await getUserByName(db, username)
    if (player) {
      await db.prepare(`UPDATE feedback_replies SET user_id = ? WHERE username = ? AND kind = ? AND user_id IS NULL`).run(player.id, username, 'staff')
      hub.deliver(player.id, { t: 'feedback-reply', text, username })
    }
    res.json({ ok: true })
  }))

  app.get('/api/feedback/mine', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const replies = await db.prepare(
      `SELECT id, text, created_at FROM feedback_replies WHERE kind = ? AND seen = ? AND (user_id = ? OR (user_id IS NULL AND username = ?)) ORDER BY id DESC LIMIT 5`,
    ).all('staff', 0, user.id, user.username)
    res.json({ replies })
  }))

  app.post('/api/feedback/respond', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const text = String(req.body?.text || '').trim().slice(0, 80)
    if (!text) return res.status(400).json({ error: 'Pick a reply.' })
    const latest = await db.prepare(
      `SELECT feedback_id FROM feedback_replies WHERE kind = ? AND (user_id = ? OR (user_id IS NULL AND username = ?)) ORDER BY id DESC LIMIT 1`,
    ).get('staff', user.id, user.username)
    const now = new Date().toISOString()
    await db.prepare(
      'INSERT INTO feedback_replies (feedback_id, username, kind, text, seen, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(latest ? latest.feedback_id : null, user.username, 'player', text, 1, now)
    await db.prepare(`UPDATE feedback_replies SET user_id = ? WHERE username = ? AND kind = ? AND user_id IS NULL`).run(user.id, user.username, 'player')
    await db.prepare(`UPDATE feedback_replies SET seen = ? WHERE kind = ? AND seen = ? AND (user_id = ? OR (user_id IS NULL AND username = ?))`).run(1, 'staff', 0, user.id, user.username)
    res.json({ ok: true })
  }))

  app.get('/api/messages/:id', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const other = Number(req.params.id)
    if (!other) return res.status(400).json({ error: 'Pick a player.' })
    const rows = await db.prepare(`SELECT id, from_id, to_id, body, created_at FROM direct_messages
      WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?) ORDER BY id DESC LIMIT 200`).all(user.id, other, other, user.id)
    res.json({ messages: rows.reverse() })
  }))

  app.post('/api/messages', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const other = Number(req.body?.id)
    const text = String(req.body?.text || '').trim().slice(0, 200)
    if (!other || other === user.id) return res.status(400).json({ error: 'Pick another player.' })
    if (!text) return res.status(400).json({ error: 'Write a message.' })
    if (limited(`dm:${user.id}`, 20, 60_000)) return res.status(429).json({ error: 'Slow down a moment.' })
    const target = await getUserById(db, other)
    if (!target || target.is_bot) return res.status(404).json({ error: 'No player with that name.' })
    const now = new Date().toISOString()
    await db.prepare('INSERT INTO direct_messages (from_id, to_id, body, created_at) VALUES (?, ?, ?, ?)').run(user.id, other, text, now)
    hub.deliver(other, { t: 'dm', fromId: user.id, name: user.username, text, at: now })
    const rows = await db.prepare(`SELECT id, from_id, to_id, body, created_at FROM direct_messages
      WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?) ORDER BY id DESC LIMIT 200`).all(user.id, other, other, user.id)
    res.json({ messages: rows.reverse() })
  }))

  app.get('/api/notifications', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    res.json({ notifications: await listNotifications(db, user.id) })
  }))

  app.post('/api/notifications/:id/respond', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const noteId = routeId(req.params.id)
    const note = noteId ? await getNotification(db, noteId) : null
    if (!note || note.payload == null) return res.status(404).json({ error: 'Invite not found.' })
    const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').get(noteId)
    if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'Invite not found.' })
    if (row.status !== 'pending') return res.json({ notification: await getNotification(db, row.id) })
    const action = req.body?.action === 'accept' ? 'accepted' : 'declined'
    let roomCode = null
    if (action === 'accepted' && row.kind === 'club_invite') {
      const fresh = await getUserById(db, user.id)
      const payload = JSON.parse(row.payload)
      const club = await db.prepare('SELECT id FROM clubs WHERE id = ?').get(payload.clubId)
      if (!club) return res.status(400).json({ error: 'That club is gone.' })
      if (await membership(db, user.id, club.id)) return res.status(400).json({ error: 'You are already in that club.' })
      await addMembership(db, user.id, club.id, 'member')
      if (!fresh.club_id) await setActiveClub(db, user.id, club.id)
      await hub.refreshClub(user.id)
      await db.prepare(
        'UPDATE club_invites SET status = ? WHERE club_id = ? AND invitee_id = ? AND status = ?',
      ).run('accepted', club.id, user.id, 'pending')
    }
    if (row.kind === 'club_challenge') {
      const payload = JSON.parse(row.payload)
      const challenge = await db.prepare('SELECT * FROM challenges WHERE id = ?').get(payload.challengeId)
      if (!challenge || challenge.status !== 'pending') {
        return res.status(400).json({ error: 'That challenge is already settled.' })
      }
      const toClub = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(challenge.to_club_id)
      const fromClub = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(challenge.from_club_id)
      if (!toClub || toClub.owner_id !== user.id) {
        return res.status(403).json({ error: 'Only that club’s owner can answer.' })
      }
      if (action === 'declined') {
        await db.prepare('UPDATE challenges SET status = ? WHERE id = ?').run('declined', challenge.id)
        if (fromClub) {
          const note = await createNotification(db, {
            userId: fromClub.owner_id,
            kind: 'club_challenge_result',
            body: `${toClub.name} declined the match.`,
            payload: { challengeId: challenge.id, fromClub: fromClub.name, toClub: toClub.name },
          })
          hub.pushNote(fromClub.owner_id, note)
        }
      } else if (fromClub) {
        const room = await hub.openChallenge({
          fromClub,
          toClub,
          ownerId: fromClub.owner_id,
          mode: challenge.mode,
          minutes: challenge.minutes,
          goalies: challenge.goalies,
        })
        roomCode = room.code
        await db.prepare('UPDATE challenges SET status = ?, room_code = ? WHERE id = ?').run('accepted', room.code, challenge.id)
        const members = await db.prepare('SELECT user_id FROM memberships WHERE club_id = ? OR club_id = ?').all(fromClub.id, toClub.id)
        const told = new Set()
        for (const member of members) {
          if (told.has(member.user_id)) continue
          told.add(member.user_id)
          const note = await createNotification(db, {
            userId: member.user_id,
            kind: 'club_match',
            body: `${fromClub.name} vs ${toClub.name} is on. Room ${room.code}.`,
            payload: {
              roomCode: room.code,
              mode: challenge.mode,
              minutes: challenge.minutes,
              goalies: challenge.goalies,
            },
          })
          hub.pushNote(member.user_id, note)
        }
      }
    }
    if (row.kind === 'friend_request') {
      const payload = JSON.parse(row.payload)
      if (action === 'accepted') {
        if (!await acceptFriend(db, user.id, payload.fromId)) return res.status(400).json({ error: 'That friend request is gone.' })
      } else await removeFriend(db, payload.fromId, user.id)
    }
    if (action === 'declined' && row.kind === 'club_invite') {
      const payload = JSON.parse(row.payload)
      await db.prepare(
        'UPDATE club_invites SET status = ? WHERE club_id = ? AND invitee_id = ? AND status = ?',
      ).run('declined', payload.clubId, user.id, 'pending')
    }
    await setNotificationStatus(db, row.id, user.id, action)
    const freshUser = await getUserById(db, user.id)
    res.json({
      notification: await getNotification(db, row.id),
      user: await publicUser(db, freshUser),
      club: freshUser.club_id ? await clubSummary(db, freshUser.club_id) : null,
      roomCode,
    })
  }))

  app.get('/api/friends', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const friends = (await listFriends(db, user.id)).map((friend) => {
      const spot = hub.presence(friend.id)
      return { ...friend, online: spot.online, inMatch: spot.inMatch }
    })
    res.json({ friends })
  }))

  app.post('/api/friends', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const name = cleanUsername(req.body?.username)
    const target = name ? await getUserByName(db, name) : null
    if (!target || target.is_bot) return res.status(404).json({ error: 'No player with that username.' })
    if (target.id === user.id) return res.status(400).json({ error: 'That is you.' })
    const status = await requestFriend(db, user.id, target.id)
    if (status === 'accepted') return res.status(400).json({ error: 'You are already friends.' })
    if (status === 'incoming') {
      if (!await acceptFriend(db, user.id, target.id)) return res.status(400).json({ error: 'That friend request is gone.' })
      const notes = await db.prepare(`SELECT id, payload FROM notifications WHERE user_id = ? AND kind = ? AND status = ?`).all(user.id, 'friend_request', 'pending')
      for (const note of notes) {
        let payload = {}
        try { payload = JSON.parse(note.payload) } catch { payload = {} }
        if (Number(payload.fromId) === Number(target.id)) {
          await db.prepare('UPDATE notifications SET status = ? WHERE id = ?').run('accepted', note.id)
        }
      }
      return res.json({ ok: true, accepted: true })
    }
    if (status === 'pending') return res.status(400).json({ error: 'That request is already waiting.' })
    if (status === 'new') {
      const note = await createNotification(db, {
        userId: target.id,
        kind: 'friend_request',
        body: `${user.username} wants to be friends`,
        payload: { fromId: user.id, from: user.username },
      })
      hub.pushNote(target.id, note)
    }
    res.json({ ok: true })
  }))

  app.post('/api/friends/cancel', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const id = routeId(req.body?.id)
    const name = cleanUsername(req.body?.username)
    const target = id ? await getUserById(db, id) : name ? await getUserByName(db, name) : null
    if (!target) return res.status(404).json({ error: 'No player with that name.' })
    await db.prepare('DELETE FROM friend_edges WHERE user_id = ? AND friend_id = ? AND status = ?').run(user.id, target.id, 'pending')
    const notes = await db.prepare(`SELECT id, payload FROM notifications WHERE user_id = ? AND kind = ? AND status = ?`).all(target.id, 'friend_request', 'pending')
    for (const note of notes) {
      let payload = {}
      try { payload = JSON.parse(note.payload) } catch { payload = {} }
      if (Number(payload.fromId) === Number(user.id)) {
        await db.prepare('UPDATE notifications SET status = ? WHERE id = ?').run('declined', note.id)
      }
    }
    res.json({ ok: true })
  }))

  app.post('/api/friends/remove', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const id = routeId(req.body?.id)
    if (!id) return res.status(400).json({ error: 'Pick a friend.' })
    await removeFriend(db, user.id, id)
    res.json({ ok: true })
  }))

  app.get('/api/reports/names', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    res.json({ names: await recentNames(db, user.id) })
  }))

  app.post('/api/reports', route(async (req, res) => {
    const user = await requireUser(req, res)
    if (!user) return
    const kind = req.body?.kind === 'map' ? 'map' : 'player'
    const body = cleanChat(req.body?.body || req.body?.reason || '')
    if (body.length < 3) return res.status(400).json({ error: 'Write a short note, at least 3 characters.' })
    const targetName = kind === 'player' ? cleanUsername(req.body?.targetName) : ''
    if (kind === 'player' && !targetName) return res.status(400).json({ error: 'Pick a player from a recent match.' })
    await addReport(db, {
      reporterId: user.id,
      kind,
      targetName: targetName || '',
      reason: String(req.body?.reason || '').slice(0, 40),
      body,
      matchCode: cleanMatchCode(req.body?.matchCode),
    })
    res.json({ ok: true })
  }))

  const adminSessions = new Set()
  function adminOk(req) {
    const header = req.get('x-admin-token') || String(req.query.token || '')
    if (process.env.ADMIN_TOKEN && header && header === process.env.ADMIN_TOKEN) return true
    const cookie = readCookie(req, 'md_admin')
    return !!(cookie && adminSessions.has(cookie))
  }
  app.post('/api/admin/unlock', route(async (req, res) => {
    const expected = process.env.ADMIN_CODE || ''
    const code = String(req.body?.code || '')
    if (!expected) return res.status(403).json({ error: 'Admin code is not configured.' })
    if (code !== expected) return res.status(403).json({ error: 'That code is not right.' })
    const token = randomToken()
    adminSessions.add(token)
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https'
    res.setHeader('Set-Cookie', [`md_admin=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=43200', secure ? 'Secure' : ''].filter(Boolean).join('; '))
    res.json({ ok: true })
  }))
  app.get('/api/admin/reports', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    res.json({ reports: await listReports(db) })
  }))
  app.get('/api/admin/suggest', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    const q = String(req.query.q || '').trim().toLowerCase()
    const rows = await db.prepare('SELECT usernames FROM match_recordings ORDER BY id DESC LIMIT 300').all()
    const counts = new Map()
    for (const row of rows) {
      for (const name of String(row.usernames || '').split(',')) {
        const trimmed = name.trim()
        if (!trimmed) continue
        if (q && !trimmed.includes(q)) continue
        counts.set(trimmed, (counts.get(trimmed) || 0) + 1)
      }
    }
    const names = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([name]) => name)
    res.json({ names })
  }))
  app.get('/api/admin/recordings', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    const name = String(req.query.username || '').trim().toLowerCase()
    const rows = name
      ? await db.prepare(`SELECT id, match_key, mode, played_at, usernames, score_home, score_away FROM match_recordings
          WHERE usernames LIKE ? ORDER BY id DESC LIMIT 40`).all(`%${name}%`)
      : await db.prepare('SELECT id, match_key, mode, played_at, usernames, score_home, score_away FROM match_recordings ORDER BY id DESC LIMIT 40').all()
    res.json({ recordings: rows })
  }))
  app.get('/api/admin/recordings/:id', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    const row = await db.prepare('SELECT * FROM match_recordings WHERE id = ?').get(routeId(req.params.id))
    if (!row) return res.status(404).json({ error: 'No recording.' })
    let packed = { frames: [], chat: [] }
    try {
      packed = JSON.parse(zlib.gunzipSync(Buffer.from(row.data, 'base64')).toString())
    } catch { packed = { frames: [], chat: [] } }
    res.json({
      id: row.id,
      mode: row.mode,
      playedAt: row.played_at,
      usernames: row.usernames,
      score: [row.score_home, row.score_away],
      frames: packed.frames || [],
      chat: packed.chat || [],
    })
  }))
  app.get('/api/admin/chats', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    const name = String(req.query.username || '').trim()
    const user = name ? await getUserByName(db, name) : null
    const dms = user
      ? await db.prepare(`SELECT id, from_id, to_id, body, created_at FROM direct_messages WHERE from_id = ? OR to_id = ? ORDER BY id DESC LIMIT 80`).all(user.id, user.id)
      : await db.prepare('SELECT id, from_id, to_id, body, created_at FROM direct_messages ORDER BY id DESC LIMIT 40').all()
    const chats = user
      ? await db.prepare(`SELECT id, channel, username, body, created_at FROM chat_messages WHERE user_id = ? OR username = ? ORDER BY id DESC LIMIT 80`).all(user.id, user.username)
      : await db.prepare('SELECT id, channel, username, body, created_at FROM chat_messages ORDER BY id DESC LIMIT 40').all()
    res.json({ dms, chats })
  }))

  const replaySessions = new Map()
  const replayFails = new Map()
  function replayOk(req) {
    const token = req.get('x-replay-token') || ''
    const exp = token && replaySessions.get(token)
    if (!exp || exp < Date.now()) {
      if (token) replaySessions.delete(token)
      return false
    }
    return true
  }
  function replayRow(row, packed) {
    return {
      id: row.id,
      matchCode: row.match_code || null,
      mode: row.mode,
      playedAt: row.played_at,
      usernames: row.usernames,
      score: [row.score_home, row.score_away],
      frames: packed ? packed.frames || [] : undefined,
      chat: packed ? packed.chat || [] : undefined,
    }
  }
  app.post('/api/replay/unlock', route(async (req, res) => {
    const expected = process.env.REPLAY_CODE || ''
    if (!expected) return res.status(403).json({ error: 'Match viewer is not configured.' })
    const ip = req.ip || 'local'
    const now = Date.now()
    const fail = replayFails.get(ip) || { n: 0, at: now }
    if (now - fail.at > 10 * 60 * 1000) {
      fail.n = 0
      fail.at = now
    }
    if (fail.n >= 6) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' })
    if (String(req.body?.code || '') !== expected) {
      fail.n += 1
      fail.at = now
      replayFails.set(ip, fail)
      return res.status(403).json({ error: 'That code is not right.' })
    }
    replayFails.delete(ip)
    const token = randomToken()
    replaySessions.set(token, now + 30 * 60 * 1000)
    res.json({ ok: true, token })
  }))
  app.post('/api/replay/lock', route(async (req, res) => {
    const token = req.get('x-replay-token') || ''
    if (token) replaySessions.delete(token)
    res.json({ ok: true })
  }))
  app.get('/api/replay/live', route(async (req, res) => {
    if (!replayOk(req)) return res.status(403).json({ error: 'Enter the viewer code first.' })
    res.json({ live: hub.listLive() })
  }))
  app.get('/api/replay/recordings', route(async (req, res) => {
    if (!replayOk(req)) return res.status(403).json({ error: 'Enter the viewer code first.' })
    const q = String(req.query.q || '').trim()
    const rows = !q
      ? await db.prepare('SELECT id, match_code, match_key, mode, played_at, usernames, score_home, score_away FROM match_recordings ORDER BY id DESC LIMIT 200').all()
      : /^MD-/i.test(q)
        ? await db.prepare('SELECT id, match_code, match_key, mode, played_at, usernames, score_home, score_away FROM match_recordings WHERE match_code = ? ORDER BY id DESC LIMIT 20').all(q.toUpperCase())
        : await db.prepare('SELECT id, match_code, match_key, mode, played_at, usernames, score_home, score_away FROM match_recordings WHERE usernames LIKE ? ORDER BY id DESC LIMIT 200').all(`%${q.toLowerCase()}%`)
    res.json({ recordings: rows.map((row) => replayRow(row)) })
  }))
  app.get('/api/replay/recordings/:id', route(async (req, res) => {
    if (!replayOk(req)) return res.status(403).json({ error: 'Enter the viewer code first.' })
    const row = await db.prepare('SELECT * FROM match_recordings WHERE id = ?').get(routeId(req.params.id))
    if (!row) return res.status(404).json({ error: 'No recording.' })
    let packed = { frames: [], chat: [] }
    try {
      packed = JSON.parse(zlib.gunzipSync(Buffer.from(row.data, 'base64')).toString())
    } catch { packed = { frames: [], chat: [] } }
    res.json(replayRow(row, packed))
  }))
  app.get('/api/admin/feedback', route(async (req, res) => {
    if (!adminOk(req)) return res.status(403).json({ error: 'Admin only.' })
    const rows = await db.prepare('SELECT id, username, text, created_at, match_code AS matchCode FROM feedback ORDER BY id DESC LIMIT 80').all()
    res.json({ feedback: rows })
  }))

  app.use('/vendor/three', express.static(path.join(root, 'node_modules/three')))
  app.use(express.static(path.join(root, 'public')))
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err)
    const message = err instanceof Error && err.message ? err.message : 'Something went wrong.'
    res.status(err.status || 500).json({ error: message })
  })

  const server = http.createServer(app)
  const wss = new WebSocketServer({ server })
  const hub = createHub(db)
  hub.setReplayAuth((token) => {
    const exp = token && replaySessions.get(token)
    return !!(exp && exp > Date.now())
  })
  const timer = setInterval(() => {
    hub.tick().catch((err) => console.error(err))
  }, 1000 / 60)

  wss.on('connection', (ws, req) => {
    void (async () => {
      try {
        const token = readCookie(req, 'md')
        const session = token ? await db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token) : null
        const user = session ? await getUserById(db, session.user_id) : null
        if (!user) {
          ws.close(4001, 'login')
          return
        }
        hub.attach(ws, user)
      } catch (err) {
        console.error(err)
        try { ws.close(1011, 'error') } catch { /* already closed */ }
      }
    })()
  })

  const port = Number(opts.port ?? process.env.PORT ?? 8741)
  return new Promise((resolve) => {
    server.listen(port, '0.0.0.0', () => {
      const actual = server.address().port
      console.log(`Microduck League on http://127.0.0.1:${actual}`)
      resolve({
        server,
        port: actual,
        db,
        close() {
          clearInterval(timer)
          for (const client of wss.clients) client.close()
          return new Promise((done) => server.close(() => {
            if (db.driver === 'postgres') db.close().then(done, done)
            else done()
          }))
        },
      })
    })
  })
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirect) start()
