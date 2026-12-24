/**
 * Host half of dsh-session-shelf.
 *
 * The activity section itself is browser UI: the per-Session truth it reads
 * (running, waiting for the user, finished-unread, pinned) is client state and
 * the section has to sit inside the official workspace sidebar, so the drawing
 * half lives in client.js. What the Host owns is the small durable state the
 * page should not lose on reload:
 *
 *   <dshHome>/integrations/dsh-session-shelf/state.json
 *
 *   { collapsed: boolean, tracked: [], order: { pin: [], waiting: [], unread: [], running: [], seen: [] } }
 *
 *   `tracked` is the set of Sessions the section is currently following. A
 *   Session joins it while it is running, waiting, or finished-unread, and it
 *   stays after the user has read it (the "已看过" group) until the user presses
 *   the 收起 button — never because some timer or focus change decided so.
 *
 * Routes (registered on the shared WebServer, so they reuse the app's port):
 *
 *   GET  /dsh-session-shelf-api/state   current state, normalised
 *   POST /dsh-session-shelf-api/state   patch state, returns it back
 *   GET  /dsh-session-shelf-api/navigation-pins  unpinned launcher IDs
 *   POST /dsh-session-shelf-api/navigation-pins  update launcher IDs by delta
 *   POST /dsh-session-shelf-api/archive { sessionId, stopActivity } — file a
 *                                         Session into the registry's global
 *                                         archive set (the official sidebar's own
 *                                         归档), so it leaves every list and stays
 *                                         restorable. A Session with work still
 *                                         running is refused unless stopActivity.
 *   POST /dsh-session-shelf-api/pin     { sessionId, pinned } — lock / unlock a
 *                                         Session through the Host's own
 *                                         `workspaceRegistry`, the same call the
 *                                         official sidebar pin makes, so the pin
 *                                         lands in the one shared pinned set.
 *   GET  /dsh-session-shelf-api/scheduled  ids of Sessions created by a
 *                                         schedule task. The browser UI leaves
 *                                         these out of the activity section:
 *                                         their results are already delivered
 *                                         elsewhere (e.g. another channel). A Session a
 *                                         person opened and continued stays in
 *                                         the activity section as usual.
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as zlib from 'node:zlib'

const ROUTE = '/dsh-session-shelf-api'
const MAX_BODY_BYTES = 64 * 1024
const GROUPS = ['pin', 'waiting', 'unread', 'running', 'seen']
const MAX_ORDER = 500
const MAX_ID_LENGTH = 200
const NAVIGATION_PIN_FILE = 'navigation-pins.json'

export const DEFAULT_STATE = {
  collapsed: false,
  tracked: [],
  order: { pin: [], waiting: [], unread: [], running: [], seen: [] },
}

function dshHome() {
  const fromEnv = typeof process === 'object' && process !== null ? process.env.DSH_HOME : undefined
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

function statePath() {
  return join(dshHome(), 'integrations', 'dsh-session-shelf', 'state.json')
}

function navigationPinPath(profile) {
  const profileDir = profile?.dir || process.env.DSH_PROFILE_DIR
  const root = profileDir || dshHome()
  return join(root, 'integrations', 'dsh-session-shelf', NAVIGATION_PIN_FILE)
}

function isNavigationId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH && id === id.trim() && id !== 'plugins'
}

function navigationIds(value) {
  return Array.isArray(value) ? [...new Set(value.filter(isNavigationId))].slice(0, MAX_ORDER) : []
}

function readNavigationPins(path) {
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    return navigationIds(stored.unpinned)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function legacyNavigationPins(profile) {
  if (!profile?.installAnchor || !profile.patchPath) return []
  try {
    // Use DSH’s own patch parser. Never mount the old bundle or edit its config.
    const resolve = createRequire(profile.installAnchor)
    const moduleUrl = pathToFileURL(resolve.resolve('@deepseek-ai/dsh-app-boot')).href
    const { loadOptionalPatches } = await import(moduleUrl)
    const patches = loadOptionalPatches('dsh', profile.patchPath) ?? []
    const row = patches.findLast((patch) => patch?.id === 'sidebar-pin-memory'
      && patch.name === '@local/dsh-sidebar-pin-memory' && Array.isArray(patch.config?.unpinned))
    return navigationIds(row?.config?.unpinned)
  } catch {
    // Older / custom Hosts may not ship this parser. New preferences still work.
    return []
  }
}

function writeNavigationPins(path, unpinned) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ unpinned })}\n`, 'utf8')
  renameSync(temporary, path)
}

function idList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id.length === 0 || id.length > MAX_ID_LENGTH || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_ORDER) break
  }
  return out
}

/** Fold arbitrary input into a complete, valid state object. */
export function normalizeState(input, base = DEFAULT_STATE) {
  const source = input && typeof input === 'object' ? input : {}
  const sourceOrder = source.order && typeof source.order === 'object' ? source.order : {}
  const baseOrder = base.order || DEFAULT_STATE.order
  const order = {}
  for (const group of GROUPS) {
    order[group] = Array.isArray(sourceOrder[group])
      ? idList(sourceOrder[group])
      : idList(baseOrder[group])
  }
  const tracked = Array.isArray(source.tracked) ? idList(source.tracked) : idList(base.tracked)
  return {
    collapsed: typeof source.collapsed === 'boolean' ? source.collapsed : base.collapsed,
    tracked,
    order,
  }
}

function readState() {
  try {
    return normalizeState(JSON.parse(readFileSync(statePath(), 'utf8')))
  } catch (error) {
    // Missing or unreadable state is not an error: start from defaults.
    return normalizeState({})
  }
}

function writeState(state) {
  const path = statePath()
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return state
}

// ---- schedule-created Sessions -------------------------------------------

/**
 * A Session counts as created by a schedule task when its first message from
 * a person or a schedule (`source.kind` user / schedule — not the injected
 * instruction or context messages) came from a schedule. Later manual turns
 * do not change that: it is still the task's Session, listed in the workspace
 * and synced to another channel on its own. A Session a person started stays in the
 * activity section even when a schedule later posts into it.
 */
const sourceKinds = new Map()

function sessionSourceKind(file) {
  let stat
  try {
    stat = statSync(file)
  } catch (error) {
    return ''
  }
  const stamp = `${stat.mtimeMs}:${stat.size}`
  const hit = sourceKinds.get(file)
  if (hit && hit.stamp === stamp) return hit.kind
  let kind = ''
  try {
    const raw = readFileSync(file)
    const text = file.endsWith('.jsonl')
      ? raw.toString('utf8')
      : zlib.zstdDecompressSync(raw).toString('utf8')
    for (const line of text.split('\n')) {
      if (!line || line.indexOf('user/message') === -1) continue
      let event
      try {
        event = JSON.parse(line)
      } catch (error) {
        continue
      }
      if (!event || event.type !== 'user/message') continue
      const source = event.data && event.data.source && event.data.source.kind
      if (source === 'user' || source === 'schedule') {
        kind = source
        break
      }
    }
  } catch (error) {
    // Unreadable or unknown format: do not classify (never hide a Session on doubt).
    kind = ''
  }
  sourceKinds.set(file, { stamp, kind })
  return kind
}

/** Session id -> its log file, across every workspace under <dshHome>/sessions. */
function sessionLogIndex() {
  const index = new Map()
  const root = join(dshHome(), 'sessions')
  let cwdDirs
  try {
    cwdDirs = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return index
  }
  for (const cwdEntry of cwdDirs) {
    if (!cwdEntry.isDirectory()) continue
    const cwdDir = join(root, cwdEntry.name)
    let sessionDirs
    try {
      sessionDirs = readdirSync(cwdDir, { withFileTypes: true })
    } catch (error) {
      continue
    }
    for (const entry of sessionDirs) {
      if (!entry.isDirectory()) continue
      const id = entry.name.startsWith('session-') ? entry.name : `session-${entry.name}`
      if (index.has(id)) continue
      const dir = join(cwdDir, entry.name)
      let log
      try {
        log = readdirSync(dir, { withFileTypes: true }).find(
          (file) => file.isFile() && file.name.startsWith('session.') &&
            (file.name.endsWith('.zstd') || file.name.endsWith('.zst') || file.name.endsWith('.jsonl')),
        )
      } catch (error) {
        continue
      }
      if (log) index.set(id, join(dir, log.name))
    }
  }
  return index
}

/** Candidates: every Session a schedule task delivered to, plus ids we still remember. */
function scheduleCandidateIds() {
  const candidates = new Set()
  try {
    const store = JSON.parse(readFileSync(join(dshHome(), 'storages', 'schedule.json'), 'utf8'))
    const tasks = store && store.tables && store.tables.tasks
    if (tasks && typeof tasks === 'object') {
      for (const task of Object.values(tasks)) {
        if (!task || typeof task !== 'object') continue
        if (task.target && typeof task.target.sessionId === 'string') candidates.add(task.target.sessionId)
        if (task.lastDelivery && typeof task.lastDelivery.targetSessionId === 'string') {
          candidates.add(task.lastDelivery.targetSessionId)
        }
        const records = task.deliveryHistory && task.deliveryHistory.records
        if (Array.isArray(records)) {
          for (const record of records) {
            if (record && typeof record.targetSessionId === 'string') candidates.add(record.targetSessionId)
          }
        }
      }
    }
  } catch (error) {
    // No schedule storage (or an older layout): still clean ids we remember below.
  }
  // 已看过 / 置顶 等方式留下的 id: they may have dropped out of the task's
  // history window. Checking them lets the section forget them for good.
  const state = readState()
  for (const id of state.tracked) candidates.add(id)
  for (const group of GROUPS) for (const id of state.order[group] || []) candidates.add(id)
  return candidates
}

function scheduledSessionIds() {
  const candidates = scheduleCandidateIds()
  if (candidates.size === 0) return []
  const index = sessionLogIndex()
  const ids = []
  for (const id of candidates) {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) continue
    const file = index.get(id)
    if (file && sessionSourceKind(file) === 'schedule') ids.push(id)
  }
  return ids.sort()
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim().length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch (error) {
        reject(new Error('request body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

/** Resolved at call time: the registry may mount after this plugin does. */
function workspaceRegistry(ctx) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get('workspaceRegistry')
      if (service) return service
    }
  } catch (error) {
    // Not injected here: fall through to the plain property.
  }
  return ctx.workspaceRegistry
}

/**
 * Lock or unlock one Session through the Host's own registry, so the pin lands
 * in the same pinned set the official sidebar pin writes (and `pinnedSessionIds`
 * keeps telling every client the same story).
 */
async function handlePin(ctx, req, res) {
  let body
  try {
    body = await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error.message || error) })
    return
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  if (sessionId.length === 0 || sessionId.length > MAX_ID_LENGTH) {
    sendJson(res, 400, { ok: false, error: 'sessionId is required' })
    return
  }
  const pinned = body.pinned !== false
  const registry = workspaceRegistry(ctx)
  if (!registry || typeof registry.pinSession !== 'function' || typeof registry.unpinSession !== 'function') {
    sendJson(res, 503, { ok: false, error: 'workspace registry unavailable' })
    return
  }
  try {
    await (pinned ? registry.pinSession(sessionId) : registry.unpinSession(sessionId))
    sendJson(res, 200, { ok: true, sessionId, pinned })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: String(error?.message || error) })
  }
}

/**
 * File one Session into the registry's global archive set — the same set the
 * official sidebar 归档 writes — so the Session leaves every list and stays
 * restorable. A Session whose work is still running is refused as
 * `workspace/session-active` unless the caller asked to stop that work.
 */
async function handleArchive(ctx, req, res) {
  let body
  try {
    body = await readBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: String(error.message || error) })
    return
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  if (sessionId.length === 0 || sessionId.length > MAX_ID_LENGTH) {
    sendJson(res, 400, { ok: false, error: 'sessionId is required' })
    return
  }
  const stopActivity = body?.stopActivity === true
  const registry = workspaceRegistry(ctx)
  if (!registry || typeof registry.archiveSession !== 'function') {
    sendJson(res, 503, { ok: false, error: 'workspace registry unavailable' })
    return
  }
  try {
    await registry.archiveSession(sessionId, stopActivity ? { stopActivity: true } : {})
    sendJson(res, 200, { ok: true, sessionId, archived: true })
  } catch (error) {
    const name = String(error?.name || '')
    const message = String(error?.message || error)
    if (name === 'WorkspaceActiveSessionError' || Array.isArray(error?.activity)) {
      sendJson(res, 409, { ok: false, code: 'workspace/session-active', error: message })
      return
    }
    if (name === 'WorkspaceUnknownSessionError') {
      sendJson(res, 404, { ok: false, code: 'session/not-found', error: message })
      return
    }
    sendJson(res, 500, { ok: false, error: message })
  }
}

/**
 * `ctx` is passed per request (the router hands it over) so the handler can
 * reach services that mount later than this plugin.
 */
export async function handle(req, res, ctx) {
  const method = String(req.method || 'GET').toUpperCase()
  const path = String(req.url || '').split('?')[0]

  // This is an extra browser request guard, not a substitute for DSH authentication.
  const headers = req.headers || {}
  if (headers['x-session-shelf'] !== '1' || (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')) {
    sendJson(res, 403, { ok: false, error: 'expected a same-origin plugin request' })
    return
  }
  if (method === 'POST' && !/^application\/json(?:;|$)/i.test(headers['content-type'] || '')) {
    sendJson(res, 415, { ok: false, error: 'expected JSON' })
    return
  }

  if (path === `${ROUTE}/scheduled`) {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      sendJson(res, 200, { ok: true, ids: scheduledSessionIds() })
    } catch (error) {
      // 失败时返回空列表：浏览器端宁可不隐藏，也不误伤真人会话。
      sendJson(res, 500, { ok: false, ids: [], error: String(error?.message || error) })
    }
    return
  }

  if (path === `${ROUTE}/archive`) {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    await handleArchive(ctx, req, res)
    return
  }

  if (path === `${ROUTE}/pin`) {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    await handlePin(ctx, req, res)
    return
  }

  if (path === `${ROUTE}/navigation-pins`) {
    const profile = ctx?.profileContext
    const file = navigationPinPath(profile)
    if (method === 'GET') {
      try {
        let unpinned = readNavigationPins(file)
        if (unpinned === undefined) {
          const legacy = await legacyNavigationPins(profile)
          unpinned = readNavigationPins(file)
          if (unpinned === undefined) {
            if (legacy.length) writeNavigationPins(file, legacy)
            unpinned = legacy
          }
        }
        sendJson(res, 200, { ok: true, unpinned })
      } catch {
        sendJson(res, 500, { ok: false, error: 'navigation preferences could not be read' })
      }
      return
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let changes
    try {
      changes = (await readBody(req))?.changes
      if (!Array.isArray(changes) || changes.length > MAX_ORDER
        || changes.some(change => !Array.isArray(change) || change.length !== 2
          || !isNavigationId(change[0]) || typeof change[1] !== 'boolean')) {
        throw new Error('invalid navigation pin changes')
      }
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid navigation pin changes' })
      return
    }
    try {
      const first = readNavigationPins(file)
      const previous = first ?? await legacyNavigationPins(profile)
      // Another request may have finished during the first-import lookup.
      const ids = new Set(readNavigationPins(file) ?? previous)
      for (const [id, unpinned] of changes) unpinned ? ids.add(id) : ids.delete(id)
      if (ids.size > MAX_ORDER) {
        sendJson(res, 400, { ok: false, error: 'too many navigation entries' })
        return
      }
      const unpinned = [...ids].sort()
      writeNavigationPins(file, unpinned)
      sendJson(res, 200, { ok: true, unpinned })
    } catch {
      sendJson(res, 500, { ok: false, error: 'navigation preferences could not be saved' })
    }
    return
  }

  if (path === `${ROUTE}/state`) {
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, state: readState() })
      return
    }
    if (method === 'POST') {
      let body
      try {
        body = await readBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error.message || error) })
        return
      }
      const patch = body && typeof body === 'object' && body.state ? body.state : body
      try {
        sendJson(res, 200, { ok: true, state: writeState(normalizeState(patch, readState())) })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error.message || error) })
      }
      return
    }
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return
  }

  sendJson(res, 404, { ok: false, error: 'not found' })
}

/** The state route is served by the Host's shared WebServer. */
export const inject = ['webServer', 'profileContext']

export function apply(ctx) {
  const webServer = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
  if (!webServer || typeof webServer.register !== 'function') {
    ctx.logger?.warn?.('dsh-session-shelf: no WebServer available; ordering stays in memory')
    return
  }
  ctx.effect(
    () => webServer.register({ kind: 'prefix', path: ROUTE, handler: (req, res) => handle(req, res, ctx) }),
    'session-shelf: state route',
  )
}
