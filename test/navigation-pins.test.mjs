import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { handle } from '../index.js'

const scratch = resolve('.tmp')
mkdirSync(scratch, { recursive: true })
const tick = () => new Promise(resolve => setImmediate(resolve))
const launcher = 'gallery'

function profile(t) {
  const dir = mkdtempSync(join(scratch, 'nav-pins-'))
  t.after(() => {
    assert.equal(dirname(dir), scratch)
    rmSync(dir, { recursive: true })
  })
  return { dir, patchPath: join(dir, 'cordis.patch.yml') }
}

async function request(profileContext, path, method = 'GET', payload, extraHeaders = {}) {
  const req = Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))])
  Object.assign(req, { method, url: `/dsh-session-shelf-api/${path}`, headers: {
    'x-session-shelf': '1', 'content-type': 'application/json', ...extraHeaders,
  } })
  const res = { writeHead(status) { this.status = status }, end(raw) { this.body = JSON.parse(raw) } }
  await handle(req, res, { profileContext })
  return res
}

function snapshotStore(initial) {
  const listeners = new Set()
  let value = initial
  return { getSnapshot: () => value, subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }, set(next) { value = next; for (const fn of listeners) fn() } }
}

function modelPanelPins() {
  const store = snapshotStore([])
  return { unpinned: store, setPinned(id, pinned) {
    const current = store.getSnapshot()
    if (id === 'plugins' || current.includes(id) !== pinned) return
    store.set(pinned ? current.filter(entry => entry !== id) : [...current, id])
  } }
}

function makeClient(context, { waitFirstGet = null, createPanelPins = modelPanelPins, beforeRequest } = {}) {
  let mod, dispose, slotListener, row
  const calls = []
  const doc = { documentElement: { lang: 'zh' } }
  const window = { setTimeout, clearTimeout, __ModuleLoader__: { load(value) { mod = value } } }
  const slots = { entriesOfSlot: () => row ? [row] : [], subscribe(name, fn) {
    assert.equal(name, 'sidebar')
    slotListener = fn
    return () => { slotListener = undefined }
  } }
  runInNewContext(readFileSync('client.js', 'utf8'), { document: doc, window, fetch: async (url, options) => {
    assert.equal(url, '/dsh-session-shelf-api/navigation-pins')
    const { method = 'GET', headers, body } = options
    const value = body && JSON.parse(body)
    calls.push({ method, value })
    if (method === 'GET' && waitFirstGet) await waitFirstGet
    await beforeRequest?.(method, value)
    const response = await request(context, 'navigation-pins', method, value, {
      'x-session-shelf': headers['X-Session-Shelf'],
    })
    return { ok: response.status === 200, status: response.status, json: async () => response.body }
  } })
  mod.factory().apply({ slots, effect(start, label) {
    if (label.endsWith(': remember navigation pins')) dispose = start()
  } })
  return { calls, dispose, mount() {
    const pins = createPanelPins()
    row = { locale: 'sidebar', children: { 'sidebar.panellist.actions': true },
      inject: () => ({ hooks: { entryPins: pins.unpinned }, setPinned: pins.setPinned }) }
    slotListener?.()
    return pins
  } }
}

async function saved(context) {
  const response = await request(context, 'navigation-pins')
  assert.equal(response.status, 200)
  return response.body.unpinned
}

async function restartRoundTrip(t, createPanelPins) {
  const context = profile(t)
  const one = makeClient(context, { createPanelPins })
  const before = one.mount()
  await tick()
  before.setPinned(launcher, false)
  before.setPinned('plugins', false)
  await tick()
  assert.deepEqual(await saved(context), [launcher])
  assert.equal(one.calls.filter(call => call.method === 'POST').length, 1)
  one.dispose()

  const two = makeClient(context, { createPanelPins })
  const after = two.mount()
  await tick()
  assert.deepEqual([...after.unpinned.getSnapshot()], [launcher])
  assert.deepEqual(two.calls.map(call => call.method), ['GET'])
  after.setPinned(launcher, true)
  await tick()
  assert.deepEqual(await saved(context), [])
  two.dispose()

  const three = makeClient(context, { createPanelPins })
  const again = three.mount()
  await tick()
  assert.deepEqual([...again.unpinned.getSnapshot()], [])
  three.dispose()
}

test('a fresh launcher restores unpin and later re-pin from the Host file', async (t) => {
  await restartRoundTrip(t, modelPanelPins)
})

test('input during initial restore wins, and a replaced sidebar rebinds', async (t) => {
  const context = profile(t)
  assert.equal((await request(context, 'navigation-pins', 'POST', { changes: [[launcher, true]] })).status, 200)
  let release
  const client = makeClient(context, { waitFirstGet: new Promise(resolve => { release = resolve }) })
  const first = client.mount()
  first.setPinned(launcher, false)
  first.setPinned(launcher, true)
  first.setPinned('settings', false)
  release()
  await tick()
  assert.deepEqual([...first.unpinned.getSnapshot()], ['settings'])
  assert.deepEqual(await saved(context), ['settings'])
  const second = client.mount()
  await tick()
  first.setPinned('unused', false)
  assert.deepEqual([...second.unpinned.getSnapshot()], ['settings'])
  assert.deepEqual(await saved(context), ['settings'])
  client.dispose()
})

test('profile-local delta updates keep other launchers and reject fixed or cross-site changes', async (t) => {
  const a = profile(t)
  const b = profile(t)
  const post = (changes, headers) => request(a, 'navigation-pins', 'POST', { changes }, headers)
  await Promise.all([post([[launcher, true]]), post([['settings', true]])])
  assert.deepEqual(await saved(a), [launcher, 'settings'])
  assert.deepEqual(await saved(b), [])
  assert.equal((await post([[launcher, false], ['plugins', true]])).status, 400)
  assert.equal((await post([[launcher, false]], { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.deepEqual(await saved(a), [launcher, 'settings'])
})

test('a rapid re-pin is saved even while the unpin request is in flight', { timeout: 1000 }, async (t) => {
  const context = profile(t)
  let releaseFirst, secondStarted
  const firstMayFinish = new Promise(resolve => { releaseFirst = resolve })
  const secondPost = new Promise(resolve => { secondStarted = resolve })
  const client = makeClient(context, { beforeRequest(method, body) {
    if (method !== 'POST') return
    if (body.changes[0][1]) return firstMayFinish
    secondStarted()
  } })
  const launcherPins = client.mount()
  await tick()
  launcherPins.setPinned(launcher, false)
  launcherPins.setPinned(launcher, true)
  releaseFirst()
  await secondPost
  await tick()
  assert.deepEqual(await saved(context), [])
  client.dispose()
})

const runtime = process.env.SHELF_DSH_INSTALL_DIR
test('installed DSH: native pin store works and legacy preferences migrate without touching profile patch',
  { skip: !runtime }, async (t) => {
    const { stripTypeScriptTypes } = await import('node:module')
    const sourcePath = join(dirname(runtime), 'dsh-client-ui-sidebar', 'src/client/panel-pins.ts')
    const source = stripTypeScriptTypes(readFileSync(sourcePath, 'utf8')).replace(/^import .*$/m, '').replace(/\bexport /g, '')
    const createPanelPins = runInNewContext(`${source}\ncreatePanelPins`, { createSnapshotStore: snapshotStore })
    await restartRoundTrip(t, createPanelPins)
    const context = { ...profile(t), installAnchor: join(runtime, 'package.json') }
    const legacy = [
      '- id: unrelated', '  name: another-plugin', '  config: { unpinned: [ignore] }',
      '- id: sidebar-pin-memory', '  name: "@local/dsh-sidebar-pin-memory"',
      '  config:', '    unpinned: [gallery, plugins, gallery]', '',
    ].join('\n')
    writeFileSync(context.patchPath, legacy)
    assert.deepEqual(await saved(context), [launcher])
    const imported = join(context.dir, 'integrations', 'dsh-session-shelf', 'navigation-pins.json')
    assert.deepEqual(JSON.parse(readFileSync(imported, 'utf8')).unpinned, [launcher])
    assert.equal((await request(context, 'navigation-pins', 'POST', { changes: [[launcher, false]] })).status, 200)
    assert.deepEqual(await saved(context), [])
    assert.equal(readFileSync(context.patchPath, 'utf8'), legacy)
  })
