import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import { start } from '../server/index.js'

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']
  const match = /md=([^;]+)/.exec(list.join(';'))
  return match ? `md=${match[1]}` : ''
}

function client(port) {
  const jar = { cookie: '' }
  return {
    jar,
    async call(method, path, body) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', cookie: jar.cookie },
        body: body ? JSON.stringify(body) : undefined,
      })
      const next = cookieFrom(res)
      if (next) jar.cookie = next
      return { status: res.status, data: await res.json().catch(() => ({})) }
    },
  }
}

function socket(port, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Cookie: cookie } })
    const inbox = []
    ws.on('message', (buf) => inbox.push(JSON.parse(String(buf))))
    ws.on('error', reject)
    ws.on('open', () => resolve({
      ws,
      inbox,
      send(msg) { ws.send(JSON.stringify(msg)) },
      async waitFor(pred, ms = 4000) {
        const startAt = Date.now()
        while (Date.now() - startAt < ms) {
          const found = inbox.find(pred)
          if (found) return found
          await new Promise((r) => setTimeout(r, 20))
        }
        throw new Error('timed out')
      },
    }))
  })
}

test('host stays host after a reconnect, and a party invite is stored', async () => {
  const app = await start({ port: 0, dbPath: ':memory:' })
  try {
    const ada = client(app.port)
    const bea = client(app.port)
    assert.equal((await ada.call('POST', '/api/signup', { username: 'Ada', password: 'secret' })).status, 200)
    assert.equal((await bea.call('POST', '/api/signup', { username: 'Bea', password: 'secret' })).status, 200)
    const first = await socket(app.port, ada.jar.cookie)
    await first.waitFor((m) => m.t === 'ready')
    first.send({ t: 'host', mode: '1v1', minutes: 3, goalies: false })
    const room = await first.waitFor((m) => m.t === 'room')
    assert.equal(Number(room.hostId), (await ada.call('GET', '/api/me')).data.user.id)
    first.ws.close()
    await new Promise((r) => setTimeout(r, 50))
    const again = await socket(app.port, ada.jar.cookie)
    await again.waitFor((m) => m.t === 'room' || m.t === 'ready')
    again.send({ t: 'start' })
    const err = await again.waitFor((m) => m.t === 'error')
    assert.equal(err.message, 'Invite a friend, or tap Our team vs bots.')
    const me = await ada.call('GET', '/api/me')
    const beaUser = await bea.call('GET', '/api/me')
    again.send({ t: 'party-invite', id: beaUser.data.user.id })
    await new Promise((r) => setTimeout(r, 250))
    const notes = await bea.call('GET', '/api/notifications')
    assert.equal(notes.data.notifications.some((n) => n.kind === 'party_invite'), true)
    assert.equal((await ada.call('POST', '/api/friends', { username: 'Bea' })).status, 200)
    assert.equal((await ada.call('POST', '/api/friends/cancel', { id: beaUser.data.user.id })).status, 200)
    const after = await bea.call('GET', '/api/notifications')
    assert.equal(after.data.notifications.some((n) => n.kind === 'friend_request'), false)
    assert.equal(me.data.user.username, 'Ada')
    again.ws.close()
  } finally {
    await app.close()
  }
})

test('admin username is not a bypass and a bad code is rejected', async () => {
  const app = await start({ port: 0, dbPath: ':memory:' })
  try {
    const admin = client(app.port)
    assert.equal((await admin.call('POST', '/api/signup', { username: 'admin', password: 'secret' })).status, 200)
    assert.equal((await admin.call('GET', '/api/admin/reports')).status, 403)
    assert.equal((await admin.call('POST', '/api/admin/unlock', { code: 'nope' })).status, 403)
  } finally {
    await app.close()
  }
})
