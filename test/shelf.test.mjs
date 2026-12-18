import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { runInNewContext } from 'node:vm'
import { normalizeState, handle } from '../index.js'
const base = resolve('.tmp')
mkdirSync(base, { recursive: true })
const home = mkdtempSync(join(base, 'shelf-'))
process.env.DSH_HOME = home
after(() => {
  assert.equal(dirname(home), base)
  rmSync(home, { recursive: true })
})
async function request(path, data, extra = {}, registry) {
  const req = Readable.from(data === undefined ? [] : [Buffer.from(JSON.stringify(data))])
  req.method = data === undefined ? 'GET' : 'POST'
  req.headers = { 'x-session-shelf': '1', 'content-type': 'application/json', ...extra }
  req.url = '/dsh-session-shelf-api/' + path
  const res = { writeHead(status) { this.status = status }, end(raw) { this.body = JSON.parse(raw) } }
  await handle(req, res, { workspaceRegistry: registry })
  return res
}
test('state normalization removes duplicates and invalid IDs', () => {
  assert.deepEqual(normalizeState({ tracked: [' a ', 1, 'a', 'b', '', 'c'.repeat(201)] }).tracked, ['a', 'b'])
})
test('invalid request context and format are rejected', async () => {
  assert.equal((await request('state', undefined, { 'x-session-shelf': '' })).status, 403)
  assert.equal((await request('state', {}, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await request('state', {}, { 'content-type': 'text/plain' })).status, 415)
})
test('preserves order during collapse and respects first message source', async () => {
  for (const [id, kinds] of [['a', ['user', 'schedule']], ['b', ['schedule', 'user']]]) {
    const dir = join(home, 'sessions', 'demo', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'session.v4.jsonl'), kinds.map(kind => JSON.stringify({ type: 'user/message', data: { source: { kind } } })).join('\n'))
  }
  await request('state', { tracked: ['session-a', 'session-b'], order: { pin: ['session-a'] } })
  await request('state', { collapsed: true })
  const { state } = (await request('state')).body
  assert.equal(state.collapsed, true)
  assert.deepEqual(state.order.pin, ['session-a'])
  assert.deepEqual((await request('scheduled')).body.ids, ['session-b'])
})
test('pin uses the host registry and active archive needs confirmation', async () => {
  let pinned, stopped = false
  const registry = { pinSession(id) { pinned = id }, unpinSession() { pinned = null },
    archiveSession(id, options) { if (!options.stopActivity) throw Object.assign(new Error('busy'), { activity: ['running'] }); stopped = true } }
  const row = { sessionId: 'demo' }
  await request('pin', row, {}, registry)
  assert.equal(pinned, 'demo')
  await request('pin', { ...row, pinned: false }, {}, registry)
  assert.equal(pinned, null)
  assert.equal((await request('archive', row, {}, registry)).status, 409)
  assert.equal(stopped, false)
  assert.equal((await request('archive', { ...row, stopActivity: true }, {}, registry)).status, 200)
  assert.equal(stopped, true)
})
test('client registers under the new bundle name', () => {
  let mod
  runInNewContext(readFileSync('client.js','utf8'), {window:{__ModuleLoader__:{load(value) { mod = value }}}})
  assert.equal(mod.id, 'dsh-session-shelf')
  assert.equal(typeof mod.factory().apply, 'function')
})
