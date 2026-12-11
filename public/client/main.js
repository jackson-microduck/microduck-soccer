import { createWorld, graphicsIsLow } from './world.js'
import { badgeDataUrl, mountLogoStudio, safeLogo } from './logo.js'
import { cheerCrowd, musicEnabled, oohCrowd, playGoal, playKick, playQuack, playWhistle, setMusicEnabled, setMuted, setVolume, soundLevel, startCrowd, startMenu, stopAudio, stopMenu, unlockAudio } from './audio.js'
import { GOAL_H, GOAL_W, MODES, cameraMove, rankFor } from '/shared/game.js'
import { thumbVector } from './thumb.js'

const app = document.getElementById('app')
const matchEl = document.getElementById('match')
const stage = document.getElementById('stage')
const helpEl = document.getElementById('help')
const banner = document.getElementById('banner')
const pad = document.getElementById('pad')

const state = {
  me: null,
  screen: 'loading',
  error: '',
  club: null,
  notes: [],
  directory: { q: '', players: [], total: 0, status: '' },
  profile: null,
  room: null,
  queue: null,
  match: null,
  snap: null,
  result: null,
  you: null,
  pendingNote: null,
  color: '#ff6a1a',
  mode: '1v1',
  minutes: 3,
  clubOnly: false,
  practice: false,
  difficulty: 'easy',
  botGoalie: false,
  goalies: true,
  owned: [],
  joined: [],
  ranks: null,
  toast: '',
  firstPerson: false,
  party: null,
  nicks: {},
  chatOpen: false,
  chatUnread: 0,
  friendPick: false,
  picked: [],
}

const COLORS = ['#ff6a1a', '#2f8cff', '#7bd15c', '#c084fc', '#ffb000', '#1c2430']
const input = { mx: 0, mz: 0, sprint: false, kick: 0, pass: 0, slide: 0, spin: 0, dive: 0, emote: 0, emoteName: 'spin' }
const keys = new Set()
let ws
let world
let camYaw = 0
let joy = { x: 0, y: 0, active: false, sprint: false, id: null, cx: 0, cy: 0 }
let look = { drag: false, held: false, id: null, x: 0 }
let sent = ''
const seenNotes = new Set()
const outbox = []

function hexOk(value) {
  return /^#[0-9a-f]{6}$/i.test(value || '')
}

async function api(url, body, method) {
  const res = await fetch(url, {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data = {}
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = { error: text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240) }
    }
  }
  if (!res.ok) {
    const message = data && typeof data.error === 'string' && data.error
      ? data.error
      : (res.statusText || 'Something went wrong.')
    throw new Error(message)
  }
  return data
}

let replayToken = null
async function replayApi(url, body) {
  const headers = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (replayToken) headers['x-replay-token'] = replayToken
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Something went wrong.')
  return data
}

function forgetReplay() {
  const token = replayToken
  replayToken = null
  if (!token) return
  fetch('/api/replay/lock', { method: 'POST', headers: { 'x-replay-token': token } }).catch(() => {})
}

function toast(text) {
  state.toast = text
  const node = document.createElement('div')
  node.className = 'toast'
  node.setAttribute('role', 'status')
  node.setAttribute('aria-live', 'polite')
  node.textContent = text
  document.body.append(node)
  setTimeout(() => node.remove(), 2200)
}

function connect() {
  if (!state.me) return
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const socket = new WebSocket(`${proto}://${location.host}`)
  ws = socket
  socket.addEventListener('open', () => {
    if (ws !== socket) return
    while (outbox.length) socket.send(JSON.stringify(outbox.shift()))
  })
  socket.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    onNet(msg)
  })
  socket.addEventListener('close', () => {
    if (ws === socket && state.me) setTimeout(connect, 1200)
  })
}

function send(msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg))
  else {
    outbox.push(msg)
    if (outbox.length > 20) outbox.shift()
  }
}

function onNet(msg) {
  if (msg.t === 'error') {
    state.starting = false
    state.error = msg.message
    toast(msg.message)
    if (state.screen === 'lobby') render()
    return
  }
  if (msg.t === 'queue') {
    state.queue = msg.need ? msg : null
    state.room = null
    if (state.screen === 'lobby' || state.screen === 'home') {
      if (msg.need) state.screen = 'lobby'
      render()
    }
    return
  }
  if (msg.t === 'party-open') {
    state.screen = 'party'
    render()
    return
  }
  if (msg.t === 'party') {
    const slot = msg.clubId ? 'clubParty' : 'party'
    if (msg.cleared === 'club') state.clubParty = null
    else if (!msg.clubId && !msg.id) {
      state.party = null
      state.chatOpen = false
    }
    else {
      const prev = state[slot]?.chat?.length || 0
      const next = msg.chat?.length || 0
      const last = msg.chat?.[next - 1]
      const mine = last && (last.id === state.me?.id || last.name === state.me?.username)
      const fresh = !state[slot]
      state[slot] = msg
      if (next > prev && !mine) {
        if (state.screen === 'match' && !state.chatOpen) state.chatUnread += next - prev
        else {
          state.chatOpen = true
          state.chatUnread = 0
        }
      } else if (fresh && next) state.chatOpen = true
    }
    paintPartyDock()
    if (state.screen === 'party') render()
    return
  }
  if (msg.t === 'match-chat') {
    pushMatchChat(msg.name, msg.text)
    return
  }
  if (msg.t === 'room') {
    const packed = JSON.stringify(msg)
    if (packed === state.roomPack) return
    if (state.room?.code !== msg.code) state.difficulty = 'easy'
    state.roomPack = packed
    state.room = msg
    state.queue = null
    const stay = state.screen === 'club' && msg.clubId && !msg.versus
    if (!stay) state.screen = 'lobby'
    state.error = ''
    if (state.pendingNote?.payload?.roomCode && state.pendingNote.payload.roomCode === msg.code) {
      const note = state.pendingNote
      state.pendingNote = null
      api(`/api/notifications/${note.id}/respond`, { action: 'accept' }).then(refreshNotes).catch(() => {})
    } else state.pendingNote = null
    render()
    return
  }
  if (msg.t === 'left') {
    state.room = null
    state.queue = null
    state.starting = false
    state.screen = 'home'
    hideMatch()
    refreshMe().then(() => { if (state.screen === 'home') render() }).catch(() => {})
    render()
    return
  }
  if (msg.t === 'party-invited') {
    toast(msg.name ? `Invited ${msg.name}` : 'Invite sent')
    return
  }
  if (msg.t === 'invited') {
    toast(msg.name ? `Invited ${msg.name}` : 'Invite sent')
    return
  }
  if (msg.t === 'note') {
    incomingNote(msg.note)
    return
  }
  if (msg.t === 'dm') {
    const pop = document.getElementById('dm')
    if (pop && pop.dataset.who === String(msg.fromId)) appendDm({ from_id: msg.fromId, body: msg.text, created_at: msg.at })
    else {
      state.dmUnread = (state.dmUnread || 0) + 1
      state.lastDm = msg
      toast(`${msg.name}: ${msg.text}`)
      if (state.screen === 'home') render()
    }
    return
  }
  if (msg.t === 'feedback-reply') {
    showStaffNote(msg.text)
    return
  }
  if (msg.t === 'start') {
    if (state.screen === 'match') {
      if (msg.snap && state.snap) state.snap = mergeSnap(state.snap, msg.snap)
      else if (msg.snap) state.snap = msg.snap
      if (state.snap) {
        world?.pushSnap(state.snap, currentStick())
        updateHud(state.snap)
      }
      return
    }
    state.pendingStart = msg
    state.pickerFor = msg.snap?.id || state.pickerFor || ''
    const overlay = document.getElementById('scheme-picker')
    if (overlay && !overlay.classList.contains('hidden')) return
    if (localStorage.getItem('md-scheme')) {
      state.pendingStart = null
      applyScheme(chosenScheme())
      enterMatch(msg)
      return
    }
    showSchemePicker()
    return
  }
  if (msg.t === 'snap') {
    const base = state.snap || state.pendingStart?.snap
    if (base && msg.lite) msg = mergeSnap(base, msg)
    if (state.pendingStart) state.pendingStart.snap = msg
    state.snap = msg
    if (msg.matchCode) state.matchCode = msg.matchCode
    if (state.screen === 'match') {
      const ball = msg.ball
      const field = msg.field
      if (msg.phase === 'play' && ball && field && !ball.owner) {
        const mouth = (field.goalW || 0.71) * 0.65
        if (Math.abs(Math.abs(ball.z) - field.length / 2) < 0.4 && Math.abs(ball.x) < mouth) oohCrowd()
      }
      world.pushSnap(msg, currentStick())
      updateHud(msg)
      const me = msg.players.find((p) => p.id === String(state.me.id))
      if (me) camYaw = me.yaw
    }
    return
  }
  if (msg.t === 'events') {
    for (const event of msg.events || []) {
      if (event.type === 'goal') {
        playGoal()
        cheerCrowd()
        world.celebrate({ x: state.snap?.ball?.x || 0, z: state.snap?.ball?.z || 0 })
      } else if (event.type === 'play' || event.type === 'kickoff') playWhistle()
      else if (event.type === 'steal') toast(`${event.by} stole the ball`)
      else if (event.type === 'dodge') toast(`${event.carrier} spun past the tackle`)
      else if (event.type === 'whiff' && event.by === state.me.username) toast('Slide missed — stunned')
    }
    return
  }
  if (msg.t === 'spec') {
    world?.showWatch?.(msg)
    state.viewerOpen = true
    return
  }
  if (msg.t === 'spec-end') {
    toast('That live match ended')
    return
  }
  if (msg.t === 'end') {
    if (msg.matchCode) state.matchCode = msg.matchCode
    state.result = msg
    state.matchId = null
    state.screen = 'results'
    hideMatch()
    refreshMe()
    render()
  }
}

function incomingNote(note) {
  if (!note) return
  state.notes = [note, ...state.notes.filter((item) => item.id !== note.id)]
  if (!seenNotes.has(note.id) && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    seenNotes.add(note.id)
    new Notification('Microduck League', { body: note.body })
  }
  if (note.kind === 'party_invite') showPartyPopup(note)
  if (state.screen === 'home' || state.screen === 'lobby') render()
  else if (state.screen === 'directory') paintDirNotes()
  else if (note.kind !== 'party_invite') toast(note.body)
}

function applyClubs(data) {
  if (!data) return
  if ('club' in data) state.club = data.club
  if (data.owned) state.owned = data.owned
  if (data.joined) state.joined = data.joined
}

function shown(id, name) {
  const key = id != null && id !== '' ? String(id) : ''
  if (key && state.nicks[key]) return state.nicks[key]
  if (name) {
    const hit = state.snap?.players?.find((p) => p.name === name)
    if (hit && state.nicks[String(hit.id)]) return state.nicks[String(hit.id)]
    const known = Object.keys(state.nicks).find((item) => state.nicks[`${item}:name`] === name)
    if (known) return state.nicks[known]
  }
  return name || 'Duck'
}

function rememberNicks(rows) {
  state.nicks = {}
  for (const row of rows || []) {
    state.nicks[String(row.id)] = row.nick
    state.nicks[`${row.id}:name`] = row.username
  }
  world?.setNamer((id, name) => shown(id, name))
}

async function refreshMe() {
  const data = await api('/api/me')
  state.me = data.user
  if (state.me) {
    applyClubs(await api('/api/clubs/mine'))
    const nicks = await api('/api/nicknames')
    rememberNicks(nicks.nicks)
  } else {
    state.club = null
    state.owned = []
    state.joined = []
    state.nicks = {}
  }
}

async function refreshNotes() {
  if (!state.me) return
  const data = await api('/api/notifications')
  state.notes = data.notifications
}

function logoFor(src, letter, color) {
  return safeLogo(src) || badgeDataUrl(letter, color)
}

function render() {
  if (state.screen !== 'home') closePlayers()
  document.body.classList.toggle('playing', state.screen === 'match')
  paintPartyDock()
  if (state.screen === 'match') {
    app.replaceChildren()
    return
  }
  app.replaceChildren(shell())
  const slot = document.getElementById('hero-slot')
  if (slot) {
    stage.className = 'stage-hero'
    slot.appendChild(stage)
    requestAnimationFrame(() => world?.resize())
  }
}

function shell() {
  const root = document.createElement('div')
  root.append(topbar())
  if (state.screen === 'loading') root.append(card(p('Loading the pitch…')))
  else if (!state.me) root.append(authCard())
  else if (state.screen === 'directory') root.append(directoryCard())
  else if (state.screen === 'party') root.append(partyCard())
  else if (state.screen === 'join') root.append(joinCard())
  else if (state.screen === 'friends') root.append(friendsCard())
  else if (state.screen === 'report') root.append(reportCard())
  else if (state.screen === 'settings') root.append(settingsCard())
  else if (state.screen === 'club') root.append(clubCard())
  else if (state.screen === 'ranks') root.append(ranksCard())
  else if (state.screen === 'lobby') root.append(lobbyCard())
  else if (state.screen === 'results') root.append(resultsCard())
  else root.append(homeCard())
  root.append(footer())
  return root
}

function topbar() {
  const bar = document.createElement('div')
  bar.className = 'top'
  const brand = document.createElement('button')
  brand.className = 'brand'
  brand.type = 'button'
  const mark = document.createElement('span')
  mark.className = 'mark'
  mark.textContent = '🦆'
  const words = document.createElement('span')
  const title = document.createElement('b')
  title.textContent = 'Microduck League'
  const sub = document.createElement('small')
  sub.textContent = 'Futsal for tiny robots'
  words.append(title, sub)
  brand.append(mark, words)
  brand.addEventListener('click', () => { state.screen = state.me ? 'home' : 'auth'; render() })
  bar.append(brand)
  if (state.me) {
    const right = document.createElement('div')
    right.className = 'actions'
    const rank = document.createElement('span')
    rank.className = 'pill'
    rank.textContent = `${state.me.rank} · ${state.me.goals}`
    const out = document.createElement('button')
    out.className = 'ghost'
    out.type = 'button'
    out.textContent = 'Log out'
    out.addEventListener('click', logout)
    right.append(rank, out)
    bar.append(right)
  }
  return bar
}

function card(...nodes) {
  const node = document.createElement('section')
  node.className = 'card'
  node.append(...nodes)
  return node
}

function p(text, className) {
  const node = document.createElement('p')
  if (className) node.className = className
  node.textContent = text
  return node
}

function h(tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  return node
}

function footer() {
  const node = document.createElement('p')
  node.className = 'footer'
  node.append('Robot model: Microduck by ')
  const a = document.createElement('a')
  a.href = 'https://github.com/pollen-robotics/microduck_rl'
  a.textContent = 'Pollen Robotics'
  a.target = '_blank'
  a.rel = 'noreferrer'
  node.append(a, '. Meshes are CC BY-NC-SA 4.0, simplified and recolored for this non-commercial fan game. ')
  const lic = document.createElement('a')
  lic.href = 'https://creativecommons.org/licenses/by-nc-sa/4.0/'
  lic.textContent = 'License'
  lic.target = '_blank'
  lic.rel = 'noreferrer'
  node.append(lic, '.')
  return node
}

function authCard() {
  const box = card()
  box.append(h('h2', state.screen === 'signup' ? 'Make a player' : 'Welcome back'))
  box.append(p(state.screen === 'signup'
    ? 'Pick a username and a password. No email. This stays on the league server as a scrambled password, never the original.'
    : 'Log in with the username you play under. Same Wi-Fi? Your friends can open this same address.'))
  const slot = document.createElement('div')
  slot.id = 'hero-slot'
  box.append(slot)
  const form = document.createElement('form')
  const user = field('Username', 'text', 'username')
  const pass = field('Password', 'password', 'current-password')
  form.append(user.label, user.input, pass.label, pass.input)
  if (state.screen === 'signup') {
    form.append(h('label', 'Duck color'))
    form.append(colorRow())
  }
  const err = p(state.error, 'error')
  const submit = document.createElement('button')
  submit.className = 'primary'
  submit.type = 'submit'
  submit.textContent = state.screen === 'signup' ? 'Create player' : 'Log in'
  const swap = document.createElement('button')
  swap.type = 'button'
  swap.className = 'ghost'
  swap.textContent = state.screen === 'signup' ? 'I already play' : 'New player'
  swap.addEventListener('click', () => {
    state.screen = state.screen === 'signup' ? 'auth' : 'signup'
    state.error = ''
    render()
  })
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    state.error = ''
    try {
      const path = state.screen === 'signup' ? '/api/signup' : '/api/login'
      const data = await api(path, { username: user.input.value, password: pass.input.value, color: state.color })
      state.me = data.user
      state.screen = 'home'
      await refreshNotes()
      await loadStaffNotes()
      connect()
      render()
    } catch (err) {
      state.error = err.message
      render()
    }
  })
  const row = document.createElement('div')
  row.className = 'actions'
  row.append(submit, swap)
  form.append(err, row)
  box.append(form)
  return box
}

function field(label, type, auto) {
  const lab = document.createElement('label')
  lab.textContent = label
  const inputEl = document.createElement('input')
  inputEl.type = type
  inputEl.required = true
  inputEl.maxLength = type === 'password' ? 72 : 16
  inputEl.autocomplete = auto
  return { label: lab, input: inputEl }
}

function colorRow() {
  const row = document.createElement('div')
  row.className = 'swatches'
  for (const color of COLORS) {
    const b = document.createElement('button')
    b.type = 'button'
    const colorName = { '#ff6a1a': 'orange', '#2f8cff': 'blue', '#7bd15c': 'green', '#c084fc': 'purple', '#ffb000': 'gold', '#1c2430': 'ink' }[color] || 'color'
    b.className = `swatch${color === state.color ? ' on' : ''}`
    b.style.background = color
    b.setAttribute('aria-label', `Duck color ${colorName}`)
    b.setAttribute('aria-pressed', color === state.color ? 'true' : 'false')
    b.addEventListener('click', () => { state.color = color; render() })
    row.append(b)
  }
  return row
}

function homeCard() {
  const wrap = document.createElement('div')
  wrap.className = 'layout'
  const hero = card()
  hero.append(h('h2', `Hey ${state.me.username}`))
  if (state.dmUnread) {
    hero.append(button(`${state.dmUnread} new message${state.dmUnread === 1 ? '' : 's'}`, 'primary', () => {
      state.dmUnread = 0
      if (state.lastDm) openDm({ id: state.lastDm.fromId, username: state.lastDm.name })
    }))
  }
  if ((state.me.matches || 0) < 1) hero.append(p('New here? Tap Play a Match. The ball sticks to your feet. Slide to take it.'))
  hero.append(p('Pick the size and length, then start. Hold kick and drag down for power.', 'muted'))
  const slot = document.createElement('div')
  slot.id = 'hero-slot'
  const actions = document.createElement('div')
  actions.className = 'actions home-actions'
  actions.append(
    button('Play a Match', 'primary big', openLobby),
    button('Club', 'ghost', () => { state.screen = 'club'; state.askedClub = 0; render() }),
    button('Friends', 'ghost', () => { state.screen = 'friends'; loadFriends(); render() }),
    button('Players', 'ghost', openPlayers),
    button('Ranks', 'ghost', () => { state.screen = 'ranks'; loadRanks(); render() }),
    button('Report', 'ghost', () => { state.screen = 'report'; loadReportNames(); render() }),
    button('Account', 'ghost', () => { state.screen = 'settings'; render() }),
    button('Controls', 'ghost', () => openHelp(hero)),
    button('Party', 'ghost', () => { state.screen = 'party'; loadFriends(); render() }),
    button('Join room code', 'ghost', () => { state.screen = 'join'; render() }),
  )
  hero.append(slot, actions)
  const season = card()
  season.append(h('h3', state.me.rank))
  season.append(p(`${state.me.goals} goals`, 'muted'))
  const stats = document.createElement('div')
  stats.className = 'stats'
  for (const [n, label] of [
    [state.me.matches, 'Played'],
    [state.me.wins, 'Wins'],
    [state.me.losses, 'Losses'],
    [state.me.goals, 'Goals'],
    [state.me.assists, 'Assists'],
    [state.me.draws, 'Draws'],
  ]) stats.append(stat(n, label))
  season.append(stats)
  const club = card()
  club.append(h('h3', 'Club'))
  if (state.club) {
    const row = document.createElement('div')
    row.className = 'member'
    row.append(logoImg(state.club.logo, state.club.name, '#ff6a1a'))
    const text = document.createElement('div')
    text.className = 'grow'
    const name = document.createElement('b')
    name.textContent = state.club.name
    text.append(name, p(`Code ${state.club.code} · ${state.club.members.length} players`, 'muted'))
    row.append(text)
    club.append(row)
  } else club.append(p('No club yet. Make one and invite friends from Friends.'))
  club.append(button(state.club ? 'Open club' : 'Create a club', 'ghost', () => { state.screen = 'club'; render() }))
  const notes = card()
  notes.append(h('h3', 'Invites'))
  notes.append(alertsButton())
  if (!state.notes.length) notes.append(p('No invites waiting.', 'muted'))
  for (const note of state.notes) notes.append(noteCard(note))
  const feedback = card()
  feedback.append(h('h3', 'Feedback'))
  const note = document.createElement('textarea')
  note.maxLength = 500
  note.placeholder = 'Map bugs or anything else'
  feedback.append(note, button('Send feedback', 'primary', async () => {
    try {
      await api('/api/feedback', { text: note.value, matchCode: state.matchCode || '' })
      note.value = ''
      toast('Feedback sent')
    } catch (err) { toast(err.message) }
  }))
  wrap.append(hero, season, club, notes, feedback)
  const viewer = document.createElement('div')
  viewer.className = 'home-viewer'
  viewer.append(button('Match Viewer', 'ghost', () => openReplayViewer()))
  wrap.append(viewer)
  return wrap
}

function onlineDot(on) {
  const dot = document.createElement('span')
  dot.className = on ? 'dot on' : 'dot'
  return dot
}

function appendDm(line) {
  const log = document.getElementById('dm-log')
  if (!log) return
  const row = document.createElement('div')
  const mine = line.from_id === state.me?.id
  row.textContent = `${mine ? 'You' : 'Them'}: ${line.body}`
  log.append(row)
  log.scrollTop = log.scrollHeight
}

async function openDm(player) {
  if (!player || player.id === state.me?.id) return
  let pop = document.getElementById('dm')
  if (!pop) {
    pop = document.createElement('div')
    pop.id = 'dm'
    document.body.append(pop)
  }
  state.dmUnread = 0
  pop.dataset.who = String(player.id)
  pop.replaceChildren()
  const title = document.createElement('b')
  title.textContent = shown(player.id, player.username || player.name)
  const log = document.createElement('div')
  log.className = 'chat-log'
  log.id = 'dm-log'
  const input = document.createElement('input')
  input.maxLength = 200
  input.placeholder = 'Message'
  input.setAttribute('aria-label', 'Message')
  const sendDm = async () => {
    const text = input.value.trim()
    if (!text) return
    input.value = ''
    try {
      const data = await api('/api/messages', { id: player.id, text })
      log.replaceChildren()
      for (const line of data.messages || []) appendDm(line)
    } catch (err) { toast(err.message) }
  }
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDm() })
  pop.append(title, log, input, button('Send message', 'primary', sendDm), button('Close', 'ghost', () => pop.remove()))
  try {
    const data = await api(`/api/messages/${player.id}`)
    for (const line of data.messages || []) appendDm(line)
  } catch (err) { toast(err.message) }
}

function showStaffNote(text) {
  let bar = document.getElementById('staff-note')
  if (!bar) {
    bar = document.createElement('div')
    bar.id = 'staff-note'
    document.body.append(bar)
  }
  bar.replaceChildren()
  const body = document.createElement('p')
  body.textContent = text
  const row = document.createElement('div')
  row.className = 'actions'
  for (const label of ['Thanks!', 'Got it', 'Still broken']) {
    row.append(button(label, 'ghost', async () => {
      try {
        await api('/api/feedback/respond', { text: label })
        bar.remove()
      } catch (err) { toast(err.message) }
    }))
  }
  bar.append(body, row)
}

async function loadStaffNotes() {
  if (!state.me) return
  try {
    const data = await api('/api/feedback/mine')
    if (data.replies?.length) showStaffNote(data.replies[0].text)
  } catch { /* notes can wait */ }
}

let playersTimer = null
function closePlayers() {
  clearInterval(playersTimer)
  playersTimer = null
  state.playerCache = null
  document.getElementById('players-panel')?.remove()
}
async function paintPlayers() {
  const list = document.querySelector('#players-panel .players-list')
  if (!list || !state.me) return
  try {
    if (!state.playerCache) {
      const data = await api('/api/players/all')
      state.playerCache = data.players || []
    }
    if (!document.getElementById('players-panel')) return
    const q = (state.playerQuery || '').trim().toLowerCase()
    const players = state.playerCache.filter((player) => !q || player.username.toLowerCase().includes(q))
    list.replaceChildren()
    if (!players.length) {
      list.append(p('No players yet.', 'muted'))
      return
    }
    for (const player of players) {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'person'
      const text = document.createElement('div')
      text.className = 'grow'
      const name = document.createElement('b')
      name.append(onlineDot(player.online), document.createTextNode(player.username))
      const meta = document.createElement('div')
      meta.className = 'muted'
      const status = document.createElement('span')
      status.className = player.online ? 'status on' : 'status off'
      status.textContent = player.online ? 'Online' : 'Offline'
      meta.append(status, document.createTextNode(` · ${player.rank} · ${player.goals} goals`))
      text.append(name, meta)
      row.append(text)
      row.addEventListener('click', () => openPlayer(player))
      list.append(row)
    }
  } catch (err) {
    if (document.getElementById('players-panel')) list.replaceChildren(p(err.message, 'muted'))
  }
}
function openPlayers() {
  closePlayers()
  const pop = document.createElement('div')
  pop.id = 'players-panel'
  const head = document.createElement('div')
  head.className = 'players-head'
  const filter = document.createElement('input')
  filter.placeholder = 'Find a player'
  filter.addEventListener('input', () => { state.playerQuery = filter.value; paintPlayers() })
  head.append(h('h3', 'Players'), button('Close', 'ghost', closePlayers))
  pop.append(filter)
  const list = document.createElement('div')
  list.className = 'players-list'
  pop.append(head, list)
  document.body.append(pop)
  paintPlayers()
  playersTimer = setInterval(() => { state.playerCache = null; paintPlayers() }, 3000)
}

function openPlayer(player) {
  if (!player) return
  if (Number(player.id) === Number(state.me?.id)) {
    toast('That is you')
    return
  }
  let pop = document.getElementById('player-menu')
  if (!pop) {
    pop = document.createElement('div')
    pop.id = 'player-menu'
    document.body.append(pop)
  }
  pop.replaceChildren()
  const title = document.createElement('b')
  title.append(onlineDot(player.online), document.createTextNode(shown(player.id, player.username)))
  const nick = document.createElement('input')
  nick.maxLength = 16
  nick.placeholder = 'Private nickname'
  nick.value = state.nicks[String(player.id)] || ''
  const friendButtons = []
  if (player.friend === 'pending') {
    friendButtons.push(button('Unsend request', 'ghost', async () => {
      try {
        await api('/api/friends/cancel', { id: player.id })
        player.friend = 'none'
        toast('Request unsent')
        pop.remove()
      } catch (err) { toast(err.message) }
    }))
  } else if (player.friend === 'incoming') {
    friendButtons.push(button('Accept friend', 'primary', async () => {
      try {
        await api('/api/friends', { username: player.username })
        player.friend = 'accepted'
        toast(`You and ${player.username} are friends`)
        pop.remove()
      } catch (err) { toast(err.message) }
    }))
  } else if (player.friend !== 'accepted') {
    friendButtons.push(button('Add friend', 'ghost', async () => {
      try {
        const data = await api('/api/friends', { username: player.username })
        player.friend = data.accepted ? 'accepted' : 'pending'
        toast(data.accepted ? `You and ${player.username} are friends` : `Asked ${player.username}`)
        pop.remove()
      } catch (err) { toast(err.message) }
    }))
  }
  pop.append(
    title,
    button('Message', 'primary', () => { pop.remove(); openDm(player) }),
    ...friendButtons,
    button(player.inMatch ? 'Request to join match' : 'Invite to match', 'ghost', () => {
      send(player.inMatch ? { t: 'join-player', id: player.id } : { t: 'invite-match', id: player.id })
      pop.remove()
    }),
    button('Invite to party', 'ghost', () => { send({ t: 'party-invite', id: player.id }); pop.remove() }),
    nick,
    button('Save nickname', 'ghost', async () => {
      try {
        const data = await api('/api/nicknames', { username: player.username, nick: nick.value })
        rememberNicks(data.nicks)
        pop.remove()
        render()
        toast(nick.value.trim() ? 'Nickname saved' : 'Nickname cleared')
      } catch (err) { toast(err.message) }
    }),
    button('Close', 'ghost', () => pop.remove()),
  )
}

function partyChat() {
  const wrap = document.createElement('div')
  wrap.className = 'chat-box'
  wrap.append(h('h3', 'Club party chat'))
  const log = document.createElement('div')
  log.className = 'chat-log'
  for (const line of state.party?.chat || []) {
    const row = document.createElement('div')
    const who = document.createElement('b')
    who.textContent = shown(line.id, line.name)
    row.append(who, document.createTextNode(` ${line.text}`))
    log.append(row)
  }
  if (!log.childNodes.length) log.append(p('Say something to your club.', 'muted'))
  const inputEl = document.createElement('input')
  inputEl.maxLength = 80
  inputEl.placeholder = 'Party chat'
  inputEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const text = inputEl.value.trim()
    if (!text) return
    send({ t: 'party-say', text })
    inputEl.value = ''
  })
  wrap.append(log, inputEl)
  return wrap
}

function activeChat() {
  if (state.screen === 'club' && state.clubParty?.id) return state.clubParty
  if (state.party?.id && !state.party.clubId) return state.party
  return null
}

function paintPartyDock() {
  let dock = document.getElementById('party-dock')
  const chat = activeChat()
  if (!chat) {
    dock?.remove()
    return
  }
  if (!dock) {
    dock = document.createElement('div')
    dock.id = 'party-dock'
    dock.className = 'open'
    document.body.append(dock)
  }
  const keep = dock.querySelector('input')
  const typing = keep && document.activeElement === keep
  const draft = typing ? keep.value : ''
  dock.replaceChildren()
  if (!chat.clubId) {
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'toggle'
    toggle.textContent = 'Party Chat'
    toggle.addEventListener('click', () => {
      state.chatOpen = !state.chatOpen
      paintPartyDock()
    })
    dock.append(toggle)
    dock.classList.toggle('open', !!state.chatOpen)
    if (!state.chatOpen) return
  } else dock.classList.add('open')
  const panel = document.createElement('div')
  panel.className = 'panel'
  const title = document.createElement('b')
  title.textContent = chat.clubId ? 'Club chat' : 'Party chat'
  const log = document.createElement('div')
  log.className = 'chat-log'
  for (const line of chat.chat || []) {
    const row = document.createElement('div')
    const who = document.createElement('b')
    who.textContent = shown(line.id, line.name)
    row.append(who, document.createTextNode(` ${line.text}`))
    log.append(row)
  }
  if (!log.childNodes.length) log.append(p(chat.clubId ? 'Say something to your club.' : 'Say something to your party.', 'muted'))
  const inputEl = document.createElement('input')
  inputEl.maxLength = 80
  inputEl.placeholder = chat.clubId ? 'Club chat' : 'Party chat'
  inputEl.value = draft
  inputEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const text = inputEl.value.trim()
    if (!text) return
    send({ t: 'party-say', text, club: !!chat.clubId })
    inputEl.value = ''
  })
  panel.append(title, log, inputEl)
  dock.append(panel)
  log.scrollTop = log.scrollHeight
  if (typing) inputEl.focus()
}

function partyCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Party'))
  const party = state.party
  if (!party?.id) {
    box.append(p('You are not in a party. Create one, then invite friends.'))
    box.append(button('Create Party', 'primary', () => send({ t: 'party-create' })))
  } else {
    box.append(p(`${party.members?.length || 1} in the party`))
    const list = document.createElement('div')
    list.className = 'list'
    const leader = Number(party.leaderId) === Number(state.me.id)
    if (leader) box.append(p('You have the crown. Kick or Promote is under each player.', 'muted'))
    else {
      const boss = (party.members || []).find((member) => Number(member.id) === Number(party.leaderId))
      box.append(p(`${boss ? shown(boss.id, boss.name) : 'The leader'} has the crown.`, 'muted'))
    }
    for (const member of party.members || []) {
      const row = document.createElement('div')
      row.className = 'member'
      const name = document.createElement('b')
      const crown = Number(member.id) === Number(party.leaderId) ? '♛ ' : ''
      name.append(onlineDot(member.online), document.createTextNode(`${crown}${shown(member.id, member.name)} · ${member.online ? 'Online' : 'Offline'}`))
      row.append(name)
      if (leader && Number(member.id) !== Number(state.me.id)) {
        row.append(
          button('Kick', 'ghost', () => send({ t: 'party-kick', id: member.id })),
          button('Promote', 'ghost', () => send({ t: 'party-promote', id: member.id })),
        )
      }
      list.append(row)
    }
    box.append(list, button('Leave party', 'ghost', () => {
      if (!confirm('Leave this party?')) return
      state.party = null
      state.chatOpen = false
      paintPartyDock()
      send({ t: 'party-leave' })
      render()
    }))
  }
  box.append(h('h3', 'Invite friends'))
  const friends = state.friends?.list || []
  const waiting = (state.notes || []).filter((note) => note.kind === 'party_invite')
  if (waiting.length) {
    box.append(h('h3', 'Party invites'))
    for (const note of waiting) box.append(noteCard(note))
  }
  if (!friends.length) box.append(p('No friends yet. Add people from Friends, then invite them here.', 'muted'))
  for (const friend of friends) {
    if (party?.members?.some((member) => member.id === friend.id)) continue
    box.append(button(`Invite ${shown(friend.id, friend.username)}`, 'ghost', () => {
      send({ t: 'party-invite', id: friend.id })
    }))
  }
  return box
}

function joinCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Join a room'))
  box.append(p('The host taps their room code to copy it, then sends it to you.'))
  const code = document.createElement('input')
  code.maxLength = 6
  code.placeholder = 'Room code'
  code.setAttribute('aria-label', 'Room code')
  box.append(code, button('Join', 'primary', () => {
    const value = code.value.trim().toUpperCase()
    if (!value) return
    state.screen = 'lobby'
    render()
    send({ t: 'join', code: value })
  }))
  return box
}

function showPartyPopup(note) {
  const old = document.getElementById('party-pop')
  old?.remove()
  const pop = document.createElement('div')
  pop.id = 'party-pop'
  const title = document.createElement('b')
  title.textContent = note.body || 'Party invite'
  const hint = document.createElement('div')
  hint.textContent = 'Hold to accept'
  const bar = document.createElement('span')
  pop.append(title, hint, bar)
  document.body.append(pop)
  let timer = 0
  let hold = 0
  const dismiss = () => {
    clearInterval(hold)
    clearTimeout(timer)
    pop.remove()
  }
  timer = setTimeout(dismiss, 10000)
  const start = (e) => {
    e.preventDefault()
    const began = performance.now()
    hold = setInterval(() => {
      const pct = Math.min(1, (performance.now() - began) / 700)
      bar.style.width = `${pct * 100}%`
      if (pct >= 1) {
        dismiss()
        send({ t: 'party-join', id: note.payload?.partyId })
        api(`/api/notifications/${note.id}/respond`, { action: 'accept' }).then(refreshNotes).catch(() => {})
        toast('Joined the party')
      }
    }, 30)
  }
  const stop = () => {
    clearInterval(hold)
    bar.style.width = '0'
  }
  pop.addEventListener('pointerdown', start)
  pop.addEventListener('pointerup', stop)
  pop.addEventListener('pointerleave', stop)
  pop.addEventListener('pointercancel', stop)
}

function settingsCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Account'))
  box.append(p('Your stats, clubs, and friends stay on this account. Usernames stay unique.'))
  const name = document.createElement('input')
  name.maxLength = 16
  name.value = state.me.username
  const pass = document.createElement('input')
  pass.type = 'password'
  pass.placeholder = 'Current password'
  const next = document.createElement('input')
  next.type = 'password'
  next.placeholder = 'New password'
  box.append(name, pass, button('Save username', 'primary', async () => {
    try {
      const data = await api('/api/me/username', { username: name.value, password: pass.value })
      state.me = data.user
      toast('Username saved')
    } catch (err) { toast(err.message) }
  }), next, button('Save password', 'ghost', async () => {
    try {
      await api('/api/me/password', { current: pass.value, next: next.value })
      next.value = ''
      toast('Password saved')
    } catch (err) { toast(err.message) }
  }))
  const sound = document.createElement('label')
  sound.textContent = localStorage.getItem('md-mute') === '1' ? 'Sound off' : `Volume ${Math.round(soundLevel() * 100)}%`
  const vol = document.createElement('input')
  vol.type = 'range'
  vol.min = '0'
  vol.max = '1'
  vol.step = '0.05'
  vol.value = String(soundLevel())
  vol.addEventListener('input', () => {
    setVolume(vol.value)
    sound.textContent = `Volume ${Math.round(soundLevel() * 100)}%`
  })
  box.append(sound, vol, button(localStorage.getItem('md-mute') === '1' ? 'Sound off' : 'Sound on', 'ghost', () => {
    setMuted(localStorage.getItem('md-mute') !== '1')
    render()
  }), button(musicEnabled() ? 'Music on' : 'Music off', 'ghost', () => {
    const nextOn = !musicEnabled()
    setMusicEnabled(nextOn)
    toast(nextOn ? 'Music on' : 'Music off')
    render()
  }))
  return box
}

function stat(n, label) {
  const node = document.createElement('div')
  node.className = 'stat'
  const b = document.createElement('b')
  b.textContent = String(n)
  const s = document.createElement('span')
  s.textContent = label
  node.append(b, s)
  return node
}

function button(text, className, onClick) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = className
  node.textContent = text
  node.addEventListener('click', onClick)
  return node
}

function alertsButton() {
  if (typeof Notification === 'undefined') return p('This browser does not show desktop alerts. Invites still appear here.', 'muted')
  if (Notification.permission === 'granted') return p('Match alerts are on while this page is open.', 'muted')
  return button('Allow match alerts', 'ghost', async () => {
    const result = await Notification.requestPermission()
    toast(result === 'granted' ? 'Alerts on' : 'Alerts stayed off')
    render()
  })
}

function noteCard(note) {
  const node = document.createElement('article')
  node.className = 'note'
  const text = document.createElement('div')
  text.className = 'grow'
  const body = document.createElement('b')
  body.textContent = note.body
  text.append(body)
  const others = note.payload?.others || []
  const extra = document.createElement('div')
  extra.className = 'muted'
  if (note.kind === 'match_invite') {
    extra.textContent = others.length
      ? `Also invited: ${others.join(', ')}. ${note.payload.mode} · ${note.payload.minutes} min.`
      : `You are the only one invited this round. ${note.payload.mode} · ${note.payload.minutes} min.`
  } else if (note.kind === 'club_challenge') {
    extra.textContent = 'Club challenge. Accept to open the match, or decline.'
  } else if (note.kind === 'club_match') {
    extra.textContent = `${note.payload.mode} · ${note.payload.minutes} min. Accept to join the room.`
  } else if (note.kind === 'club_challenge_result') {
    extra.textContent = 'Challenge update'
  } else if (note.kind === 'friend_request') {
    extra.textContent = 'Friend request. Accept to add them to your friends list.'
  } else if (note.kind === 'party_invite') {
    extra.textContent = 'Party invite. Accept to join their party.'
  } else extra.textContent = 'Club invite'
  text.append(extra)
  const actions = document.createElement('div')
  actions.append(
    button('Accept', 'primary', () => acceptNote(note)),
    button('Decline', 'ghost', () => declineNote(note)),
  )
  node.append(text, actions)
  return node
}

async function acceptNote(note) {
  if (note.kind === 'party_invite') {
    send({ t: 'party-join', id: note.payload.partyId })
    api(`/api/notifications/${note.id}/respond`, { action: 'accept' }).then(refreshNotes).catch(() => {})
    return
  }
  if (note.kind === 'match_invite' || note.kind === 'club_match') {
    if (note.kind === 'match_invite') state.pendingNote = note
    else api(`/api/notifications/${note.id}/respond`, { action: 'accept' }).then(refreshNotes).catch(() => {})
    state.screen = 'lobby'
    render()
    send({ t: 'join', code: note.payload.roomCode })
    return
  }
  try {
    const data = await api(`/api/notifications/${note.id}/respond`, { action: 'accept' })
    state.me = data.user
    applyClubs(data)
    await refreshMe()
    await refreshNotes()
    if (data.roomCode) {
      state.screen = 'lobby'
      render()
      send({ t: 'join', code: data.roomCode })
      return
    }
    render()
  } catch (err) {
    toast(err.message)
  }
}

async function declineNote(note) {
  await api(`/api/notifications/${note.id}/respond`, { action: 'decline' })
  await refreshNotes()
  render()
}

function directoryCard() {
  const box = card()
  box.classList.add('span-2')
  box.append(h('h2', 'Player directory'))
  box.append(p('Search the server by username. You can see rank, stats, and club. Passwords stay hidden.'))
  const search = document.createElement('input')
  search.type = 'search'
  search.placeholder = 'Find a friend'
  suggestFriends(search)
  search.value = state.directory.q
  search.addEventListener('input', () => {
    state.directory.q = search.value
    loadDirectory()
  })
  const status = p(state.directory.status, 'muted')
  status.id = 'dir-status'
  const notes = document.createElement('div')
  notes.id = 'dir-notes'
  const list = document.createElement('div')
  list.id = 'dir-list'
  list.className = 'list'
  box.append(search, status, notes, list)
  paintDirList()
  paintDirNotes()
  if (state.profile) box.append(profilePanel(state.profile))
  return box
}

let directoryTimer
function paintDirList() {
  const list = document.getElementById('dir-list')
  if (!list) return
  const status = document.getElementById('dir-status')
  if (status) status.textContent = state.directory.status || ''
  list.replaceChildren()
  if (!state.directory.players.length) {
    list.append(p(state.directory.q ? 'No ducks with that name.' : 'No players yet.', 'muted'))
    return
  }
  for (const player of state.directory.players) list.append(personButton(player))
}

function paintDirNotes() {
  const box = document.getElementById('dir-notes')
  if (!box) return
  box.replaceChildren()
  for (const note of state.notes || []) {
    if (note.kind === 'party_invite') continue
    box.append(noteCard(note))
  }
}

function loadDirectory() {
  clearTimeout(directoryTimer)
  directoryTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/players?q=${encodeURIComponent(state.directory.q)}`)
      state.directory.players = data.players
      state.directory.total = data.total
      state.directory.status = `${data.total} player${data.total === 1 ? '' : 's'}`
    } catch (err) {
      state.directory.status = err.message
    }
    if (state.screen === 'directory') paintDirList()
    if (state.screen === 'friends') {
      const list = document.getElementById('friend-list')
      if (list) paintFriends(list)
    }
  }, 200)
}

function personButton(player) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = 'person'
  node.append(logoImg(player.club?.logo, player.username, player.color))
  const text = document.createElement('div')
  text.className = 'grow'
  const name = document.createElement('b')
  name.append(onlineDot(player.online), document.createTextNode(shown(player.id, player.username)))
  const meta = document.createElement('div')
  meta.className = 'muted'
  meta.textContent = `${player.rank} · ${player.goals} goals · ${player.club ? player.club.name : 'No club'}`
  text.append(name, meta)
  node.append(text)
  node.addEventListener('click', () => openPlayer(player))
  return node
}

function profilePanel(player) {
  const box = document.createElement('div')
  box.className = 'card'
  box.append(h('h3', shown(player.id, player.username)))
  box.append(p(`${player.rank} · ${player.goals} goals`))
  const stats = document.createElement('div')
  stats.className = 'stats'
  for (const [n, label] of [[player.goals, 'Goals'], [player.assists, 'Assists'], [player.wins, 'Wins'], [player.losses, 'Losses'], [player.matches, 'Played']]) {
    stats.append(stat(n, label))
  }
  box.append(stats)
  if (player.club) {
    const row = document.createElement('div')
    row.className = 'member'
    row.append(logoImg(player.club.logo, player.club.name, '#ff6a1a'))
    const name = document.createElement('b')
    name.textContent = player.club.name
    row.append(name)
    box.append(row)
  }
  if (player.id !== state.me.id && player.friend !== 'accepted') {
    const incoming = player.friend === 'incoming'
    const waiting = player.friend === 'pending'
    box.append(button(incoming ? 'Accept friend' : waiting ? 'Request sent' : 'Add friend', incoming ? 'primary' : 'ghost', async () => {
      if (waiting) return
      try {
        const data = await api('/api/friends', { username: player.username })
        toast(data.accepted || incoming ? `You and ${player.username} are friends` : `Asked ${player.username}`)
        player.friend = 'accepted'
        loadDirectory()
        if (state.screen === 'directory') paintDirList()
      } catch (err) { toast(err.message) }
    }))
  }
  if (state.club && state.club.ownerId === state.me.id && player.id !== state.me.id) {
    box.append(button(`Invite to ${state.club.name}`, 'primary', async () => {
      try {
        await api('/api/clubs/invites', { username: player.username })
        toast(`Invited ${player.username}`)
      } catch (err) { toast(err.message) }
    }))
  }
  return box
}

function logoImg(src, name, color) {
  const img = document.createElement('img')
  img.className = 'logo'
  img.alt = ''
  img.src = logoFor(src, name, hexOk(color) ? color : '#ff6a1a')
  return img
}

function clubList(title, rows, empty) {
  const block = document.createElement('div')
  block.append(h('h3', title))
  if (!rows.length) {
    block.append(p(empty, 'muted'))
    return block
  }
  const list = document.createElement('div')
  list.className = 'list'
  for (const club of rows) {
    const row = document.createElement('div')
    row.className = `member${state.club && state.club.id === club.id ? ' you' : ''}`
    row.append(logoImg(club.logo, club.name, '#ff6a1a'))
    const info = document.createElement('div')
    info.className = 'grow'
    const name = document.createElement('b')
    name.textContent = club.name
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = state.club && state.club.id === club.id ? 'Active club' : club.role === 'owner' ? 'You own this' : 'Joined'
    info.append(name, meta)
    const actions = document.createElement('div')
    actions.className = 'actions'
    if (!state.club || state.club.id !== club.id) {
      actions.append(button('Switch', 'ghost', async () => {
        try {
          applyClubs(await api('/api/clubs/active', { id: club.id }))
          await refreshMe()
          render()
        } catch (err) { toast(err.message) }
      }))
    }
    actions.append(button('Leave', 'danger', async () => {
      try {
        applyClubs(await api('/api/clubs/leave', { clubId: club.id }))
        await refreshMe()
        render()
      } catch (err) { toast(err.message) }
    }))
    row.append(info, actions)
    list.append(row)
  }
  block.append(list)
  return block
}

function clubCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Clubs'))
  box.append(p('You can own up to 8 clubs and join as many as you like. The active club is the one invites, the logo, and club matches use.'))
  box.append(clubList('Clubs I own', state.owned, 'You do not own a club yet.'))
  box.append(clubList('Clubs I’ve joined', state.joined, 'You have not joined a club yet.'))
  if (state.owned.length < 8) {
    const name = document.createElement('input')
    name.maxLength = 24
    name.placeholder = 'New club name'
    const code = document.createElement('input')
    code.maxLength = 8
    code.placeholder = 'Join with a code'
    const err = p(state.error, 'error')
    box.append(h('h3', state.owned.length ? 'Add another club' : 'Start a club'), name, button('Create club', 'primary', async () => {
      try {
        await api('/api/clubs', { name: name.value })
        await refreshMe()
        state.error = ''
        render()
      } catch (err) { state.error = err.message; render() }
    }), code, button('Join with code', 'ghost', async () => {
      try {
        await api('/api/clubs/join', { code: code.value })
        await refreshMe()
        state.error = ''
        render()
      } catch (err) { state.error = err.message; render() }
    }), err)
  }
  if (!state.club) return box
  const head = document.createElement('div')
  head.className = 'member you'
  head.append(logoImg(state.club.logo, state.club.name, '#ff6a1a'))
  const text = document.createElement('div')
  const title = document.createElement('h2')
  title.textContent = state.club.name
  text.append(title, p(`Active · code ${state.club.code} · led by ${state.club.owner}`))
  head.append(text)
  box.append(head, button('Party with Club', 'primary', () => send({ t: 'party-club' })))
  const totals = document.createElement('div')
  totals.className = 'stats'
  const record = state.club.record || { wins: 0, goalsFor: 0, goalsAgainst: 0 }
  totals.append(
    stat(state.club.totals.goals, 'Goals'),
    stat(state.club.totals.wins, 'Player wins'),
    stat(record.wins, 'Club wins'),
    stat((record.goalsFor || 0) - (record.goalsAgainst || 0), 'Goal diff'),
  )
  box.append(totals, h('h3', 'Players'))
  const list = document.createElement('div')
  list.className = 'list'
  state.club.members.forEach((member, index) => {
    const row = document.createElement('div')
    row.className = 'member'
    const place = document.createElement('b')
    place.textContent = String(index + 1)
    const info = document.createElement('div')
    info.className = 'grow'
    const name = document.createElement('b')
    name.append(onlineDot(member.online), document.createTextNode(shown(member.id, member.username)))
    row.addEventListener('click', () => openPlayer({ id: member.id, username: member.username, online: member.online }))
    const meta = document.createElement('div')
    meta.className = 'muted'
    meta.textContent = `${member.rank} · ${member.rating} · ${member.goals}G ${member.assists}A · ${member.wins}-${member.losses}`
    info.append(name, meta)
    row.append(place, info)
    list.append(row)
  })
  box.append(list)
  if (state.club.ownerId === state.me.id) {
    box.append(h('h3', 'Add a player'))
    const who = document.createElement('input')
    who.maxLength = 16
    who.placeholder = 'Their username'
    suggestFriends(who)
    who.autocomplete = 'off'
    box.append(who, button('Invite', 'primary', async () => {
      try {
        await api('/api/clubs/invites', { username: who.value })
        who.value = ''
        toast('Invite sent. They accept it from Home.')
      } catch (err) { toast(err.message) }
    }))
  }
  if (state.club.ownerId === state.me.id) {
    box.append(h('h3', 'Club logo'))
    const studio = document.createElement('div')
    box.append(studio)
    mountLogoStudio(studio, {
      initial: state.club.logo,
      onSave: async (logo) => {
        try {
          const data = await api('/api/clubs/logo', { logo })
          state.club = data.club
          toast('Logo saved')
          render()
        } catch (err) { toast(err.message) }
      },
    })
  }
  box.append(h('h3', 'Club match'))
  if (state.club && state.askedClub !== state.club.id) {
    state.askedClub = state.club.id
    send({ t: 'club-lobby' })
  }
  if (state.room && state.room.clubId === state.club.id && !state.room.versus) {
    box.append(roomCard(card()))
  } else {
    box.append(p('Pick a mode and length, open the match, ready up, then Start. Empty spots fill with practice ducks so the match can begin.'))
    const modes = document.createElement('div')
    modes.className = 'modes'
    for (const mode of ['1v1', '2v2', '3v3']) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = `mode${state.mode === mode ? ' on' : ''}`
      b.textContent = mode
      b.addEventListener('click', () => { state.mode = mode; render() })
      modes.append(b)
    }
    const minutes = document.createElement('div')
    minutes.className = 'modes'
    for (const value of [3, 5]) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = `minute${state.minutes === value ? ' on' : ''}`
      b.textContent = `${value} min`
      b.addEventListener('click', () => { state.minutes = value; render() })
      minutes.append(b)
    }
    box.append(modes, minutes)
    box.append(button('Open club match', 'primary', () => {
      send({
        t: 'host',
        mode: state.mode,
        minutes: state.minutes,
        clubOnly: true,
        practice: true,
        goalies: false,
      })
    }))
  }
  if (state.club.ownerId === state.me.id) {
    box.append(h('h3', 'Challenge another club'))
    const opponent = document.createElement('input')
    opponent.maxLength = 24
    opponent.placeholder = 'Their club name'
    box.append(opponent, p(`Sends a ${state.mode} · ${state.minutes} min challenge. Everyone plays in the field.`, 'muted'))
    box.append(button('Send challenge', 'primary', async () => {
      try {
        await api('/api/clubs/challenge', {
          name: opponent.value,
          mode: state.mode,
          minutes: state.minutes,
          goalies: false,
        })
        toast('Challenge sent')
      } catch (err) { toast(err.message) }
    }))
  }
  return box
}

async function loadFriends() {
  state.friends = { status: 'loading', list: state.friends?.list || [] }
  try {
    const data = await api('/api/friends')
    state.friends = { status: '', list: data.friends, q: state.friends?.q || '' }
  } catch (err) {
    state.friends = { status: err.message, list: [], q: '' }
  }
  if (state.screen === 'friends') render()
}

function friendsCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Friends'))
  box.append(p('Search any player, or leave it blank to see friends you have played with.'))
  box.append(button(state.friendPick ? 'Cancel' : 'Invite to Match', 'ghost', () => {
    state.friendPick = !state.friendPick
    state.picked = []
    render()
  }))
  if (state.friendPick) {
    box.append(p('Pick up to 7 friends.', 'muted'))
    box.append(button('Make Match', 'primary', () => {
      if (!state.picked.length) {
        toast('Pick up to 7 friends.')
        return
      }
      send({ t: 'friend-match', ids: state.picked.slice(0, 7) })
      state.friendPick = false
      state.picked = []
    }))
  }
  const search = document.createElement('input')
  search.type = 'search'
  search.placeholder = 'Search players'
  search.setAttribute('aria-label', 'Search players')
  suggestFriends(search)
  search.value = state.friends?.q || ''
  search.addEventListener('input', () => {
    state.friends = { ...(state.friends || { list: [] }), q: search.value }
    state.directory.q = search.value
    const list = document.getElementById('friend-list')
    if (!search.value.trim()) {
      state.directory.players = []
      state.directory.status = ''
      if (list) paintFriends(list)
      return
    }
    state.directory.status = 'Searching…'
    if (list) paintFriends(list)
    loadDirectory()
  })
  const list = document.createElement('div')
  list.id = 'friend-list'
  list.className = 'list'
  box.append(search)
  if (!state.friends || state.friends.status === 'loading') box.append(p('Loading friends…', 'muted'))
  else if (state.friends.status) box.append(p(state.friends.status, 'error'))
  paintFriends(list)
  box.append(list)
  return box
}

function paintFriends(list) {
  list.replaceChildren()
  const q = (state.friends?.q || '').trim().toLowerCase()
  if (q) {
    if (state.directory.status === 'Searching…' && !state.directory.players.length) {
      list.append(p('Searching…', 'muted'))
      return
    }
    const hits = state.directory.players || []
    if (!hits.length) {
      list.append(p(state.directory.status && state.directory.status !== 'Searching…' ? state.directory.status : 'No accounts match.', 'muted'))
      return
    }
    for (const player of hits) {
      const row = document.createElement('div')
      row.className = 'member'
      const name = document.createElement('b')
      name.append(onlineDot(player.online), document.createTextNode(shown(player.id, player.username)))
      name.addEventListener('click', () => openPlayer(player))
      const meta = document.createElement('span')
      meta.className = 'muted'
      meta.textContent = `${player.online ? 'Online' : 'Offline'} · ${player.rank} · ${player.goals} goals`
      row.append(name, meta)
      if (player.id !== state.me?.id && player.friend === 'accepted') {
        row.append(button(player.inMatch ? 'Request to join match' : 'Invite to match', 'ghost', () => {
          send(player.inMatch ? { t: 'join-player', id: player.id } : { t: 'invite-match', id: player.id })
        }))
        row.append(button('Unfriend', 'ghost', async () => {
          if (!confirm(`Unfriend ${player.username}?`)) return
          try {
            await api('/api/friends/remove', { id: player.id })
            player.friend = 'none'
            await loadFriends()
          } catch (err) { toast(err.message) }
        }))
      } else if (player.id !== state.me?.id && player.friend !== 'accepted') {
        const label = player.friend === 'incoming' ? 'Accept' : player.friend === 'pending' ? 'Unsend' : 'Add friend'
        row.append(button(label, player.friend === 'incoming' ? 'primary' : 'ghost', async () => {
          try {
            if (player.friend === 'pending') {
              await api('/api/friends/cancel', { id: player.id })
              player.friend = 'none'
              toast('Request unsent')
            } else {
              const data = await api('/api/friends', { username: player.username })
              player.friend = data.accepted ? 'accepted' : 'pending'
              toast(data.accepted ? `You and ${player.username} are friends` : `Asked ${player.username}`)
            }
            paintFriends(list)
          } catch (err) { toast(err.message) }
        }))
      }
      list.append(row)
    }
    return
  }
  const rows = (state.friends?.list || []).filter((f) => !q || f.username.toLowerCase().includes(q))
  if (!rows.length) {
    list.append(p('No friends yet. Search for a player above.', 'muted'))
    return
  }
  for (const friend of rows) {
    const row = document.createElement('div')
    row.className = 'member'
    const name = document.createElement('b')
    name.append(onlineDot(friend.online), document.createTextNode(shown(friend.id, friend.username)))
    name.addEventListener('click', () => openPlayer(friend))
    const meta = document.createElement('span')
    meta.className = 'muted'
    const when = friend.lastPlayed ? `Played ${friend.lastPlayed.slice(0, 16).replace('T', ' ')}` : 'No match together yet'
    meta.textContent = `${friend.online ? 'Online' : 'Offline'} · ${when}`
    const picked = state.picked.includes(friend.id)
    row.append(name, meta)
    if (state.friendPick) {
      row.append(button(picked ? 'Selected' : 'Select', picked ? 'primary' : 'ghost', () => {
        if (picked) state.picked = state.picked.filter((id) => id !== friend.id)
        else if (state.picked.length >= 7) toast('You can invite 7 friends.')
        else state.picked = [...state.picked, friend.id]
        paintFriends(list)
      }))
    }
    row.append(button(friend.inMatch ? 'Request to join match' : 'Invite to match', 'ghost', () => {
      send(friend.inMatch ? { t: 'join-player', id: friend.id } : { t: 'invite-match', id: friend.id })
    }))
    row.append(button('Unfriend', 'ghost', async () => {
      if (!confirm(`Unfriend ${friend.username}?`)) return
      try {
        await api('/api/friends/remove', { id: friend.id })
        await loadFriends()
      } catch (err) { toast(err.message) }
    }))
    list.append(row)
  }
}

async function loadReportNames() {
  state.reportNames = []
  try {
    const data = await api('/api/reports/names')
    state.reportNames = data.names || []
  } catch { state.reportNames = [] }
  if (state.screen === 'report') render()
}

function reportCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Report'))
  box.append(p('Report a player from a recent match, or tell us about a map problem.'))
  const names = state.reportNames || []
  const pick = document.createElement('select')
  const blank = document.createElement('option')
  blank.value = ''
  blank.textContent = names.length ? 'Player from a recent match' : 'No recent opponents yet'
  pick.append(blank)
  for (const name of names) {
    const opt = document.createElement('option')
    opt.value = name
    opt.textContent = name
    pick.append(opt)
  }
  const reason = document.createElement('select')
  for (const label of ['Unsportsmanlike', 'Cheating', 'Harassment', 'Other']) {
    const opt = document.createElement('option')
    opt.value = label
    opt.textContent = label
    reason.append(opt)
  }
  const note = document.createElement('textarea')
  note.maxLength = 80
  note.placeholder = 'What happened?'
  const mapNote = document.createElement('textarea')
  mapNote.maxLength = 80
  mapNote.placeholder = 'Map idea or problem'
  box.append(h('h3', 'Player'), pick, reason, note, button('Report player', 'primary', async () => {
    try {
      await api('/api/reports', { kind: 'player', targetName: pick.value, reason: reason.value, body: note.value, matchCode: state.matchCode || '' })
      note.value = ''
      toast('Report sent')
    } catch (err) { toast(err.message) }
  }))
  box.append(h('h3', 'Map'), mapNote, button('Report map', 'ghost', async () => {
    try {
      await api('/api/reports', { kind: 'map', body: mapNote.value, matchCode: state.matchCode || '' })
      mapNote.value = ''
      toast('Map note sent')
    } catch (err) { toast(err.message) }
  }))
  return box
}

async function loadRanks() {
  state.ranks = { status: 'loading' }
  try {
    state.ranks = await api('/api/leaderboards')
  } catch (err) {
    state.ranks = { status: err.message }
  }
  if (state.screen === 'ranks') render()
}

function rankRow(place, title, meta, mine) {
  const row = document.createElement('div')
  row.className = `member${mine ? ' you' : ''}`
  const badge = document.createElement('b')
  badge.textContent = String(place)
  const info = document.createElement('div')
  info.className = 'grow'
  const name = document.createElement('b')
  name.textContent = title
  const sub = document.createElement('div')
  sub.className = 'muted'
  sub.textContent = meta
  info.append(name, sub)
  row.append(badge, info)
  return row
}

function ranksCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Ranks'))
  box.append(p('Rank comes from total goals and never resets. Bots stay off both lists. Club ranks still use wins, then goal difference.'))
  if (!state.ranks || state.ranks.status === 'loading') {
    box.append(p('Loading ranks…', 'muted'))
    return box
  }
  if (state.ranks.status && !state.ranks.players) {
    box.append(p(state.ranks.status, 'error'))
    return box
  }
  const yours = new Set((state.ranks.yourClubs || []).map((club) => club.id))
  box.append(h('h3', 'Top clubs'))
  const clubs = document.createElement('div')
  clubs.className = 'list'
  const clubRows = state.ranks.clubs || []
  if (!clubRows.length) clubs.append(p('No clubs yet.', 'muted'))
  for (const club of clubRows) {
    clubs.append(rankRow(
      club.rank,
      club.name,
      `${club.points} pts · ${club.wins}-${club.draws}-${club.losses} · GD ${club.goalDifference}`,
      yours.has(club.id),
    ))
  }
  box.append(clubs)
  const outside = (state.ranks.yourClubs || []).filter((club) => !clubRows.some((row) => row.id === club.id))
  if (outside.length) {
    box.append(h('h3', 'Your clubs'))
    const mine = document.createElement('div')
    mine.className = 'list'
    for (const club of outside) {
      mine.append(rankRow(club.rank, club.name, `${club.points} pts · GD ${club.goalDifference}`, true))
    }
    box.append(mine)
  }
  box.append(h('h3', 'Top players'))
  const players = document.createElement('div')
  players.className = 'list'
  const playerRows = state.ranks.players || []
  if (!playerRows.length) players.append(p('No players yet.', 'muted'))
  const youInList = playerRows.some((row) => row.id === state.me.id)
  playerRows.forEach((player, i) => {
    players.append(rankRow(
      i + 1,
      `${rankFor(player.goals)} · ${player.username}`,
      `${player.goals} goals · ${player.wins} wins`,
      player.id === state.me.id,
    ))
  })
  if (state.ranks.you && !youInList) {
    const you = state.ranks.you
    players.append(rankRow(you.goals, `${rankFor(you.goals)} · ${you.username} (you)`, `${you.goals} goals · ${you.wins} wins`, true))
  }
  box.append(players)
  return box
}

function lobbyCard() {
  const box = card()
  box.append(button('Back', 'ghost', () => { state.screen = 'home'; render() }))
  box.append(h('h2', 'Match'))
  if (state.queue) {
    const kind = state.queue.quick ? 'Quick match' : 'Ranked queue'
    box.append(p(`${kind}: ${state.queue.mode} · ${state.queue.minutes} min. ${state.queue.count}/${state.queue.need} ducks.`))
    if (state.queue.quick) box.append(p('If the queue is still short, practice ducks fill in and the match starts.', 'muted'))
    box.append(button('Leave queue', 'ghost', () => send({ t: 'leave-queue' })))
    return box
  }
  if (state.room) return roomCard(box)
  box.append(p('Play vs Bots fills the other side with computer ducks. Every match counts. Pass finds a teammate. Shoot is the harder kick.'))
  box.append(h('h3', 'Mode'))
  const modes = document.createElement('div')
  modes.className = 'modes'
  for (const mode of ['1v1', '2v2', '3v3']) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `mode${state.mode === mode ? ' on' : ''}`
    b.textContent = mode
    b.addEventListener('click', () => { state.mode = mode; render() })
    modes.append(b)
  }
  const minutes = document.createElement('div')
  minutes.className = 'modes'
  for (const value of [3, 5]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `minute${state.minutes === value ? ' on' : ''}`
    b.textContent = `${value} min`
    b.addEventListener('click', () => { state.minutes = value; render() })
    minutes.append(b)
  }
  const levels = document.createElement('div')
  levels.className = 'modes'
  for (const level of ['easy', 'medium', 'hard']) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `minute${state.difficulty === level ? ' on' : ''}`
    b.textContent = level[0].toUpperCase() + level.slice(1)
    b.addEventListener('click', () => { state.difficulty = level; render() })
    levels.append(b)
  }
  const club = document.createElement('label')
  club.className = 'check'
  const clubInput = document.createElement('input')
  clubInput.type = 'checkbox'
  clubInput.checked = state.clubOnly && !!state.club
  clubInput.disabled = !state.club
  clubInput.addEventListener('change', () => { state.clubOnly = clubInput.checked })
  club.append(clubInput, document.createTextNode(state.club ? `Club match for ${state.club.name}` : 'Join a club to host a club match'))
  const practice = document.createElement('label')
  practice.className = 'check'
  const practiceInput = document.createElement('input')
  practiceInput.type = 'checkbox'
  practiceInput.checked = state.practice
  practiceInput.addEventListener('change', () => { state.practice = practiceInput.checked })
  practice.append(practiceInput, document.createTextNode('Fill empty spots with practice ducks. The result still counts.'))
  const sensLabel = document.createElement('label')
  sensLabel.textContent = `Look speed ${readSens().toFixed(2)} · higher turns faster`
  const sens = document.createElement('input')
  sens.type = 'range'
  sens.min = '0.4'
  sens.max = '1.3'
  sens.step = '0.05'
  sens.value = String(readSens())
  sens.addEventListener('input', () => {
    localStorage.setItem('md-sensitivity', sens.value)
    sensLabel.textContent = `Look speed ${readSens().toFixed(2)} · higher turns faster`
  })
  const err = p(state.error, 'error')
  const actions = document.createElement('div')
  actions.className = 'actions'
  actions.append(
    button('Play a Match', 'primary big', () => startBots()),
    button('Create room', 'ghost', () => {
      send({
        t: 'host',
        mode: state.mode,
        minutes: state.minutes,
        clubOnly: state.clubOnly && !!state.club,
        practice: state.practice,
        goalies: false,
      })
    }),
  )
  box.append(modes, h('h3', 'Length'), minutes, h('h3', 'Bot difficulty'), levels, club, practice, sensLabel, sens, err, actions)
  return box
}

function roomCard(box) {
  const room = state.room
  box.append(h('h2', `${room.mode} · ${room.minutes} min`))
  if (room.versus) box.append(p(`Club vs club · ${room.clubName} vs ${room.awayName}`))
  else if (room.clubName) box.append(p(`Club match · ${room.clubName}`))
  const mine = Number(room.hostId) === Number(state.me.id)
  if (mine && !room.versus) {
    const invite = document.createElement('input')
    invite.maxLength = 16
    invite.placeholder = 'Invite by username'
    suggestFriends(invite)
    box.append(invite, button('Send invite', 'primary', () => {
      const username = invite.value.trim()
      if (!username) return
      send({ t: 'invite-name', username })
      invite.value = ''
    }))
  }
  const code = document.createElement('button')
  code.type = 'button'
  code.className = 'ghost'
  code.textContent = `Room code ${room.code} · tap to copy`
  code.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(room.code)
      toast('Code copied')
    } catch {
      toast(room.code)
    }
  })
  const clubRoom = !!(room.clubId || room.versus)
  box.append(code, p(
    room.versus
      ? 'Both clubs ready up. The challenging owner starts when each side is full and ready.'
      : room.practice
        ? 'Practice ducks will fill empty spots. The result still counts.'
        : clubRoom
          ? 'Ready up, then start with 2 or more. A team can have up to 5 field players.'
          : 'Start with 2 or more players. A team can have up to 5.',
  ))
  if (clubRoom && mine && !room.versus) {
    const modes = document.createElement('div')
    modes.className = 'modes'
    for (const mode of ['1v1', '2v2', '3v3']) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = `mode${room.mode === mode ? ' on' : ''}`
      b.textContent = mode
      b.addEventListener('click', () => send({ t: 'options', mode, minutes: room.minutes, goalies: false }))
      modes.append(b)
    }
    const minutes = document.createElement('div')
    minutes.className = 'modes'
    for (const value of [3, 5]) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = `minute${room.minutes === value ? ' on' : ''}`
      b.textContent = `${value} min`
      b.addEventListener('click', () => send({ t: 'options', mode: room.mode, minutes: value, goalies: false }))
      minutes.append(b)
    }
    box.append(modes, minutes)
  }
  const list = document.createElement('div')
  list.className = 'list'
  for (const player of room.players) {
    const row = document.createElement('div')
    row.className = 'member'
    const name = document.createElement('b')
    name.textContent = `${shown(player.id, player.name)}${Number(player.id) === Number(room.hostId) ? ' · host' : ''}${player.side === 'A' ? ' · home' : ''}${player.side === 'B' ? ' · away' : ''}${clubRoom && player.ready ? ' · ready' : ''}`
    const meta = document.createElement('span')
    meta.className = 'muted'
    meta.textContent = `${player.rank || 'Hatchling'} · ${player.goals || 0} goals`
    row.append(name, meta)
    list.append(row)
  }
  box.append(chatBox(), list)
  const me = room.players.find((p) => p.id === state.me.id)
  if (room.clubId && mine && !room.versus) box.append(invitePicker(room))
  const actions = document.createElement('div')
  actions.className = 'actions'
  if (clubRoom && !mine) {
    actions.append(button(me?.ready ? 'Not ready' : 'Ready', 'primary', () => send({ t: 'ready' })))
  }
  if (mine) {
    const versus = document.createElement('div')
    versus.append(button('Our team vs bots', 'primary', () => send({ t: 'start', bots: 'same', difficulty: 'easy' })))
    versus.append(p('Everyone in this room on one team. Computer ducks take the other side.', 'muted'))
    const mixed = document.createElement('div')
    mixed.append(button('Friends vs friends', 'ghost', () => send({ t: 'start', bots: 'mix', difficulty: 'easy' })))
    mixed.append(p('Split the room into two teams. Computer ducks fill empty spots.', 'muted'))
    actions.append(versus, mixed, button('Start this room', 'primary', () => send({ t: 'start' })))
  }
  actions.append(button('Leave room', 'ghost', () => send({ t: 'leave' })))
  box.append(p(state.error, 'error'), actions)
  return box
}

function chatBox() {
  const wrap = document.createElement('div')
  wrap.className = 'chat-box'
  const log = document.createElement('div')
  log.className = 'chat-log'
  for (const line of state.room?.chat || []) {
    const row = document.createElement('div')
    const name = document.createElement('b')
    name.textContent = shown(line.id, line.name)
    row.append(name, document.createTextNode(` ${line.text}`))
    log.append(row)
  }
  if (!log.childNodes.length) log.append(p('Chat is quiet.', 'muted'))
  const inputEl = document.createElement('input')
  inputEl.maxLength = 80
  inputEl.placeholder = 'Say something'
  inputEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const text = inputEl.value.trim()
    if (!text) return
    send({ t: 'say', text })
    inputEl.value = ''
  })
  wrap.append(h('h3', 'Chat'), log, inputEl)
  return wrap
}

function invitePicker(room) {
  const wrap = document.createElement('div')
  wrap.append(h('h3', 'Invite clubmates'))
  const members = (state.club?.members || []).filter((m) => m.id !== state.me.id && !room.players.some((p) => p.id === m.id))
  if (!members.length) {
    wrap.append(p('Everyone in the club is already here, or the club is just you.', 'muted'))
    return wrap
  }
  const picked = new Set()
  for (const member of members) {
    const label = document.createElement('label')
    label.className = 'check'
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.addEventListener('change', () => {
      if (box.checked) picked.add(member.id)
      else picked.delete(member.id)
    })
    label.append(box, document.createTextNode(shown(member.id, member.username)))
    wrap.append(label)
  }
  wrap.append(button('Send match invites', 'primary', () => {
    send({ t: 'invite', ids: [...picked] })
    toast('Invites sent')
  }))
  if (room.invites?.length) wrap.append(p(`Waiting on ${room.invites.map((i) => i.name).join(', ')}`, 'muted'))
  return wrap
}

function resultsCard() {
  const box = card()
  const result = state.result
  box.append(h('h2', 'Full time'))
  const score = document.createElement('p')
  score.className = 'lede'
  score.textContent = `${result.score.A} – ${result.score.B}`
  box.append(score)
  box.append(p(result.ranked
    ? 'Rating updated from the result, goals, and assists.'
    : result.difficulty
      ? `Bot match (${result.difficulty}). Rating stays the same.`
      : 'Practice match. Rating stays the same.'))
  const list = document.createElement('div')
  list.className = 'list'
  for (const player of result.players) {
    const row = document.createElement('div')
    row.className = 'member'
    const info = document.createElement('div')
    info.className = 'grow'
    const name = document.createElement('b')
    name.textContent = `${shown(player.id, player.name)}${player.goalie ? ' · GK' : ''}`
    const meta = document.createElement('div')
    meta.className = 'muted'
    const delta = player.delta > 0 ? `+${player.delta}` : String(player.delta)
    meta.textContent = `${player.team === 'A' ? 'Orange' : 'Blue'} · ${player.goals}G ${player.assists}A · ${player.result}${player.bot ? '' : ` · ${player.ratingBefore} → ${player.ratingAfter} (${delta}) ${player.rankAfter}`}`
    info.append(name, meta)
    row.append(info)
    list.append(row)
  }
  if (result.matchCode) box.append(p(`Match code ${result.matchCode}`))
  box.append(list, button('Play a Match', 'primary big', () => {
    startBots({ difficulty: 'easy' })
  }), button('Back home', 'ghost', () => { state.screen = 'home'; render() }))
  return box
}

function showMatch() {
  if (!world) return
  matchEl.classList.remove('hidden')
  matchEl.setAttribute('aria-hidden', 'false')
  document.body.classList.add('playing', 'touch-check')
  stage.className = 'stage-match'
  matchEl.prepend(stage)
  syncTouch()
  buildPad()
  maybeTips()
  document.getElementById('orient')?.classList.toggle('hidden', window.innerWidth > window.innerHeight)
  syncOrient()
  window.dispatchEvent(new Event('resize'))
  if (state.scheme === 'phone') screen.orientation?.lock?.('landscape')?.catch(() => {})
  world.resize()
  buildQuickChat()
}

function hideMatch() {
  matchEl.classList.add('hidden')
  matchEl.setAttribute('aria-hidden', 'true')
  document.body.classList.remove('playing')
  screen.orientation?.unlock?.()
  stopAudio()
  if (musicEnabled()) startMenu()
  world?.setDemo()
  banner.classList.add('hidden')
}

function syncOrient() {
  document.body.classList.toggle('portrait', window.innerWidth <= window.innerHeight)
}

function pushMatchChat(name, text) {
  const log = document.getElementById('match-log')
  if (!log) return
  const row = document.createElement('div')
  const who = document.createElement('b')
  who.textContent = name
  row.append(who, document.createTextNode(` ${text}`))
  log.append(row)
  while (log.children.length > 4) log.firstChild.remove()
}

function buildQuickChat() {
  let toggle = document.getElementById('chat-toggle')
  if (!toggle) {
    toggle = document.createElement('button')
    toggle.id = 'chat-toggle'
    toggle.type = 'button'
    toggle.textContent = 'Chat'
    toggle.addEventListener('click', () => {
      document.getElementById('quick-chat')?.classList.toggle('open')
    })
    matchEl.append(toggle)
  }
  let row = document.getElementById('quick-chat')
  if (!row) {
    row = document.createElement('div')
    row.id = 'quick-chat'
    const log = document.createElement('div')
    log.id = 'match-log'
    row.append(log)
    const buttons = document.createElement('div')
    buttons.className = 'quick-row'
    for (const text of ['Nice!', 'I got it', 'Your ball', 'Sorry']) {
      buttons.append(button(text, 'ghost', () => send({ t: 'say', text })))
    }
    row.append(buttons)
    matchEl.append(row)
  }
}

function maybeTips() {
  if (localStorage.getItem('md-tips')) return
  const tip = document.createElement('div')
  tip.id = 'tips'
  tip.textContent = state.scheme === 'phone'
    ? 'Drag the left side to run. Shoot, then drag down for power. Tackle when you do not have the ball.'
    : 'Move the mouse to turn while you run. With the ball: left click shoots, right click spins. Without it: left click tackles, hold right click to spin.'
  matchEl.append(tip)
  setTimeout(() => {
    tip.remove()
    localStorage.setItem('md-tips', '1')
  }, 7000)
}

function mergeSnap(prev, next) {
  const players = (next.players || []).map((p) => ({
    ...(prev.players.find((item) => item.id === p.id) || {}),
    ...p,
  }))
  return { ...prev, ...next, players }
}

function setLogo(id, src) {
  const img = document.getElementById(id)
  if (!img || img.dataset.src === src) return
  img.dataset.src = src
  img.src = src
}

function updateHud(snap) {
  const me = snap.players.find((p) => p.id === String(state.me.id))
  document.getElementById('home-name').textContent = snap.homeName || ''
  document.getElementById('away-name').textContent = snap.awayName || ''
  document.getElementById('home-score').textContent = String(snap.score.A)
  document.getElementById('away-score').textContent = String(snap.score.B)
  setLogo('home-logo', logoFor(snap.homeLogo, snap.homeName, '#ff7a2e'))
  setLogo('away-logo', logoFor(snap.awayLogo, snap.awayName, '#3c92ff'))
  const clock = Math.max(0, Math.ceil(snap.clock))
  document.getElementById('clock').textContent = `${Math.floor(clock / 60)}:${String(clock % 60).padStart(2, '0')}`
  const fill = document.getElementById('stamina-fill')
  const stamina = me ? me.stamina : 100
  fill.style.width = `${Math.max(0, Math.min(100, stamina))}%`
  fill.parentElement.classList.toggle('low', stamina < 20)
  const level = snap.difficulty ? snap.difficulty[0].toUpperCase() + snap.difficulty.slice(1) : ''
  const roster = document.getElementById('roster')
  if (roster) {
    const side = (team) => (snap.players || []).filter((p) => p.team === team).map((p) => shown(p.id, p.name)).join(', ')
    roster.textContent = `${side('A')}  ·  ${side('B')}`
  }
  document.getElementById('club-line').textContent = snap.clubName
    ? snap.clubName
    : level
      ? `Bots · ${level}`
      : (snap.ranked ? 'Ranked' : 'Practice')
  if (snap.phase === 'celebrate') {
    banner.classList.remove('hidden')
    const mine = me && me.team === snap.celebrateTeam
    let skip = banner.querySelector('[data-skip]')
    if (!skip) {
      banner.replaceChildren()
      const title = document.createElement('b')
      title.id = 'banner-title'
      const sub = document.createElement('div')
      sub.id = 'banner-sub'
      skip = document.createElement('button')
      skip.type = 'button'
      skip.dataset.skip = '1'
      skip.textContent = 'Skip'
      const fire = (e) => {
        e.preventDefault()
        e.stopPropagation()
        send({ t: 'skip-celebrate' })
      }
      skip.addEventListener('pointerdown', fire)
      skip.addEventListener('click', fire)
      banner.append(title, sub, skip)
    }
    const title = banner.querySelector('#banner-title')
    const sub = banner.querySelector('#banner-sub')
    if (title) title.textContent = snap.scorerName ? `GOAL · ${shown(null, snap.scorerName)}` : 'GOAL'
    if (sub) sub.textContent = mine ? `Celebrate · ${Math.ceil(snap.phaseT)}s` : `Next kickoff · ${Math.ceil(snap.phaseT)}s`
  } else if (snap.phase === 'countdown') {
    banner.classList.remove('hidden')
    banner.replaceChildren()
    const title = document.createElement('b')
    const owner = (snap.players || []).find((p) => String(p.id) === String(snap.ball?.owner))
    const yours = owner && me && owner.team && owner.team === me.team
    title.textContent = yours ? 'Your ball' : owner ? 'Their ball' : 'Get ready'
    banner.append(title)
  } else if (me && me.wait > 0) {
    banner.classList.remove('hidden')
    if (!banner.querySelector('[data-wait]')) {
      banner.replaceChildren()
      const title = document.createElement('b')
      title.dataset.wait = '1'
      title.textContent = 'Wait'
      banner.append(title)
    }
  } else banner.classList.add('hidden')
  buildPad()
  paintPower()
}

function goalieCharging() {
  const snap = state.snap
  if (state.screen !== 'match' || !snap || snap.phase !== 'play') return false
  const me = snap.players?.find((p) => p.id === String(state.me?.id))
  return !!(me?.goalie && snap.ball?.owner === String(state.me.id))
}

function livePower() {
  const wave = 0.5 + 0.5 * Math.sin(performance.now() / 1000 * 2.6)
  return Math.round((0.15 + 0.85 * wave) * 100) / 100
}

function lockPowerKick() {
  input.power = livePower()
  input.kick += 1
  playKick()
  flushInput()
}

let charge = null
function hasOwnBall() {
  return state.snap?.ball?.owner === String(state.me?.id)
}
function paintCharge() {
  const el = document.getElementById('power')
  if (!el) return
  if (!charge) { el.classList.add('hidden'); return }
  el.classList.remove('hidden')
  const fill = document.getElementById('power-fill')
  if (fill) fill.style.width = `${Math.round(charge.power * 100)}%`
}
function startCharge(y) {
  if (!hasOwnBall()) return false
  charge = { y, t: performance.now(), power: 0, moved: 0 }
  paintCharge()
  return true
}
function dragCharge(y) {
  if (!charge) return
  const down = y - charge.y
  charge.moved = Math.max(charge.moved, down)
  charge.power = Math.max(0, Math.min(1, Math.max(0, down) / 140))
  paintCharge()
  const hint = document.getElementById('power-hint')
  if (hint) hint.textContent = `${Math.round(charge.power * 100)}% · release to kick`
}
function fireCharge() {
  if (!charge) return
  const quick = charge.moved < 16
  input.power = quick ? 1 : charge.power
  input.kick += 1
  playKick()
  charge = null
  paintCharge()
  flushInput()
}
function readPad() {
  const pads = navigator.getGamepads?.() || []
  let x = 0
  let y = 0
  for (const pad of pads) {
    if (!pad || pad.connected === false) continue
    x = pad.axes?.[0] || 0
    y = pad.axes?.[1] || 0
    break
  }
  const mag = Math.hypot(x, y)
  if (mag <= 0.15) return { x: 0, y: 0 }
  const strength = Math.min(1, (mag - 0.15) / 0.85)
  return { x: (x / mag) * strength, y: (y / mag) * strength }
}

function paintPower() {
  const el = document.getElementById('power')
  if (!el) return
  if (charge) { paintCharge(); return }
  el.classList.add('hidden')
  const power = livePower()
  const fill = document.getElementById('power-fill')
  if (fill) fill.style.width = `${Math.round(power * 100)}%`
  const hint = document.getElementById('power-hint')
  if (hint) {
    const how = state.scheme === 'phone' ? 'Stop' : 'Enter'
    hint.textContent = `${Math.round(power * 100)}% · press ${how}`
  }
}

function buildPad() {
  const snap = state.snap
  const me = snap?.players?.find((p) => p.id === String(state.me?.id))
  const scoring = snap?.phase === 'celebrate' && me && me.team === snap.celebrateTeam
  const frozen = !!(snap && snap.phase !== 'play')
  const charging = goalieCharging()
  const hasBall = snap?.ball?.owner === String(state.me?.id)
  const phone = state.scheme === 'phone'
  const buttons = scoring
    ? [['spin', 'Spin'], ['quack', 'Quack']]
    : phone
    ? [
        hasBall ? ['kick', 'Shoot'] : ['slide', 'Tackle'],
        ...(hasBall ? [['pass', 'Pass']] : []),
        ['spin', 'Spin'],
      ]
    : [
        ['sprint', 'Sprint', true],
        ['spin', 'Spin'],
        ['kick', 'Kick'],
        ['slide', 'Slide'],
        ['pass', 'Pass'],
      ]
  const signature = JSON.stringify([frozen, scoring, buttons.map((b) => b[0])])
  if (pad.dataset.sig === signature) return
  pad.dataset.sig = signature
  pad.replaceChildren()
  for (const [id, label, wide] of buttons) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    if (wide) button.classList.add('wide')
    button.dataset.act = id
    const celebrateAct = scoring && ['spin', 'quack', 'bob', 'sit', 'glide'].includes(id)
    button.disabled = frozen && !celebrateAct
    if (id === 'sprint') {
      const down = (e) => { e.preventDefault(); input.sprint = true; button.classList.add('held') }
      const up = () => { input.sprint = false; button.classList.remove('held') }
      button.addEventListener('pointerdown', down)
      button.addEventListener('pointerup', up)
      button.addEventListener('pointercancel', up)
      button.addEventListener('pointerleave', up)
    } else if (id === 'stop') {
      button.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        lockPowerKick()
      })
    } else {
      button.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        if (scoring) {
          input.emote += 1
          input.emoteName = id
          if (id === 'quack') playQuack()
        } else if (id === 'kick') {
          startCharge(e.clientY)
        } else {
          input[id] += 1
        }
        flushInput()
      })
    }
    pad.append(button)
  }
}

function kickoffFrozen() {
  if (state.screen !== 'match' || state.snap?.phase !== 'play') return false
  const me = state.snap.players?.find((p) => p.id === String(state.me?.id))
  return !!(me && me.wait > 0)
}

function currentStick() {
  const yaw = state.screen === 'match' && world ? world.aimYaw : (camYaw || 0)
  let forward = 0
  let strafe = 0
  if (!kickoffFrozen()) {
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1
    if (keys.has('KeyD') || keys.has('ArrowRight')) strafe += 1
    if (keys.has('KeyA') || keys.has('ArrowLeft')) strafe -= 1
    if (joy.active) {
      forward += -joy.y
      strafe += joy.x
    } else {
      const pad = readPad()
      forward += -pad.y
      strafe += pad.x
    }
  }
  const move = cameraMove(yaw, forward, strafe)
  const spot = state.screen === 'match' && world ? world.crosshairPoint() : null
  return {
    mx: move.mx,
    mz: move.mz,
    aim: yaw,
    ...(spot ? { aimX: spot.x, aimZ: spot.z } : {}),
    sprint: kickoffFrozen() ? false : input.sprint || keys.has('ShiftLeft') || keys.has('ShiftRight') || (state.scheme === 'phone' && !!joy.sprint),
    kick: input.kick,
    pass: input.pass,
    slide: input.slide,
    spin: input.spin,
    dive: input.dive,
    spinHold: !!input.spinHold,
    emote: input.emoteName,
    emoteId: input.emote,
    sens: readSens(),
    ...(charge ? { power: charge.power } : input.power == null ? {} : { power: input.power }),
  }
}

function readSens() {
  const n = Number(localStorage.getItem('md-sensitivity'))
  const phone = state.scheme === 'phone' || (state.scheme !== 'laptop' && detectedScheme() === 'phone')
  const fallback = phone ? 0.5 : 1
  return Number.isFinite(n) ? Math.min(1.3, Math.max(0.4, n)) : fallback
}

function detectedScheme() {
  return matchMedia('(pointer: coarse)').matches || window.innerWidth < 860 ? 'phone' : 'laptop'
}

function chosenScheme() {
  const saved = localStorage.getItem('md-scheme')
  return saved === 'laptop' || saved === 'phone' ? saved : detectedScheme()
}

function applyScheme(scheme) {
  state.scheme = scheme
  localStorage.setItem('md-scheme', scheme)
  const phone = scheme === 'phone'
  document.body.classList.toggle('touch', phone)
  document.body.classList.toggle('phone', phone)
}

function showSchemePicker() {
  let overlay = document.getElementById('scheme-picker')
  if (!overlay) {
    overlay = document.createElement('div')
    overlay.id = 'scheme-picker'
    overlay.className = 'scheme-picker'
    document.body.append(overlay)
  }
  const pick = { value: chosenScheme() }
  const card = document.createElement('div')
  card.className = 'card'
  card.append(h('h2', 'How are you playing?'))
  card.append(p('Laptop uses the keyboard. Phone uses the joystick and buttons. This choice is remembered on this device.'))
  const row = document.createElement('div')
  row.className = 'modes'
  const buttons = []
  for (const [id, label] of [['laptop', 'Laptop controls'], ['phone', 'Phone controls']]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = `minute${pick.value === id ? ' on' : ''}`
    b.textContent = label
    b.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      pick.value = id
      for (const other of buttons) other.classList.toggle('on', other === b)
    })
    buttons.push(b)
    row.append(b)
  }
  card.append(row, button('Play', 'primary', (e) => {
    e.preventDefault()
    e.stopPropagation()
    confirmScheme(pick.value)
  }))
  overlay.replaceChildren(card)
  overlay.classList.remove('hidden')
}

function confirmScheme(scheme) {
  if (state.schemeLock) return
  state.schemeLock = true
  applyScheme(scheme)
  const overlay = document.getElementById('scheme-picker')
  if (overlay) overlay.classList.add('hidden')
  const msg = state.pendingStart
  state.pendingStart = null
  if (msg && state.screen !== 'match') enterMatch(msg)
  state.schemeLock = false
}

function openLobby() {
  state.difficulty = 'easy'
  state.screen = 'lobby'
  state.error = ''
  render()
}

function startBots(extra = {}) {
  if (state.starting || state.screen === 'match') return
  state.starting = true
  state.error = 'Starting the match…'
  if (state.screen === 'lobby') render()
  send({
    t: 'bots',
    mode: extra.mode || state.mode || '1v1',
    minutes: extra.minutes || state.minutes || 3,
    difficulty: extra.difficulty || state.difficulty || 'easy',
    goalies: false,
  })
}

function enterMatch(msg) {
  state.starting = false
  state.you = msg.you
  state.snap = msg.snap
  state.matchId = msg.snap?.id || state.pickerFor || ''
  state.result = null
  state.screen = 'match'
  paintPartyDock()
  showMatch()
  world.setMatch(msg.you.id)
  world.pushSnap(msg.snap, currentStick())
  updateHud(msg.snap)
  playWhistle()
  stopMenu()
  startCrowd()
}

function flushInput() {
  if (state.screen !== 'match') return
  const stick = currentStick()
  const body = JSON.stringify(stick)
  const now = performance.now()
  const buttons = stick.kick || stick.pass || stick.slide || stick.spin || stick.dive || stick.emoteId
  const moving = stick.mx !== 0 || stick.mz !== 0 || stick.sprint
  world?.setInput({ mx: stick.mx, mz: stick.mz, sprint: stick.sprint })
  if (body === sent && !buttons && now - (flushInput.at || 0) < (moving ? 16 : 120)) return
  sent = body
  flushInput.at = now
  const msg = { t: 'in', seq: (flushInput.seq = (flushInput.seq || 0) + 1), ...stick }
  send(msg)
}

function syncTouch() {
  const phone = state.scheme === 'phone'
  document.body.classList.toggle('touch', phone)
  document.body.classList.toggle('phone', phone)
}

function helpNode() {
  const sheet = document.createElement('div')
  sheet.className = 'sheet'
  sheet.append(h('h3', 'Controls'))
  const keysTitle = document.createElement('b')
  keysTitle.textContent = 'Keyboard'
  const keyList = document.createElement('ul')
  for (const line of [
    'Move with W A S D or the arrow keys. Move the mouse to turn while you run. The camera stays where you aim.',
    'With the ball, left click shoots and right click spins the dribble. Without the ball, left click slide tackles and holding right click spins you in place.',
    'Sprint: hold Shift. The stamina bar drains, then refills when you let go. Sprinting with the ball is slower than sprinting without it.',
    'Kick: hold K, Space, or left click, then drag down for power. A quick tap is a full kick. Pass: J.',
    'Slide tackle: C or E. If you miss, you are stunned briefly and the move goes on cooldown.',
    'Dribble spin: P. During the spin, and for a moment after, nobody can take the ball. A slide into it misses and stuns. It has a cooldown.',
    'After a goal, the scoring side celebrates for 8 seconds. Use Spin and Quack.',
  ]) {
    const li = document.createElement('li')
    li.textContent = line
    keyList.append(li)
  }
  const touchTitle = document.createElement('b')
  touchTitle.textContent = 'Phone and tablet'
  const touchList = document.createElement('ul')
  for (const line of [
    'Touch the left half. A joystick appears under your thumb and hides when you let go. Push it all the way to sprint.',
    'Shoot when you have the ball, then drag down for power. A quick tap is a full kick. Tackle when you do not. Spin dodges. Push the stick all the way to sprint.',
    'After a goal the pad swaps to Spin, Quack, Bob, Sit, and Glide for the scoring team. The other team waits.',
  ]) {
    const li = document.createElement('li')
    li.textContent = line
    touchList.append(li)
  }
  sheet.append(keysTitle, keyList, touchTitle, touchList, p('Matches are 3 or 5 minutes. You pick the length in the lobby before you queue or create a room.'))
  sheet.append(button('Close', 'primary', () => {
    helpEl.classList.add('hidden')
    const inline = document.getElementById('inline-help')
    if (inline) inline.remove()
  }))
  return sheet
}

function openHelp(host) {
  if (host) {
    const old = document.getElementById('inline-help')
    if (old) old.remove()
    const node = helpNode()
    node.id = 'inline-help'
    host.append(node)
    return
  }
  helpEl.classList.remove('hidden')
  helpEl.replaceChildren(helpNode())
}

function setupInput() {
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return
    const tag = e.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return
    keys.add(e.code)
    if (state.screen !== 'match') return
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault()
    if (e.code === 'Enter' && goalieCharging()) { e.preventDefault(); lockPowerKick() }
    if ((e.code === 'KeyK' || e.code === 'Space') && goalieCharging()) lockPowerKick()
    else if ((e.code === 'KeyK' || e.code === 'Space') && !startCharge(0)) { input.kick += 1; playKick() }
    if (e.code === 'KeyJ') input.pass += 1
    if ((e.code === 'KeyC' || e.code === 'KeyE') && !kickoffFrozen()) input.slide += 1
    if (e.code === 'KeyP') input.spin += 1
    if (e.code === 'KeyR') world?.setBehind(true)
    if (e.code === 'KeyG') input.dive += 1
    const emotes = { Digit1: 'spin', Digit2: 'quack', Digit3: 'bob', Digit4: 'sit', Digit5: 'glide' }
    if (emotes[e.code]) {
      input.emote += 1
      input.emoteName = emotes[e.code]
      if (emotes[e.code] === 'quack') playQuack()
    }
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') input.sprint = true
    flushInput()
  })
  window.addEventListener('keyup', (e) => {
    keys.delete(e.code)
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') input.sprint = keys.has('ShiftLeft') || keys.has('ShiftRight')
    if (e.code === 'KeyR') world?.setBehind(false)
    if (e.code === 'KeyK' || e.code === 'Space') fireCharge()
    flushInput()
  })
  const stick = document.getElementById('stick')
  const knob = document.getElementById('knob')
  const placeKnob = (nx, ny, strength) => {
    const width = stick.getBoundingClientRect().width || 96
    const max = width / 2
    const knobR = (knob.offsetWidth || 40) / 2
    const reach = Math.max(0, max - knobR - 4) * strength
    knob.style.left = `${max - knobR + nx * reach}px`
    knob.style.top = `${max - knobR + ny * reach}px`
  }
  const hideStick = () => {
    joy.x = 0
    joy.y = 0
    joy.sprint = false
    stick.dataset.sprint = '0'
    joy.active = false
    joy.id = null
    stick.classList.remove('live')
    placeKnob(0, 0, 0)
    flushInput()
  }
  const onLeftThumb = (e) => {
    if (state.scheme !== 'phone' || state.screen !== 'match') return
    if (e.pointerType === 'mouse') return
    const box = matchEl.getBoundingClientRect()
    if (e.clientX - box.left >= box.width * 0.5) return
    if (e.target.closest && e.target.closest('#pad, button, #quick-chat, #chat-toggle, #help, .icon-btn, #power')) return
    if (joy.active) return
    if (e.cancelable) e.preventDefault()
    joy.active = true
    joy.id = e.pointerId
    joy.cx = e.clientX
    joy.cy = e.clientY
    joy.x = 0
    joy.y = 0
    joy.sprint = false
    const size = stick.offsetWidth || 96
    stick.style.left = `${e.clientX - box.left - size / 2}px`
    stick.style.top = `${e.clientY - box.top - size / 2}px`
    stick.classList.add('live')
    placeKnob(0, 0, 0)
    flushInput()
  }
  const onThumbMove = (e) => {
    if (!joy.active || e.pointerId !== joy.id) return
    if (e.cancelable) e.preventDefault()
    const radius = (stick.offsetWidth || 96) / 2
    const next = thumbVector(e.clientX - joy.cx, e.clientY - joy.cy, radius)
    joy.x = next.x
    joy.y = next.y
    joy.sprint = next.sprint
    stick.dataset.sprint = next.sprint ? '1' : '0'
    if (next.strength <= 0) placeKnob(0, 0, 0)
    else placeKnob(next.x / next.strength, next.y / next.strength, next.strength)
    flushInput()
  }
  const onThumbEnd = (e) => {
    if (!joy.active || (e.pointerId != null && e.pointerId !== joy.id)) return
    hideStick()
  }
  const onRightLook = (e) => {
    if (state.scheme !== 'phone' || state.screen !== 'match' || kickoffFrozen()) return
    if (e.pointerType === 'mouse') return
    const box = matchEl.getBoundingClientRect()
    if (e.clientX - box.left < box.width * 0.5) return
    if (e.target.closest && e.target.closest('#pad, button, #quick-chat, #chat-toggle, #help, .icon-btn, #power, #behind, #view-lock, #snap-cam')) return
    if (look.drag) return
    if (e.cancelable) e.preventDefault()
    look.drag = true
    look.held = true
    look.id = e.pointerId
    look.x = e.clientX
    world?.setLookDrag(true)
  }
  const onLookMove = (e) => {
    if (!look.drag || e.pointerId !== look.id || kickoffFrozen()) return
    world?.addAim(-(e.clientX - look.x) * 0.005)
    look.x = e.clientX
  }
  const onLookEnd = (e) => {
    if (!look.drag || e.pointerId !== look.id) return
    look.drag = false
    look.held = false
    look.id = null
    world?.setLookDrag(false)
  }
  matchEl.addEventListener('pointerdown', onLeftThumb, { passive: false })
  matchEl.addEventListener('pointerdown', onRightLook, { passive: false })
  window.addEventListener('pointermove', onLookMove, { passive: false })
  window.addEventListener('pointerup', onLookEnd)
  window.addEventListener('pointercancel', onLookEnd)
  window.addEventListener('pointermove', onThumbMove, { passive: false })
  window.addEventListener('pointerup', onThumbEnd)
  window.addEventListener('pointercancel', onThumbEnd)
  matchEl.addEventListener('mousemove', (e) => {
    if (state.screen !== 'match' || kickoffFrozen()) return
    if (!e.movementX || charge) return
    world?.addAim(-e.movementX * 0.004)
  })
  matchEl.addEventListener('contextmenu', (e) => {
    if (state.screen === 'match') e.preventDefault()
  })
  matchEl.addEventListener('mousedown', (e) => {
    if (state.screen !== 'match' || state.scheme === 'phone' || kickoffFrozen()) return
    if (e.target.closest && e.target.closest('button, input, #quick-chat, #help')) return
    const has = state.snap?.ball?.owner === String(state.me?.id)
    if (e.button === 0) {
      if (has) startCharge(e.clientY)
      else { input.slide += 1; flushInput() }
    } else if (e.button === 2) {
      if (has) input.spin += 1
      else input.spinHold = true
      flushInput()
    }
  })
  window.addEventListener('mouseup', (e) => {
    if (e.button === 0) fireCharge()
    if (e.button !== 2 || !input.spinHold) return
    input.spinHold = false
    flushInput()
  })
  window.addEventListener('mousemove', (e) => { if (charge) dragCharge(e.clientY) })
  window.addEventListener('pointermove', (e) => { if (charge && e.pointerType !== 'mouse') dragCharge(e.clientY) })
  window.addEventListener('pointerup', (e) => { if (charge && e.pointerType !== 'mouse') fireCharge() })
  window.addEventListener('pointercancel', () => { if (charge) fireCharge() })
  window.addEventListener('blur', hideStick)
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideStick() })
  const fitViewport = () => {
    const view = window.visualViewport
    if (!view || state.screen !== 'match') {
      matchEl.style.height = ''
      matchEl.style.width = ''
      matchEl.style.top = ''
      matchEl.style.left = ''
      return
    }
    matchEl.style.top = `${view.offsetTop}px`
    matchEl.style.left = `${view.offsetLeft}px`
    matchEl.style.width = `${view.width}px`
    matchEl.style.height = `${view.height}px`
    world?.resize()
  }
  window.addEventListener('resize', () => { syncOrient(); fitViewport() })
  window.visualViewport?.addEventListener('resize', fitViewport)
  window.visualViewport?.addEventListener('scroll', fitViewport)
  window.addEventListener('orientationchange', () => {
    syncOrient()
    fitViewport()
    setTimeout(() => { syncOrient(); fitViewport() }, 250)
  })
  document.getElementById('orient-x')?.addEventListener('click', () => {
    document.getElementById('orient')?.classList.add('hidden')
  })
  state.firstPerson = false
  world?.setFirstPerson(false)
  document.getElementById('snap-cam').addEventListener('click', () => {
    look.held = false
    look.drag = false
    world?.setLookDrag(false)
    world?.snapBehind()
  })
  const behind = document.getElementById('behind')
  const behindOn = (e) => { e.preventDefault(); world?.setBehind(true) }
  const behindOff = () => world?.setBehind(false)
  behind.addEventListener('pointerdown', behindOn)
  behind.addEventListener('pointerup', behindOff)
  behind.addEventListener('pointercancel', behindOff)
  behind.addEventListener('pointerleave', behindOff)
  document.getElementById('help-btn').addEventListener('click', () => openHelp(null))
  document.getElementById('leave-btn').addEventListener('click', () => {
    if (!confirm('Leave this match?')) return
    send({ t: 'leave' })
    hideMatch()
    state.matchId = null
    state.screen = 'home'
    render()
  })
  helpEl.addEventListener('click', (e) => { if (e.target === helpEl) helpEl.classList.add('hidden') })
  setInterval(() => {
    if (state.screen !== 'match') return
    paintPower()
    flushInput()
  }, 50)
  window.addEventListener('resize', syncTouch)
  window.addEventListener('pointerdown', () => {
    unlockAudio()
    if (state.screen !== 'match') startMenu()
  })
}

async function logout() {
  outbox.length = 0
  await api('/api/logout', {})
  state.me = null
  state.club = null
  state.screen = 'auth'
  if (ws) ws.close()
  render()
}

function suggestFriends(input) {
  if (!input || input.dataset.suggest) return
  input.dataset.suggest = '1'
  const box = document.createElement('div')
  box.className = 'suggest'
  input.after(box)
  const paint = () => {
    const q = input.value.trim().toLowerCase()
    box.replaceChildren()
    if (!q) return
    const hits = (state.friends?.list || []).filter((f) => f.username.toLowerCase().includes(q)).slice(0, 6)
    for (const friend of hits) {
      const choice = document.createElement('button')
      choice.type = 'button'
      choice.textContent = friend.username
      choice.addEventListener('click', () => {
        input.value = friend.username
        input.dispatchEvent(new Event('input'))
        box.replaceChildren()
      })
      box.append(choice)
    }
  }
  input.addEventListener('focus', () => { if (!state.friends) loadFriends().then(paint).catch(() => {}) })
  input.addEventListener('input', paint)
}

const flyKeys = { f: 0, s: 0, u: 0, fast: false }
function syncFly() {
  world?.setFlyMove?.(flyKeys)
}
if (!globalThis.__mdFly) {
  globalThis.__mdFly = true
  window.addEventListener('keydown', (e) => {
    if (!state.viewerOpen) return
    const tag = e.target?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    if (e.code === 'KeyW') flyKeys.f = 1
    if (e.code === 'KeyS') flyKeys.f = -1
    if (e.code === 'KeyD') flyKeys.s = 1
    if (e.code === 'KeyA') flyKeys.s = -1
    if (e.code === 'KeyE') flyKeys.u = 1
    if (e.code === 'KeyQ') flyKeys.u = -1
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') flyKeys.fast = true
    syncFly()
  })
  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyW' && flyKeys.f > 0) flyKeys.f = 0
    if (e.code === 'KeyS' && flyKeys.f < 0) flyKeys.f = 0
    if (e.code === 'KeyD' && flyKeys.s > 0) flyKeys.s = 0
    if (e.code === 'KeyA' && flyKeys.s < 0) flyKeys.s = 0
    if (e.code === 'KeyE' && flyKeys.u > 0) flyKeys.u = 0
    if (e.code === 'KeyQ' && flyKeys.u < 0) flyKeys.u = 0
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') flyKeys.fast = false
    syncFly()
  })
}

function openReplayViewer(preset) {
  forgetReplay()
  const code = prompt('Viewer code')
  if (!code) return
  replayApi('/api/replay/unlock', { code }).then((data) => {
    replayToken = data.token || null
    if (!replayToken) throw new Error('Enter the viewer code first.')
    showReplayPanel(preset)
  }).catch((err) => toast(err.message))
}

function showReplayPanel(preset) {
  let panel = document.getElementById('replay-viewer')
  if (!panel) {
    panel = document.createElement('div')
    panel.id = 'replay-viewer'
    panel.className = 'replay-viewer'
    document.body.append(panel)
  }
  const search = document.createElement('input')
  search.placeholder = 'Match code or username'
  search.value = preset || ''
  const list = document.createElement('div')
  list.className = 'list'
  const stage = document.createElement('div')
  const phone = state.scheme === 'phone' || matchMedia('(pointer: coarse)').matches
  const up = button('Up', 'ghost', () => { flyKeys.u = 1; syncFly() })
  const down = button('Down', 'ghost', () => { flyKeys.u = -1; syncFly() })
  const stopUp = () => { flyKeys.u = 0; syncFly() }
  up.addEventListener('pointerup', stopUp)
  up.addEventListener('pointerleave', stopUp)
  down.addEventListener('pointerup', stopUp)
  down.addEventListener('pointerleave', stopUp)
  async function loadList() {
    list.replaceChildren()
    stage.replaceChildren()
    try {
      const data = await replayApi(`/api/replay/recordings?q=${encodeURIComponent(search.value.trim())}`)
      const live = await replayApi('/api/replay/live')
      for (const row of live.live || []) {
        const tag = document.createElement('b')
        tag.className = 'live-tag'
        tag.textContent = 'LIVE'
        const line = document.createElement('div')
        line.className = 'member'
        line.append(tag, button(`${row.matchCode || row.id} · ${row.usernames || 'bots'} · ${row.score?.A ?? 0}-${row.score?.B ?? 0} · ${row.mode}`, 'ghost', () => watchLive(row.id)))
        list.append(line)
      }
      const rows = data.recordings || []
      if (!rows.length && !(live.live || []).length) list.append(p('No recordings.', 'muted'))
      for (const row of rows) {
        const when = row.playedAt ? new Date(row.playedAt).toLocaleString() : ''
        list.append(button(`${row.matchCode || 'no code'} · ${row.usernames} · ${row.score?.[0]}-${row.score?.[1]} · ${row.mode} · ${when}`, 'ghost', () => openOne(row.id)))
      }
    } catch (err) {
      toast(err.message)
    }
  }
  async function openOne(id) {
    if (openOne.timer) clearInterval(openOne.timer)
    stage.replaceChildren()
    const data = await replayApi(`/api/replay/recordings/${id}`)
    const view = document.getElementById('view')
    const screen = document.createElement('div')
    screen.className = 'replay-stage'
    if (view) screen.appendChild(view)
    const spec = MODES[data.mode] || { length: 7, width: 4.2 }
    world?.loadReplay(data.frames || [], { length: spec.length, width: spec.width, goalW: GOAL_W, goalH: GOAL_H, mode: data.mode })
    world?.enableFly?.()
    state.viewerOpen = true
    const play = document.createElement('button')
    play.type = 'button'
    play.textContent = 'Pause'
    const range = document.createElement('input')
    range.type = 'range'
    range.min = '0'
    range.step = '0.1'
    const clock = world?.replayClock() || { end: 0.1 }
    range.max = String(Math.max(0.1, clock.end))
    range.value = '0'
    play.addEventListener('click', () => {
      const on = world?.replayPlaying()
      world?.replayPlaying(!on)
      play.textContent = on ? 'Play' : 'Pause'
    })
    range.addEventListener('input', () => world?.seekReplay(Number(range.value)))
    const controls = document.createElement('div')
    controls.className = 'replay-controls'
    controls.append(play, range)
    if (phone) controls.append(up, down)
    screen.addEventListener('pointerdown', (e) => {
      if (e.target !== screen && e.target?.id !== 'view') return
      screen.dataset.drag = '1'
      screen.dataset.x = String(e.clientX)
      screen.dataset.y = String(e.clientY)
    })
    screen.addEventListener('pointermove', (e) => {
      if (screen.dataset.drag !== '1') return
      const x = Number(screen.dataset.x || e.clientX)
      const y = Number(screen.dataset.y || e.clientY)
      world?.nudgeFly?.((e.clientX - x) * 0.005, (e.clientY - y) * 0.004)
      screen.dataset.x = String(e.clientX)
      screen.dataset.y = String(e.clientY)
    })
    const endDrag = () => { screen.dataset.drag = '0' }
    screen.addEventListener('pointerup', endDrag)
    screen.addEventListener('pointercancel', endDrag)
    stage.append(screen, controls, p('Drag to look. WASD flies, E up, Q down, Shift faster.', 'muted'))
    requestAnimationFrame(() => world?.resize())
    openOne.timer = setInterval(() => {
      if (!document.body.contains(screen)) return clearInterval(openOne.timer)
      const now = world?.replayClock()
      if (!now || document.activeElement === range) return
      range.max = String(Math.max(0.1, now.end))
      range.value = String(now.time)
      play.textContent = now.playing ? 'Pause' : 'Play'
    }, 200)
  }
  function watchLive(id) {
    send({ t: 'unwatch' })
    send({ t: 'watch', token: replayToken, id })
    state.viewerOpen = true
    stage.replaceChildren(p('Connecting to the live match…', 'muted'))
  }
  const close = () => {
    state.viewerOpen = false
    send({ t: 'unwatch' })
    flyKeys.f = flyKeys.s = flyKeys.u = 0
    world?.disableFly?.()
    const view = document.getElementById('view')
    const home = document.getElementById('stage')
    if (view && home && view.parentElement !== home) home.appendChild(view)
    world?.setDemo()
    forgetReplay()
    panel.remove()
  }
  panel.replaceChildren(
    h('h3', 'Match Viewer'),
    search,
    button('Search', 'primary', loadList),
    button('Close', 'ghost', close),
    list,
    stage,
  )
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadList() })
  loadList()
}

function showAdmin() {
  let panel = document.getElementById('admin-panel')
  if (!panel) {
    panel = document.createElement('div')
    panel.id = 'admin-panel'
    document.body.append(panel)
  }
  panel.replaceChildren()
  const search = document.createElement('input')
  search.placeholder = 'Player in recordings'
  const hints = document.createElement('div')
  hints.className = 'suggest'
  const list = document.createElement('div')
  list.className = 'list'
  const stage = document.createElement('div')
  search.addEventListener('input', async () => {
    hints.replaceChildren()
    const q = search.value.trim()
    if (!q) return
    try {
      const data = await api(`/api/admin/suggest?q=${encodeURIComponent(q)}`)
      for (const name of data.names || []) {
        const choice = document.createElement('button')
        choice.type = 'button'
        choice.textContent = name
        choice.addEventListener('click', () => { search.value = name; hints.replaceChildren(); loadRecs() })
        hints.append(choice)
      }
    } catch (err) { toast(err.message) }
  })
  async function loadRecs() {
    list.replaceChildren()
    stage.replaceChildren()
    try {
      const data = await api(`/api/admin/recordings?username=${encodeURIComponent(search.value.trim())}`)
      const rows = data.recordings || []
      if (!rows.length) list.append(p('No recordings.', 'muted'))
      rows.forEach((row, i) => {
        const when = row.played_at ? new Date(row.played_at).toLocaleString() : ''
        list.append(button(`${i + 1}. ${row.usernames} · ${row.score_home}-${row.score_away} · ${row.mode} · ${when}`, 'ghost', () => openRec(row.id)))
      })
    } catch (err) { toast(err.message) }
  }
  async function openRec(id) {
    if (openRec.timer) clearInterval(openRec.timer)
    stage.replaceChildren()
    const data = await api(`/api/admin/recordings/${id}`)
    const view = document.getElementById('view')
    const screen = document.createElement('div')
    screen.className = 'replay-stage'
    if (view) screen.appendChild(view)
    const spec = MODES[data.mode] || { length: 7, width: 4.2 }
    world?.loadReplay(data.frames || [], { length: spec.length, width: spec.width, goalW: GOAL_W, goalH: GOAL_H })
    const play = document.createElement('button')
    play.type = 'button'
    play.className = 'ghost'
    play.textContent = 'Pause'
    const range = document.createElement('input')
    range.type = 'range'
    range.min = '0'
    range.step = '0.1'
    const clock = world?.replayClock() || { end: 0.1 }
    range.max = String(Math.max(0.1, clock.end))
    range.value = '0'
    play.addEventListener('click', () => {
      const on = world?.replayPlaying()
      world?.replayPlaying(!on)
      play.textContent = on ? 'Play' : 'Pause'
    })
    range.addEventListener('input', () => world?.seekReplay(Number(range.value)))
    const controls = document.createElement('div')
    controls.className = 'replay-controls'
    controls.append(play, range)
    const log = document.createElement('div')
    log.className = 'chat-log'
    for (const line of data.chat || []) {
      const row = document.createElement('div')
      row.textContent = `${line.name}: ${line.text}`
      log.append(row)
    }
    if (!log.childNodes.length) log.append(p('No match chat.', 'muted'))
    stage.append(screen, controls, log)
    requestAnimationFrame(() => world?.resize())
    openRec.timer = setInterval(() => {
      if (!document.body.contains(screen)) {
        clearInterval(openRec.timer)
        const home = document.getElementById('stage')
        if (view && home && view.parentElement !== home) home.appendChild(view)
        world?.setDemo()
        world?.resize()
        return
      }
      const now = world?.replayClock()
      if (!now || document.activeElement === range) return
      range.max = String(Math.max(0.1, now.end))
      range.value = String(now.time)
      play.textContent = now.playing ? 'Pause' : 'Play'
    }, 200)
  }
  async function loadNotes() {
    list.replaceChildren()
    stage.replaceChildren()
    try {
      const reports = await api('/api/admin/reports')
      const notes = await api('/api/admin/feedback')
      for (const row of reports.reports || []) {
        const line = document.createElement('div')
        line.className = 'member'
        line.append(p(`${row.reporter}: ${row.body}`, 'muted'))
        if (row.matchCode) line.append(button(row.matchCode, 'ghost', () => openReplayViewer(row.matchCode)))
        list.append(line)
      }
      for (const row of notes.feedback || []) {
        const line = document.createElement('div')
        line.className = 'member'
        line.append(p(`${row.username}: ${row.text}`, 'muted'))
        if (row.matchCode) line.append(button(row.matchCode, 'ghost', () => openReplayViewer(row.matchCode)))
        list.append(line)
      }
      if (!list.childNodes.length) list.append(p('No notes.', 'muted'))
    } catch (err) { toast(err.message) }
  }
  async function loadFiles() {
    list.replaceChildren()
    stage.replaceChildren()
    try {
      const data = await api(`/api/admin/chats?username=${encodeURIComponent(search.value.trim())}`)
      for (const line of data.dms || []) list.append(p(`DM ${line.from_id}→${line.to_id}: ${line.body}`, 'muted'))
      for (const line of data.chats || []) list.append(p(`${line.channel} · ${line.username}: ${line.body}`, 'muted'))
      if (!list.childNodes.length) list.append(p('No saved chats.', 'muted'))
    } catch (err) { toast(err.message) }
  }
  panel.append(
    h('h3', 'Admin'),
    search,
    hints,
    button('Recordings', 'primary', loadRecs),
    button('Files', 'ghost', loadFiles),
    button('Notes', 'ghost', loadNotes),
    button('Close', 'ghost', () => panel.remove()),
    list,
    stage,
  )
  loadRecs()
}

async function boot() {
  render()
  setupInput()
  syncTouch()
  const canvas = document.createElement('canvas')
  canvas.id = 'view'
  stage.appendChild(canvas)
  try {
    world = await createWorld(canvas)
    world.setInputSource(() => currentStick())
    world.setDriveFollow(() => state.scheme === 'phone' && joy.active && !look.drag && !look.held)
    world.setNamer((id, name) => shown(id, name))
    state.firstPerson = false
    world.setFirstPerson(false)
  } catch (err) {
    console.error(err)
  }
  try {
    const data = await api('/api/me')
    state.me = data.user
    if (state.me) {
      await refreshMe()
      await refreshNotes()
      await loadStaffNotes()
      connect()
      state.screen = 'home'
    } else state.screen = 'auth'
  } catch {
    state.screen = 'auth'
  }
  render()
  const adminDot = document.createElement('button')
  adminDot.id = 'admin-dot'
  adminDot.type = 'button'
  adminDot.addEventListener('click', async () => {
    const code = prompt('Admin code')
    if (!code) return
    try {
      await api('/api/admin/unlock', { code })
      showAdmin()
    } catch (err) { toast(err.message) }
  })
  document.body.append(adminDot)
  setInterval(async () => {
    if (!state.me || state.screen === 'match') return
    const before = JSON.stringify(state.notes)
    try { await refreshNotes() } catch { return }
    if (JSON.stringify(state.notes) !== before && (state.screen === 'home' || state.screen === 'lobby')) render()
  }, 12000)
}

boot()
