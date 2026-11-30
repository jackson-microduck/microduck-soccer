import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import { start } from '../server/index.js'

function cookieFrom(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || '']
  const match = /md=([^;]+)/.exec(list.join(';'))
  return match ? `md=${match[1]}` : ''
}

test('every account is listed online first, then A to Z', async () => {
  const app = await start({ port: 0, dbPath: ':memory:' })
  try {
    const jar = { cookie: '' }
    async function call(method, path, body) {
      const res = await fetch(`http://127.0.0.1:${app.port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', cookie: jar.cookie },
        body: body ? JSON.stringify(body) : undefined,
      })
      const next = cookieFrom(res)
      if (next) jar.cookie = next
      return { status: res.status, data: await res.json().catch(() => ({})) }
    }
    assert.equal((await call('POST', '/api/signup', { username: 'Cyd', password: 'secret' })).status, 200)
    assert.equal((await call('POST', '/api/signup', { username: 'Bea', password: 'secret' })).status, 200)
    assert.equal((await call('POST', '/api/signup', { username: 'Ada', password: 'secret' })).status, 200)
    const sock = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${app.port}`, { headers: { Cookie: jar.cookie } })
      ws.on('message', (buf) => {
        if (JSON.parse(String(buf)).t === 'ready') resolve(ws)
      })
      ws.on('error', reject)
    })
    const list = await call('GET', '/api/players/all')
    assert.equal(list.status, 200)
    assert.deepEqual(list.data.players.map((p) => p.username), ['Ada', 'Bea', 'Cyd'])
    assert.equal(list.data.players[0].online, true)
    assert.equal(list.data.players[1].online, false)
    assert.equal(list.data.players[0].rank, 'Hatchling')
    assert.equal(list.data.players[0].goals, 0)
    sock.close()
  } finally {
    await app.close()
  }
})
