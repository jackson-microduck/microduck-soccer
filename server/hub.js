import zlib from 'node:zlib'
import {
  MODES,
  balanceTeams,
  createMatch,
  modeForSide,
  rankFor,
  setInput,
  settlePlayers,
  skipCelebration,
  snapshot,
  step,
} from '../public/shared/game.js'
import { createNotification, creditSharedClub, getUserById, getUserByName, membership, persistResult, recordClubMatch, touchFriendPlay } from './db.js'
import { BOT_DIFFICULTIES, botRoster, driveBots } from './bots.js'
import { cleanChat, cleanUsername, randomCode } from './auth.js'

function sameId(a, b) {
  const na = Number(a)
  const nb = Number(b)
  return Number.isFinite(na) && na === nb
}

const TICK = 1 / 60

function specPacket(match) {
  const r = (n) => Math.round(n * 100) / 100
  return JSON.stringify({
    t: 'spec',
    id: match.id,
    mode: match.mode,
    phase: match.phase,
    score: match.score,
    field: { length: match.length, width: match.width, goalW: match.goalW, goalH: match.goalH },
    ball: { x: r(match.ball.x), y: r(match.ball.y), z: r(match.ball.z) },
    players: match.players.map((p) => ({
      id: p.id, x: r(p.x), z: r(p.z), yaw: r(p.yaw), anim: p.anim, team: p.team, color: p.color, name: p.name,
    })),
  })
}

async function saveRecording(db, record) {
  const packed = zlib.gzipSync(Buffer.from(JSON.stringify({ frames: record.frames, chat: record.chat }))).toString('base64')
  await db.prepare(
    `INSERT INTO match_recordings (match_key, mode, played_at, usernames, user_ids, score_home, score_away, data, match_code)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(record.id, record.mode, new Date().toISOString(), record.names, record.ids, record.home, record.away, packed, record.code)
}

function freshMatchCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = 'MD-'
  for (let i = 0; i < 4; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)]
  return code
}

export function createHub(db) {
  const online = new Map()
  const roomGrace = new Map()
  const roomTimer = new Map()
  const rooms = new Map()
  function connOf(id) {
    const n = Number(id)
    return Number.isFinite(n) ? online.get(n) : undefined
  }
  function presence(id) {
    const conn = connOf(id)
    const live = conn?.matchId ? matches.get(conn.matchId) : null
    return { online: !!conn, inMatch: !!(live && !live.done && !live.match?.over) }
  }
  const queues = new Map()
  const matches = new Map()
  const parties = new Map()

  function partyView(party) {
    return {
      t: 'party',
      id: party.id,
      leaderId: party.leaderId || null,
      clubId: party.clubId || null,
      members: [...party.members].map((id) => {
        const mate = connOf(id)
        return { id, name: mate?.user?.username || party.names?.[id] || party.names?.[Number(id)] || 'Player', online: !!mate }
      }),
      chat: party.chat || [],
    }
  }

  function sendParty(party) {
    const view = partyView(party)
    for (const id of party.members) {
      const mate = connOf(id)
      if (mate) send(mate.ws, view)
    }
  }

  async function ensureClubParty(conn) {
    const user = await getUserById(db, conn.user.id)
    if (user) conn.user = user
    if (!user?.club_id) return null
    const id = `c${user.club_id}`
    let party = parties.get(id)
    if (!party) {
      party = { id, leaderId: user.id, clubId: user.club_id, members: new Set(), chat: [] }
      parties.set(id, party)
    }
    party.members.add(user.id)
    conn.clubPartyId = id
    party.chat = await loadChat(id)
    sendParty(party)
    return party
  }

  async function refreshClub(userId) {
    const conn = connOf(userId)
    if (!conn) return null
    const user = await getUserById(db, userId)
    if (user) conn.user = user
    if (!user?.club_id) {
      conn.clubPartyId = null
      send(conn.ws, { t: 'party', id: null, clubId: null, cleared: 'club', members: [], chat: [] })
      return null
    }
    return ensureClubParty(conn)
  }

  async function restoreParty(conn) {
    for (const party of parties.values()) {
      if (String(party.id).startsWith('c')) continue
      if (!party.members.has(conn.user.id)) continue
      conn.partyId = party.id
      party.chat = await loadChat(party.id)
      sendParty(party)
      return
    }
  }

  async function loadChat(channel) {
    const rows = await db.prepare(
      'SELECT user_id, username, body FROM chat_messages WHERE channel = ? ORDER BY id DESC LIMIT 40',
    ).all(channel)
    return rows.reverse().map((row) => ({ id: row.user_id, name: row.username, text: row.body }))
  }

  async function saveChat(channel, user, text) {
    await db.prepare(
      'INSERT INTO chat_messages (channel, user_id, username, body, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(channel, user.id, user.username, text, new Date().toISOString())
  }

  function mirrorClubChat(channel, chat) {
    const party = parties.get(channel)
    if (party) {
      party.chat = chat
      sendParty(party)
    }
    for (const room of rooms.values()) {
      if (!room.started && room.clubId && `c${room.clubId}` === channel) {
        room.chat = chat
        sendRoom(room)
      }
    }
  }

  function partyMates(conn) {
    const party = parties.get(conn.partyId) || parties.get(conn.clubPartyId)
    if (!party) return [conn]
    const mates = []
    for (const id of party.members) {
      const mate = connOf(id)
      if (mate && !mate.matchId) mates.push(mate)
    }
    return mates.length ? mates : [conn]
  }
  let seq = 1

  function send(ws, obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj))
  }

  function fail(conn, message) {
    send(conn.ws, { t: 'error', message })
  }

  async function fresh(id) {
    const user = await getUserById(db, id)
    if (!user) return null
    return {
      id: user.id,
      name: user.username,
      rating: user.rating,
      color: user.color,
      bot: false,
      careerGoals: user.goals || 0,
      clubId: user.club_id || null,
    }
  }

  function leaveQueue(conn) {
    if (!conn.queue) return
    const list = queues.get(conn.queue) || []
    queues.set(conn.queue, list.filter((c) => c !== conn))
    const key = conn.queue
    conn.queue = null
    broadcastQueue(key)
  }

  function broadcastQueue(key) {
    const list = queues.get(key) || []
    const [mode, minutes, goalies, kind] = key.split(':')
    const payload = {
      t: 'queue',
      mode,
      minutes: Number(minutes),
      goalies: goalies === '1',
      quick: kind === 'q',
      count: list.length,
      need: MODES[mode] ? MODES[mode].players : 0,
    }
    for (const conn of list) send(conn.ws, payload)
  }

  function roomView(room) {
    return {
      t: 'room',
      code: room.code,
      mode: modeForSide(Math.ceil(room.players.length / 2)),
      minutes: room.minutes,
      hostId: room.hostId,
      clubOnly: !!room.clubId,
      practice: room.practice,
      clubName: room.clubName,
      clubLogo: room.clubLogo,
      clubId: room.clubId,
      goalies: room.mode === '3v3' ? room.goalies !== false : false,
      versus: !!room.versus,
      awayName: room.awayName || null,
      awayClubId: room.awayClubId || null,
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        rating: p.rating,
        color: p.color,
        rank: rankFor(p.careerGoals || 0),
        goals: p.careerGoals || 0,
        goalie: !!p.wantGoalie,
        ready: !!p.ready || sameId(p.id, room.hostId),
        side: p.side || null,
      })),
      invites: room.invites,
      chat: room.chat || [],
    }
  }

  function sendRoom(room) {
    if (!room?.code || roomTimer.has(room.code)) return
    roomTimer.set(room.code, setTimeout(() => {
      roomTimer.delete(room.code)
      const live = rooms.get(room.code)
      if (!live) return
      const body = JSON.stringify(roomView(live))
      if (live.lastBody === body) return
      live.lastBody = body
      for (const p of live.players) {
        const conn = connOf(p.id)
        if (conn && conn.roomCode === live.code) send(conn.ws, JSON.parse(body))
      }
    }, 80))
  }

  function leaveRoom(conn) {
    const userId = Number(conn.user.id)
    clearTimeout(roomGrace.get(userId))
    roomGrace.delete(userId)
    if (!conn.roomCode) return
    const room = rooms.get(conn.roomCode)
    conn.roomCode = null
    if (!room || room.started) return
    room.players = room.players.filter((p) => !sameId(p.id, userId))
    if (!room.players.length) {
      rooms.delete(room.code)
      return
    }
    if (sameId(room.hostId, userId)) room.hostId = Number(room.players[0].id)
    sendRoom(room)
  }

  function scheduleRoomDrop(userId, code) {
    const id = Number(userId)
    clearTimeout(roomGrace.get(id))
    roomGrace.set(id, setTimeout(() => {
      roomGrace.delete(id)
      if (connOf(id)?.roomCode === code) return
      const room = rooms.get(code)
      if (!room || room.started) return
      room.players = room.players.filter((p) => !sameId(p.id, id))
      if (!room.players.length) {
        rooms.delete(code)
        return
      }
      if (sameId(room.hostId, id)) room.hostId = Number(room.players[0].id)
      sendRoom(room)
    }, 20000))
  }

  function roomForUser(userId) {
    for (const room of rooms.values()) {
      if (room.started) continue
      if (room.players.some((p) => sameId(p.id, userId))) return room
    }
    return null
  }

  function pushNote(userId, note) {
    const conn = connOf(userId)
    if (conn) send(conn.ws, { t: 'note', note })
  }

  function deliver(userId, msg) {
    const conn = connOf(userId)
    if (conn) send(conn.ws, msg)
  }

  function useGoalies(mode, goalies) {
    return mode === '3v3' && goalies !== false && goalies !== 0
  }

  async function beginMatch(humanConns, opts) {
    const { minutes, clubName, clubLogo, fill, difficulty, botMatch } = opts
    let mode = opts.mode
    let goaliesOn = mode === '5v5' || useGoalies(mode, opts.goalies)
    const need = MODES[mode].players
    const humans = []
    for (const conn of humanConns) {
      humans.push({
        ...(await fresh(conn.user.id)),
        wantGoalie: !!conn.wantGoalie,
        side: opts.sides ? opts.sides.get(conn.user.id) : null,
      })
    }
    let bots = []
    let teams
    if (opts.botStyle === 'same') {
      if (humans.length < 1 || humans.length > 5) return null
      mode = modeForSide(humans.length)
      goaliesOn = mode === '5v5' || useGoalies(mode, opts.goalies)
      const avg = humans.reduce((sum, p) => sum + p.rating, 0) / humans.length
      bots = botRoster(humans.length, avg)
      teams = { A: humans, B: bots }
    } else if (opts.botStyle === 'mix') {
      if (humans.length < 2) return null
      let split = balanceTeams(humans)
      if (opts.sides) {
        split = { A: [], B: [] }
        for (const human of humans) split[human.side === 'B' ? 'B' : 'A'].push(human)
        if (!split.A.length || !split.B.length) split = balanceTeams(humans)
      }
      if (split.A.length > 5 || split.B.length > 5) return null
      let size = Math.max(split.A.length, split.B.length)
      if (size < 5) size += 1
      mode = modeForSide(size)
      goaliesOn = mode === '5v5' || useGoalies(mode, opts.goalies)
      const avg = humans.reduce((sum, p) => sum + p.rating, 0) / humans.length
      bots = botRoster(size * 2 - humans.length, avg)
      teams = { A: [...split.A], B: [...split.B] }
      let i = 0
      while (teams.A.length < size) teams.A.push(bots[i++])
      while (teams.B.length < size) teams.B.push(bots[i++])
    } else if (opts.sides) {
      teams = { A: [], B: [] }
      for (const human of humans) teams[human.side === 'B' ? 'B' : 'A'].push(human)
    } else {
      if (humans.length < need) {
        if (!fill) return null
        const avg = humans.reduce((sum, p) => sum + p.rating, 0) / humans.length
        bots = botRoster(need - humans.length, avg)
      }
      teams = balanceTeams([...humans, ...bots])
    }
    if (goaliesOn) {
      for (const side of ['A', 'B']) {
        const group = teams[side]
        const claim = group.find((p) => p.wantGoalie && !p.bot)
        let keeper = claim
        if (!keeper && botMatch) keeper = group.find((p) => p.bot)
        if (!keeper) keeper = [...group].sort((a, b) => a.rating - b.rating)[0]
        for (const p of group) p.goalie = p === keeper
      }
    } else {
      for (const side of ['A', 'B']) {
        for (const p of teams[side]) p.goalie = false
      }
    }
    const players = []
    for (const side of ['A', 'B']) {
      for (const p of teams[side]) players.push({ ...p, team: side })
    }
    const ranked = true
    const id = `m${seq++}`
    const match = createMatch({
      id,
      mode,
      minutes,
      players,
      ranked,
      goalies: goaliesOn,
      homeName: opts.homeName || 'Orange',
      awayName: opts.awayName || 'Blue',
      homeLogo: opts.homeLogo || clubLogo || null,
      awayLogo: opts.awayLogo || null,
      clubName: clubName || null,
      difficulty: botMatch ? difficulty : null,
    })
    match.homeClubId = opts.homeClubId || null
    match.awayClubId = opts.awayClubId || null
    match.matchCode = freshMatchCode()
    const sockets = new Set()
    const live = { id, match, sockets, done: false, frames: [], chat: [] }
    matches.set(id, live)
    for (const conn of humanConns) {
      leaveQueue(conn)
      conn.roomCode = null
      conn.matchId = id
      sockets.add(conn.ws)
      const you = match.players.find((p) => p.id === String(conn.user.id))
      send(conn.ws, {
        t: 'start',
        you: { id: you.id, team: you.team, goalie: you.goalie },
        snap: snapshot(match),
      })
    }
    return live
  }

  async function finish(live) {
    if (live.done) return
    live.done = true
    if (live.watchers && live.watchers.size) {
      const end = JSON.stringify({ t: 'spec-end', id: live.id })
      for (const watcher of live.watchers) {
        if (watcher.readyState === 1) watcher.send(end)
      }
      live.watchers.clear()
    }
    const settled = settlePlayers(live.match)
    await touchFriendPlay(db, settled.filter((p) => !p.bot).map((p) => p.id))
    await persistResult(db, {
      mode: live.match.mode,
      minutes: live.match.minutes,
      score: live.match.score,
      players: settled,
    })
    const frames = live.frames || []
    const chat = live.chat || []
    const record = {
      id: live.id,
      mode: live.match.mode,
      names: settled.filter((p) => !p.bot).map((p) => p.name).join(',').toLowerCase(),
      ids: settled.filter((p) => !p.bot).map((p) => Number(p.id)).join(','),
      home: live.match.score.A | 0,
      away: live.match.score.B | 0,
      code: live.match.matchCode || null,
      frames,
      chat,
    }
    setTimeout(() => {
      saveRecording(db, record).catch((err) => console.error('recording', err))
    }, 0)
    if (live.match.homeClubId && live.match.awayClubId) {
      await recordClubMatch(db, live.match.homeClubId, live.match.awayClubId, live.match.score)
    } else {
      await creditSharedClub(db, settled, live.match.score)
    }
    const payload = {
      t: 'end',
      ranked: live.match.ranked,
      score: live.match.score,
      mode: live.match.mode,
      minutes: live.match.minutes,
      difficulty: live.match.difficulty,
      clubName: live.match.clubName,
      matchCode: live.match.matchCode || null,
      players: settled.map((p) => ({
        id: p.id,
        name: p.name,
        team: p.team,
        bot: p.bot,
        goals: p.goals,
        assists: p.assists,
        ratingBefore: p.ratingBefore,
        delta: p.delta,
        ratingAfter: p.ratingAfter,
        rankBefore: p.rankBefore,
        rankAfter: p.rankAfter,
        result: p.result,
        goalie: p.goalie,
      })),
    }
    for (const p of live.match.players) {
      if (p.bot) continue
      const conn = connOf(p.id)
      if (!conn) continue
      send(conn.ws, payload)
      if (conn.matchId === live.id) conn.matchId = null
    }
    matches.delete(live.id)
  }

  let netTick = 0
  async function tick() {
    netTick++
    const sendSnap = netTick % 2 === 0
    for (const [key, list] of queues) {
      if (!key.endsWith(':q') || !list.length) continue
      const [mode, minutes, goalies] = key.split(':')
      const need = MODES[mode]?.players || 0
      if (!list[0].queueAt) list[0].queueAt = Date.now()
      const waited = Date.now() - list[0].queueAt
      if (list.length < need && waited < 8000) continue
      const taken = list.splice(0, Math.min(need, list.length))
      for (const c of taken) c.queue = null
      await beginMatch(taken, {
        mode,
        minutes: Number(minutes),
        fill: true,
        goalies: goalies === '1',
      })
      broadcastQueue(key)
    }
    for (const live of matches.values()) {
      driveBots(live.match)
      const events = step(live.match, TICK)
      if (netTick % 6 === 0 && live.frames && live.frames.length < 4000) {
        const ball = live.match.ball
        live.frames.push({
          t: Math.round(live.match.elapsed * 10) / 10,
          s: [live.match.score.A, live.match.score.B],
          b: [Math.round(ball.x * 100) / 100, Math.round(ball.z * 100) / 100, Math.round(ball.y * 100) / 100],
          p: live.match.players.map((p) => [p.id, Math.round(p.x * 100) / 100, Math.round(p.z * 100) / 100, Math.round(p.yaw * 100) / 100, p.anim || 'idle', p.team, p.color || '']),
        })
      }
      const snap = sendSnap ? JSON.stringify(snapshot(live.match, true)) : null
      const extra = events.length ? JSON.stringify({ t: 'events', events }) : null
      for (const ws of live.sockets) {
        if (ws.readyState !== 1) continue
        if (extra) ws.send(extra)
        if (snap) ws.send(snap)
      }
      if (live.watchers && live.watchers.size && netTick % 6 === 0) {
        const spec = specPacket(live.match)
        for (const watcher of live.watchers) {
          if (watcher.readyState === 1) watcher.send(spec)
        }
      }
      if (live.match.over) await finish(live)
    }
  }

  let replayAuth = () => false
  function setReplayAuth(fn) { replayAuth = fn || (() => false) }
  function listLive() {
    const rows = []
    for (const live of matches.values()) {
      if (live.done || live.match.over) continue
      rows.push({
        id: live.id,
        matchCode: live.match.matchCode || null,
        mode: live.match.mode,
        score: live.match.score,
        usernames: live.match.players.filter((p) => !p.bot).map((p) => p.name).join(','),
        live: true,
      })
    }
    return rows
  }

  async function onMessage(conn, msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.t === 'watch') {
      if (!replayAuth(msg.token)) return fail(conn, 'Enter the viewer code first.')
      if (conn.matchId) return fail(conn, 'Leave your match before watching.')
      const live = matches.get(String(msg.id || ''))
      if (!live || live.done || live.match.over) return fail(conn, 'That match is not live.')
      if (conn.watching) matches.get(conn.watching)?.watchers?.delete(conn.ws)
      if (!live.watchers) live.watchers = new Set()
      live.watchers.add(conn.ws)
      conn.watching = live.id
      if (conn.ws.readyState === 1) conn.ws.send(specPacket(live.match))
      return
    }
    if (msg.t === 'unwatch') {
      if (conn.watching) matches.get(conn.watching)?.watchers?.delete(conn.ws)
      conn.watching = null
      return
    }
    if (msg.t === 'quick' || msg.t === 'queue') {
      if (msg.t === 'quick') {
        const mode = msg.mode
        const minutes = Number(msg.minutes)
        if (!MODES[mode] || ![3, 5].includes(minutes)) return fail(conn, 'Pick 1v1, 2v2, or 3v3 and a 3 or 5 minute match.')
        if (conn.matchId) return fail(conn, 'You are already in a match.')
        leaveRoom(conn)
        leaveQueue(conn)
        const goalies = useGoalies(mode, msg.goalies) ? 1 : 0
        const key = `${mode}:${minutes}:${goalies}:q`
        const list = queues.get(key) || []
        conn.queueAt = Date.now()
        for (const mate of partyMates(conn)) {
          if (mate.matchId) continue
          leaveQueue(mate)
          if (!list.includes(mate)) list.push(mate)
          mate.queue = key
          if (!mate.queueAt) mate.queueAt = conn.queueAt
        }
        queues.set(key, list)
        broadcastQueue(key)
        return
      }
    }
    if (msg.t === 'queue') {
      const mode = msg.mode
      const minutes = Number(msg.minutes)
      if (!MODES[mode] || ![3, 5].includes(minutes)) return fail(conn, 'Pick 1v1, 2v2, or 3v3 and a 3 or 5 minute match.')
      if (conn.matchId) return fail(conn, 'You are already in a match.')
      leaveRoom(conn)
      leaveQueue(conn)
      const goalies = useGoalies(mode, msg.goalies) ? 1 : 0
      const key = `${mode}:${minutes}:${goalies}`
      const list = queues.get(key) || []
      if (!list.includes(conn)) list.push(conn)
      queues.set(key, list)
      conn.queue = key
      broadcastQueue(key)
      if (list.length >= MODES[mode].players) {
        const taken = list.splice(0, MODES[mode].players)
        queues.set(key, list)
        for (const c of taken) c.queue = null
        await beginMatch(taken, { mode, minutes, fill: false, goalies: key.endsWith(':1') })
        broadcastQueue(key)
      }
      return
    }
    if (msg.t === 'leave-queue') {
      leaveQueue(conn)
      send(conn.ws, { t: 'queue', count: 0, need: 0 })
      return
    }
    if (msg.t === 'bots') {
      const mode = msg.mode
      const minutes = Number(msg.minutes)
      const difficulty = msg.difficulty
      if (!MODES[mode] || ![3, 5].includes(minutes)) return fail(conn, 'Pick 1v1, 2v2, or 3v3 and a 3 or 5 minute match.')
      if (!BOT_DIFFICULTIES.includes(difficulty)) return fail(conn, 'Pick Easy, Medium, or Hard.')
      if (conn.matchId || conn.starting) return fail(conn, 'You are already in a match.')
      leaveQueue(conn)
      leaveRoom(conn)
      conn.wantGoalie = !!msg.goalie && useGoalies(mode, msg.goalies)
      conn.starting = true
      try {
        const live = await beginMatch([conn], {
          mode,
          minutes,
          fill: true,
          difficulty,
          botMatch: true,
          goalies: msg.goalies,
        })
        if (!live) return fail(conn, 'Could not start the bot match.')
      } finally {
        conn.starting = false
      }
      return
    }
    if (msg.t === 'host') {
      const mode = msg.mode
      const minutes = Number(msg.minutes)
      if (!MODES[mode] || ![3, 5].includes(minutes)) return fail(conn, 'Pick a mode and a 3 or 5 minute length.')
      if (conn.matchId) return fail(conn, 'You are already in a match.')
      leaveQueue(conn)
      leaveRoom(conn)
      const user = await getUserById(db, conn.user.id)
      let club = null
      if (msg.clubOnly) {
        if (!user.club_id) return fail(conn, 'Join a club before hosting a club match.')
        club = await db.prepare('SELECT * FROM clubs WHERE id = ?').get(user.club_id)
        if (!club || !await membership(db, user.id, club.id)) return fail(conn, 'Join a club before hosting a club match.')
        const open = [...rooms.values()].find((r) => r.clubId === club.id && !r.versus && !r.started)
        if (open) {
          conn.roomCode = open.code
          if (!open.players.some((p) => p.id === user.id)) {
            open.players.push({ ...(await fresh(user.id)), wantGoalie: false, ready: false })
          }
          sendRoom(open)
          return
        }
      }
      let code = randomCode()
      for (let i = 0; i < 8 && rooms.has(code); i++) code = randomCode()
      const me = await fresh(user.id)
      const room = {
        code,
        mode,
        minutes,
        hostId: Number(user.id),
        clubId: club ? club.id : null,
        clubName: club ? club.name : null,
        clubLogo: club ? club.logo || null : null,
        practice: !!msg.practice,
        goalies: useGoalies(mode, msg.goalies),
        versus: false,
        players: [{ ...me, wantGoalie: !!conn.wantGoalie && useGoalies(mode, msg.goalies), ready: true }],
        invites: [],
        chat: club ? await loadChat(`c${club.id}`) : [],
        started: false,
      }
      rooms.set(code, room)
      conn.roomCode = code
      sendRoom(room)
      return
    }
    if (msg.t === 'join') {
      const code = String(msg.code || '').trim().toUpperCase()
      const room = rooms.get(code)
      if (!room || room.started) return fail(conn, 'That room code is not open.')
      if (conn.matchId) return fail(conn, 'You are already in a match.')
      if (room.players.some((p) => p.id === conn.user.id)) {
        conn.roomCode = code
        sendRoom(room)
        return
      }
      if (room.players.length >= 10) return fail(conn, 'That room is full.')
      const user = await getUserById(db, conn.user.id)
      if (room.versus) {
        const home = await membership(db, user.id, room.clubId)
        const away = await membership(db, user.id, room.awayClubId)
        if (!home && !away) return fail(conn, 'This match is only for the two clubs.')
        let side
        if (away?.role === 'owner') side = 'B'
        else if (home?.role === 'owner') side = 'A'
        else if (home && !away) side = 'A'
        else if (away && !home) side = 'B'
        else {
          const aCount = room.players.filter((p) => p.side === 'A').length
          const bCount = room.players.filter((p) => p.side === 'B').length
          side = aCount <= bCount ? 'A' : 'B'
        }
        if (room.players.filter((p) => p.side === side).length >= 5) {
          return fail(conn, 'That side is full.')
        }
        leaveQueue(conn)
        leaveRoom(conn)
        room.players.push({
          ...(await fresh(user.id)),
          wantGoalie: !!conn.wantGoalie && room.goalies !== false,
          ready: false,
          side,
        })
        conn.roomCode = code
        sendRoom(room)
        return
      }
      if (room.clubId && !await membership(db, user.id, room.clubId)) return fail(conn, 'This match is only for members of that club.')
      leaveQueue(conn)
      leaveRoom(conn)
      room.players.push({ ...(await fresh(user.id)), wantGoalie: !!conn.wantGoalie && room.goalies !== false, ready: false })
      room.invites = room.invites.filter((invite) => invite.id !== user.id)
      conn.roomCode = code
      sendRoom(room)
      return
    }
    if (msg.t === 'ready') {
      const room = rooms.get(conn.roomCode)
      if (!room || room.started) return
      const player = room.players.find((item) => item.id === conn.user.id)
      if (!player || player.id === room.hostId) return
      player.ready = !player.ready
      sendRoom(room)
      return
    }
    if (msg.t === 'options') {
      const room = rooms.get(conn.roomCode)
      if (!room || room.started) return
      if (!sameId(room.hostId, conn.user.id)) return fail(conn, 'Only the host sets the match.')
      if (!room.clubId || room.versus) return fail(conn, 'Only the host sets the match.')
      const mode = msg.mode
      const minutes = Number(msg.minutes)
      if (!MODES[mode] || ![3, 5].includes(minutes)) return fail(conn, 'Pick a mode and a 3 or 5 minute length.')
      if (room.players.length > 10) return fail(conn, 'Too many players for that mode.')
      room.mode = mode
      room.minutes = minutes
      room.goalies = useGoalies(mode, msg.goalies)
      for (const player of room.players) {
        if (player.id !== room.hostId) player.ready = false
        if (!room.goalies) player.wantGoalie = false
      }
      sendRoom(room)
      return
    }
    if (msg.t === 'goalie') {
      const room = rooms.get(conn.roomCode)
      if (room && room.goalies === false) return fail(conn, 'This match has no goalies.')
      conn.wantGoalie = !!msg.on
      if (!room) return
      const p = room.players.find((item) => item.id === conn.user.id)
      if (p) p.wantGoalie = conn.wantGoalie
      sendRoom(room)
      return
    }
    if (msg.t === 'invite') {
      const room = rooms.get(conn.roomCode)
      if (!room || !sameId(room.hostId, conn.user.id)) return fail(conn, 'Only the host can invite.')
      if (!room.clubId) return fail(conn, 'Invites are for club matches. Turn on Club match when you create the room.')
      const members = await db.prepare(`SELECT u.id, u.username FROM memberships m
        JOIN users u ON u.id = m.user_id
        WHERE m.club_id = ? AND COALESCE(u.is_bot, 0) = 0`).all(room.clubId)
      const ids = [...new Set((msg.ids || []).map((id) => Number(id)))]
        .filter((id) => members.some((m) => m.id === id) && id !== conn.user.id && !room.players.some((p) => p.id === id))
      if (!ids.length) return fail(conn, 'Pick clubmates who are not already in the room.')
      const chosen = ids.map((id) => members.find((m) => m.id === id))
      for (const member of chosen) {
        const others = chosen.filter((item) => item.id !== member.id).map((item) => item.username)
        const note = await createNotification(db, {
          userId: member.id,
          kind: 'match_invite',
          body: `${conn.user.username} invited you to a match for ${room.clubName}`,
          payload: {
            from: conn.user.username,
            fromId: conn.user.id,
            clubName: room.clubName,
            clubId: room.clubId,
            logo: room.clubLogo,
            roomCode: room.code,
            mode: room.mode,
            minutes: room.minutes,
            others,
          },
        })
        if (!room.invites.some((invite) => invite.id === member.id)) {
          room.invites.push({ id: member.id, name: member.username })
        }
        pushNote(member.id, note)
      }
      sendRoom(room)
      send(conn.ws, { t: 'invited', count: chosen.length })
      return
    }
    if (msg.t === 'start') {
      const room = rooms.get(conn.roomCode)
      if (!room || !sameId(room.hostId, conn.user.id)) return fail(conn, 'Only the host can start.')
      if ((room.clubId || room.versus) && room.players.some((p) => !sameId(p.id, room.hostId) && !p.ready)) {
        return fail(conn, 'Wait until the other players are ready.')
      }
      const style = msg.bots === 'same' || msg.bots === 'mix' ? msg.bots : null
      const home = room.players.filter((p) => p.side === 'A').length
      const away = room.players.filter((p) => p.side === 'B').length
      if (room.versus && !style) {
        if (!home || !away) return fail(conn, 'Each club needs a player.')
        if (home > 5 || away > 5) return fail(conn, 'Each team can have up to 5.')
      } else if (style === 'mix' && room.players.length < 2) {
        return fail(conn, 'Invite a friend to play with bots.')
      } else if (style === 'same' && (room.players.length < 1 || room.players.length > 5)) {
        return fail(conn, 'One team can have up to 5.')
      } else if (!style && room.players.length < 2 && !room.practice) {
        return fail(conn, 'Invite a friend, or tap Our team vs bots.')
      }
      const conns = []
      for (const p of room.players) {
        const c = connOf(p.id)
        if (!c) return fail(conn, 'A player dropped. Have them rejoin the room.')
        conns.push(c)
      }
      const sides = room.versus ? new Map(room.players.map((p) => [p.id, p.side || 'A'])) : null
      let mode = room.mode
      if (!style && room.versus) mode = modeForSide(Math.max(home, away))
      else if (!style && room.practice) {
        const per = Math.max(MODES[room.mode]?.perTeam || 1, Math.ceil(room.players.length / 2))
        mode = modeForSide(per)
      } else if (!style) mode = modeForSide(Math.ceil(room.players.length / 2))
      const live = await beginMatch(conns, {
        mode,
        minutes: room.minutes,
        clubName: room.versus ? null : room.clubName,
        clubLogo: room.clubLogo,
        fill: !!(room.practice && !style),
        botStyle: style,
        botMatch: !!style,
        difficulty: BOT_DIFFICULTIES.includes(msg.difficulty) ? msg.difficulty : 'easy',
        goalies: mode === '5v5' ? true : room.goalies,
        sides,
        homeName: room.versus ? room.clubName : 'Orange',
        awayName: room.versus ? room.awayName : 'Blue',
        homeLogo: room.clubLogo,
        awayLogo: room.versus ? room.awayLogo : null,
        homeClubId: room.versus ? room.clubId : null,
        awayClubId: room.versus ? room.awayClubId : null,
      })
      if (!live) return fail(conn, 'Could not start that match.')
      rooms.delete(room.code)
      return
    }
    if (msg.t === 'leave') {
      leaveQueue(conn)
      leaveRoom(conn)
      if (conn.matchId) {
        const live = matches.get(conn.matchId)
        if (live) {
          live.sockets.delete(conn.ws)
          const p = live.match.players.find((item) => item.id === String(conn.user.id))
          if (p) {
            p.cmd.mx = 0
            p.cmd.mz = 0
            p.cmd.sprint = false
          }
          conn.matchId = null
          const still = live.match.players.some((item) => {
            if (item.bot) return false
            const other = connOf(item.id)
            return other && other.matchId === live.id
          })
          if (!still && !live.done) {
            live.match.clock = 0
            live.match.phase = 'fulltime'
            live.match.over = true
            await finish(live)
          }
        } else conn.matchId = null
      }
      send(conn.ws, { t: 'left' })
      return
    }
    if (msg.t === 'skip-celebrate') {
      const live = conn.matchId && matches.get(conn.matchId)
      if (live && !live.done) skipCelebration(live.match)
      return
    }
    if (msg.t === 'say') {
      const text = cleanChat(msg.text)
      if (!text) return
      if (conn.chatAt && Date.now() - conn.chatAt < 400) return
      conn.chatAt = Date.now()
      if (conn.matchId && matches.has(conn.matchId)) {
        const live = matches.get(conn.matchId)
        const line = { id: Number(conn.user.id), name: conn.user.username, text }
        live.chat = live.chat || []
        live.chat.push(line)
        if (live.chat.length > 80) live.chat.shift()
        const packet = JSON.stringify({ t: 'match-chat', name: line.name, text })
        for (const sock of live.sockets) if (sock.readyState === 1) sock.send(packet)
        return
      }
      const room = conn.roomCode && rooms.get(conn.roomCode)
      if (!room || room.started) return
      const channel = room.clubId ? `c${room.clubId}` : `room-${room.code}`
      await saveChat(channel, conn.user, text)
      room.chat = await loadChat(channel)
      mirrorClubChat(channel, room.chat)
      return
    }
    if (msg.t === 'party-say') {
      const text = cleanChat(msg.text)
      if (!text) return
      if (conn.chatAt && Date.now() - conn.chatAt < 700) return
      conn.chatAt = Date.now()
      const party = msg.club ? parties.get(conn.clubPartyId) : (parties.get(conn.partyId) || parties.get(conn.clubPartyId))
      if (!party) return fail(conn, 'Join a club or party before chatting.')
      if (party.clubId && conn.clubPartyId !== party.id) return fail(conn, 'Club chat is only for club members.')
      if (!party.clubId && conn.partyId !== party.id) return fail(conn, 'Party chat is only for party members.')
      await saveChat(party.id, conn.user, text)
      party.chat = await loadChat(party.id)
      if (party.clubId) mirrorClubChat(party.id, party.chat)
      else sendParty(party)
      return
    }
    if (msg.t === 'party-club') {
      const user = await getUserById(db, conn.user.id)
      if (user) conn.user = user
      if (!user?.club_id) return fail(conn, 'Join a club first.')
      const mates = await db.prepare(`SELECT u.id FROM memberships m
        JOIN users u ON u.id = m.user_id
        WHERE m.club_id = ? AND COALESCE(u.is_bot, 0) = 0`).all(user.club_id)
      let party = conn.partyId && parties.get(conn.partyId)
      if (!party || party.clubId) {
        party = {
          id: `p${Number(conn.user.id)}-${randomCode(8)}`,
          leaderId: Number(conn.user.id),
          members: new Set([Number(conn.user.id)]),
          names: { [Number(conn.user.id)]: conn.user.username },
          chat: [],
        }
        parties.set(party.id, party)
        conn.partyId = party.id
      }
      for (const mate of mates) {
        if (sameId(mate.id, conn.user.id)) continue
        const note = await createNotification(db, {
          userId: mate.id,
          kind: 'party_invite',
          body: `${conn.user.username} invited you to a party`,
          payload: { partyId: party.id, from: conn.user.username },
        })
        pushNote(mate.id, note)
      }
      sendParty(party)
      send(conn.ws, { t: 'party-open' })
      return
    }
    if (msg.t === 'party-create') {
      let party = conn.partyId && parties.get(conn.partyId)
      if (!party || party.clubId) {
        party = {
          id: `p${Number(conn.user.id)}-${randomCode(8)}`,
          leaderId: Number(conn.user.id),
          members: new Set([Number(conn.user.id)]),
          names: { [Number(conn.user.id)]: conn.user.username },
          chat: [],
        }
        parties.set(party.id, party)
        conn.partyId = party.id
      }
      sendParty(party)
      return
    }
    if (msg.t === 'party-invite') {
      const targetId = Number(msg.id)
      const target = connOf(targetId)
      const targetUser = target?.user || await getUserById(db, targetId)
      if (!targetUser || targetUser.is_bot) return fail(conn, 'No player with that id.')
      let party = conn.partyId && parties.get(conn.partyId)
      if (!party || party.clubId) {
        party = {
          id: `p${Number(conn.user.id)}-${randomCode(8)}`,
          leaderId: Number(conn.user.id),
          members: new Set([Number(conn.user.id)]),
          names: { [Number(conn.user.id)]: conn.user.username },
          chat: [],
        }
        parties.set(party.id, party)
        conn.partyId = party.id
      }
      const note = await createNotification(db, {
        userId: Number(targetUser.id),
        kind: 'party_invite',
        body: `${conn.user.username} invited you to a party`,
        payload: { partyId: party.id, from: conn.user.username, fromId: Number(conn.user.id) },
      })
      pushNote(Number(targetUser.id), note)
      sendParty(party)
      send(conn.ws, { t: 'party-invited', name: targetUser.username })
      return
    }
    if (msg.t === 'party-kick' || msg.t === 'party-promote') {
      const party = parties.get(conn.partyId)
      if (!party || party.clubId || !sameId(party.leaderId, conn.user.id)) return fail(conn, 'Only the party leader can do that.')
      const targetId = Number(msg.id)
      const memberId = [...party.members].find((id) => sameId(id, targetId))
      if (memberId == null || sameId(targetId, conn.user.id)) return fail(conn, 'Pick another member.')
      if (msg.t === 'party-promote') party.leaderId = Number(memberId)
      else {
        party.members.delete(memberId)
        if (party.names) delete party.names[memberId]
        const kicked = connOf(targetId)
        if (kicked && kicked.partyId === party.id) {
          kicked.partyId = null
          send(kicked.ws, { t: 'party', id: null, clubId: null, members: [], chat: [] })
        }
      }
      sendParty(party)
      return
    }
    if (msg.t === 'party-leave') {
      const party = parties.get(conn.partyId)
      conn.partyId = null
      if (party && !party.clubId) {
        party.members.delete(Number(conn.user.id))
        if (sameId(party.leaderId, conn.user.id)) {
          const next = [...party.members][0]
          if (next) party.leaderId = next
        }
        if (!party.members.size) parties.delete(party.id)
        else sendParty(party)
      }
      send(conn.ws, { t: 'party', id: null, clubId: null, members: [], chat: [] })
      return
    }
    if (msg.t === 'party-join') {
      const party = parties.get(String(msg.id))
      if (!party) return fail(conn, 'That party is gone.')
      const invited = await db.prepare(`SELECT payload FROM notifications WHERE user_id = ? AND kind = ? AND (status = 'pending' OR status = 'accepted')`).all(Number(conn.user.id), 'party_invite')
      const allowed = party.members.has(Number(conn.user.id)) || invited.some((row) => {
        try { return JSON.parse(row.payload).partyId === party.id } catch { return false }
      })
      if (!allowed) return fail(conn, 'That invite is not for you.')
      party.members.add(Number(conn.user.id))
      party.names = party.names || {}
      party.names[Number(conn.user.id)] = conn.user.username
      conn.partyId = party.id
      if (!party.chat?.length) party.chat = await loadChat(party.id)
      sendParty(party)
      return
    }
    if (msg.t === 'join-player') {
      const target = connOf(msg.id)
      if (!target) return fail(conn, 'They are offline.')
      if (target.matchId) {
        const live = matches.get(target.matchId)
        if (!live || live.done || live.match.over) return fail(conn, 'That match already finished.')
        const bots = live.match.players.filter((p) => p.bot)
        if (!bots.length) return fail(conn, 'That match is humans only.')
        if (conn.matchId) return fail(conn, 'You are already in a match.')
        if (live.match.players.some((p) => p.id === String(conn.user.id))) return fail(conn, 'You are already in that match.')
        const me = await fresh(conn.user.id)
        const slot = bots[bots.length - 1]
        const prev = slot.id
        if (live.match.ball.owner === prev) live.match.ball.owner = String(me.id)
        if (live.match.ball.lastTouch?.id === prev) live.match.ball.lastTouch.id = String(me.id)
        if (live.match.ball.lastPass?.id === prev) live.match.ball.lastPass.id = String(me.id)
        slot.id = String(me.id)
        slot.name = me.name
        slot.rating = me.rating
        slot.color = me.color
        slot.bot = false
        slot.cmd = { mx: 0, mz: 0, sprint: false, sens: 1 }
        leaveQueue(conn)
        leaveRoom(conn)
        conn.matchId = live.id
        live.sockets.add(conn.ws)
        send(conn.ws, {
          t: 'start',
          you: { id: slot.id, team: slot.team, goalie: !!slot.goalie },
          snap: snapshot(live.match),
        })
        const full = JSON.stringify(snapshot(live.match))
        for (const ws of live.sockets) {
          if (ws !== conn.ws && ws.readyState === 1) ws.send(full)
        }
        return
      }
      if (target.roomCode && rooms.has(target.roomCode)) {
        const room = rooms.get(target.roomCode)
        if (!room.players.some((p) => p.id === conn.user.id)) {
          if (room.players.length >= 10) return fail(conn, 'That room is full.')
          leaveQueue(conn)
          leaveRoom(conn)
          room.players.push({ ...(await fresh(conn.user.id)), wantGoalie: false, ready: false })
        }
        conn.roomCode = room.code
        sendRoom(room)
        return
      }
      if (target.partyId && parties.has(target.partyId)) {
        const party = parties.get(target.partyId)
        party.members.add(conn.user.id)
        conn.partyId = party.id
        party.chat = await loadChat(party.id)
        sendParty(party)
        return
      }
      return fail(conn, 'They are not in a match or party.')
    }
    if (msg.t === 'friend-match') {
      const ids = [...new Set((msg.ids || []).map((id) => Number(id)).filter((id) => id && id !== conn.user.id))].slice(0, 7)
      if (!ids.length) return fail(conn, 'Pick a friend.')
      if (conn.matchId) return fail(conn, 'You are already in a match.')
      const rows = await db.prepare(`SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS id
        FROM friend_edges WHERE status = 'accepted' AND (user_id = ? OR friend_id = ?)`).all(conn.user.id, conn.user.id, conn.user.id)
      const allowed = new Set(rows.map((row) => row.id))
      if (ids.some((id) => !allowed.has(id))) return fail(conn, 'You can only invite friends.')
      leaveQueue(conn)
      leaveRoom(conn)
      let code = randomCode()
      for (let i = 0; i < 8 && rooms.has(code); i++) code = randomCode()
      const me = await fresh(conn.user.id)
      const room = {
        code,
        mode: modeForSide(Math.ceil((ids.length + 1) / 2)),
        minutes: 3,
        hostId: Number(conn.user.id),
        practice: false,
        goalies: false,
        versus: false,
        players: [{ ...me, wantGoalie: false, ready: true }],
        invites: [],
        chat: [],
        started: false,
      }
      rooms.set(code, room)
      conn.roomCode = code
      for (const id of ids) {
        const user = await getUserById(db, id)
        if (!user || user.is_bot) continue
        const note = await createNotification(db, {
          userId: id,
          kind: 'match_invite',
          body: `${conn.user.username} invited you to a match`,
          payload: { roomCode: code, mode: room.mode, minutes: room.minutes, others: [] },
        })
        room.invites.push({ id, name: user.username })
        pushNote(id, note)
      }
      sendRoom(room)
      return
    }
    if (msg.t === 'invite-name') {
      const room = rooms.get(conn.roomCode)
      if (!room || !sameId(room.hostId, conn.user.id) || room.started) return fail(conn, 'Only the host can invite.')
      const username = cleanUsername(msg.username)
      if (!username) return fail(conn, 'Type their username.')
      const user = await getUserByName(db, username)
      if (!user || user.is_bot) return fail(conn, 'No player with that name.')
      if (user.id === conn.user.id) return fail(conn, 'That is you.')
      if (room.players.some((p) => p.id === user.id)) return fail(conn, 'They are already in the room.')
      if (room.versus) return fail(conn, 'Both clubs already share this match.')
      if (room.clubId && !await membership(db, user.id, room.clubId)) return fail(conn, 'This club match is only for members.')
      const note = await createNotification(db, {
        userId: user.id,
        kind: 'match_invite',
        body: `${conn.user.username} invited you to a match`,
        payload: { roomCode: room.code, mode: room.mode, minutes: room.minutes, others: [] },
      })
      if (!room.invites.some((invite) => invite.id === user.id)) room.invites.push({ id: user.id, name: user.username })
      pushNote(user.id, note)
      sendRoom(room)
      send(conn.ws, { t: 'invited', name: user.username, count: 1 })
      return
    }
    if (msg.t === 'invite-match') {
      const target = connOf(msg.id)
      if (!target) return fail(conn, 'They are offline.')
      if (!conn.roomCode || !rooms.has(conn.roomCode)) {
        let code = randomCode()
        for (let i = 0; i < 8 && rooms.has(code); i++) code = randomCode()
        const me = await fresh(conn.user.id)
        const room = {
          code,
          mode: '2v2',
          minutes: 3,
          hostId: Number(conn.user.id),
          practice: true,
          goalies: false,
          versus: false,
          players: [{ ...me, wantGoalie: false, ready: true }],
          invites: [],
          chat: [],
          started: false,
        }
        rooms.set(code, room)
        conn.roomCode = code
        sendRoom(room)
      }
      const room = rooms.get(conn.roomCode)
      const note = await createNotification(db, {
        userId: target.user.id,
        kind: 'match_invite',
        body: `${conn.user.username} invited you to a match`,
        payload: { roomCode: room.code, mode: room.mode, minutes: room.minutes, others: [] },
      })
      if (!room.invites.some((invite) => sameId(invite.id, target.user.id))) {
        room.invites.push({ id: target.user.id, name: target.user.username })
      }
      pushNote(target.user.id, note)
      sendRoom(room)
      send(conn.ws, { t: 'invited', name: target.user.username, count: 1 })
      return
    }
    if (msg.t === 'club-lobby') {
      const user = await getUserById(db, conn.user.id)
      if (!user?.club_id || !await membership(db, user.id, user.club_id)) return
      const room = [...rooms.values()].find((r) => r.clubId === user.club_id && !r.versus && !r.started)
      if (!room) return
      if (room.players.some((p) => p.id === user.id)) {
        conn.roomCode = room.code
        sendRoom(room)
        return
      }
      if (room.players.length >= 10) return
      leaveQueue(conn)
      leaveRoom(conn)
      room.players.push({ ...(await fresh(user.id)), wantGoalie: false, ready: false })
      conn.roomCode = room.code
      sendRoom(room)
      return
    }
    if (msg.t === 'in') {
      if (!conn.matchId) return
      const live = matches.get(conn.matchId)
      if (!live) return
      setInput(live.match, conn.user.id, msg)
      return
    }
    if (msg.t === 'hook-score' && process.env.ALLOW_TEST_HOOKS === '1' && conn.matchId) {
      const live = matches.get(conn.matchId)
      if (!live || live.done) return
      const match = live.match
      const me = match.players.find((p) => p.id === String(conn.user.id))
      if (!me) return
      match.phase = 'play'
      const sign = me.team === 'A' ? 1 : -1
      const hl = match.length / 2
      match.ball.owner = null
      match.ball.x = 0
      match.ball.y = 0.08
      match.ball.z = sign * (hl - 0.03)
      match.ball.vx = 0
      match.ball.vy = 0
      match.ball.vz = sign * 8
      match.ball.lastTouch = { id: me.id, team: me.team, t: match.elapsed }
      if (msg.assist) {
        const mate = match.players.find((p) => p.team === me.team && p.id !== me.id)
        if (mate) match.ball.lastPass = { id: mate.id, team: mate.team, t: match.elapsed }
      }
      step(match, 1 / 30)
      return
    }
    if (msg.t === 'hook-end' && process.env.ALLOW_TEST_HOOKS === '1' && conn.matchId) {
      const live = matches.get(conn.matchId)
      if (!live || live.done) return
      live.match.clock = 0
      live.match.phase = 'fulltime'
      live.match.over = true
      finish(live)
    }
  }

  function attach(ws, user) {
    const prev = connOf(user.id)
    if (prev && prev.ws !== ws) {
      prev.alive = false
      try { prev.ws.close() } catch { /* already gone */ }
    }
    const conn = {
      ws,
      user,
      queue: prev?.queue || null,
      queueAt: prev?.queueAt || null,
      roomCode: prev?.roomCode || null,
      matchId: prev?.matchId || null,
      wantGoalie: !!prev?.wantGoalie,
      alive: true,
    }
    online.set(Number(user.id), conn)
    if (prev?.queue) {
      const list = queues.get(prev.queue) || []
      const idx = list.indexOf(prev)
      if (idx >= 0) list[idx] = conn
    }
    clearTimeout(roomGrace.get(Number(user.id)))
    roomGrace.delete(Number(user.id))
    if (conn.matchId && matches.has(conn.matchId)) {
      const live = matches.get(conn.matchId)
      live.sockets.add(ws)
      const you = live.match.players.find((p) => p.id === String(user.id))
      if (you) send(ws, { t: 'start', you: { id: you.id, team: you.team, goalie: you.goalie }, snap: snapshot(live.match) })
    } else {
      let room = conn.roomCode && rooms.get(conn.roomCode)
      if (!room || room.started) room = roomForUser(user.id)
      if (room && !room.started) {
        conn.roomCode = room.code
        if (sameId(room.hostId, user.id)) room.hostId = Number(user.id)
        send(ws, roomView(room))
      } else if (prev?.roomCode) {
        conn.roomCode = null
        send(ws, { t: 'left' })
      }
    }
    send(ws, { t: 'ready' })
    void (async () => {
      await ensureClubParty(conn)
      await restoreParty(conn)
    })()
    ws.on('message', (buf) => {
      let msg
      try { msg = JSON.parse(String(buf)) } catch { return }
      onMessage(conn, msg).catch((err) => {
        console.error(err)
        fail(conn, 'Something went wrong.')
      })
    })
    ws.on('close', () => {
      if (!conn.alive) return
      if (connOf(user.id) !== conn) return
      leaveQueue(conn)
      if (conn.matchId && matches.has(conn.matchId)) {
        const live = matches.get(conn.matchId)
        live.sockets.delete(ws)
        const p = live.match.players.find((item) => item.id === String(user.id))
        if (p) {
          p.cmd.mx = 0
          p.cmd.mz = 0
          p.cmd.sprint = false
        }
      } else if (conn.roomCode) {
        scheduleRoomDrop(user.id, conn.roomCode)
      }
      if (conn.watching) matches.get(conn.watching)?.watchers?.delete(conn.ws)
      online.delete(Number(user.id))
    })
  }

  async function openChallenge({ fromClub, toClub, ownerId, mode, minutes, goalies }) {
    let code = randomCode()
    for (let i = 0; i < 8 && rooms.has(code); i++) code = randomCode()
    const owner = await fresh(ownerId)
    const room = {
      code,
      mode,
      minutes,
      hostId: Number(ownerId),
      clubId: fromClub.id,
      clubName: fromClub.name,
      clubLogo: fromClub.logo || null,
      awayClubId: toClub.id,
      awayName: toClub.name,
      awayLogo: toClub.logo || null,
      practice: false,
      goalies: useGoalies(mode, goalies),
      versus: true,
      players: [{ ...owner, wantGoalie: false, ready: true, side: 'A' }],
      invites: [],
      started: false,
    }
    rooms.set(code, room)
    const conn = connOf(ownerId)
    if (conn && !conn.matchId) {
      leaveQueue(conn)
      leaveRoom(conn)
      conn.roomCode = code
      sendRoom(room)
    }
    return room
  }

  return { attach, tick, pushNote, deliver, online, rooms, openChallenge, refreshClub, presence, setReplayAuth, listLive }
}
