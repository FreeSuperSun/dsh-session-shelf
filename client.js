/**
 * dsh-session-shelf — Client half.
 *
 * A fixed, always-visible "activity" section at the top of the workspace
 * sidebar: every Session that is running, waiting for the user, finished but
 * unread, or pinned — across every workspace — so a Session does not get lost
 * in a workspace the user is not looking at.
 *
 * Why DOM integration: the workspace sidebar (`sidebar.workspaces`) is a
 * `single` slot with no section-level extension point, and the built-in
 * "Pin" row action already hoists a Session inside its own workspace group.
 * So this plugin reuses the native pin set as its 置顶 group and draws one
 * extra block between the official section header and the scrolling list,
 * using the documented integration markers `data-sidebar-workspace-header`
 * and `data-sidebar-list-area`. If a future release drops those markers the
 * block simply stops rendering (it never breaks the sidebar).
 *
 * Structure (top to bottom), fixed between groups, reorderable within a group:
 *   置顶 → 等我回话 → 跑完未读 → 在跑 → 已看过
 *
 * Lifecycle:
 *   - enters: running / pendingInteraction / completionUnread / pinned, and
 *     any Session the user opens in the main view — clicking a Session in the
 *     workspace list below puts it into 已看过 at once, even when it is idle.
 *   - leaves only on an explicit act: the 收起 button in the section header
 *     folds away the "已看过" rows (read, nothing left to do, not the Session
 *     the user is looking at), the per-row × button closes one conversation
 *     (the one on screen included), or the per-row 归档 button files a Session
 *     into the app's own archive set. Nothing leaves on a timer or on focus
 *     changes.
 *   - the Session open in the main view is highlighted and is never folded.
 *   - archived Sessions are excluded.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-shelf',
  factory(require) {
    const API = '/dsh-session-shelf-api'
    // How often the section re-asks the Host which Sessions belong to schedule tasks.
    const SCHEDULED_REFRESH_MS = 5000
    const STYLE_ID = 'dsh-session-shelf-style'
    const ROOT_ATTR = 'data-dsh-session-shelf'
    // Beaten by every render; a block whose beat stopped is left over by a dead
    // plugin instance and gets removed by the next one to mount.
    const BEAT_ATTR = 'data-dshss-beat'
    const DEAD_BLOCK_MS = 8000
    // Marks the CSS above keys off; set on host nodes, never on our own row.
    const PIN_SCROLL_ATTR = 'data-dshss-sidebar-scroll'
    const PIN_ROOT_ATTR = 'data-dshss-ws-root'
    const GROUPS = ['pin', 'waiting', 'unread', 'running', 'seen']
    const GROUP_LABEL = {
      pin: { zh: '置顶', en: 'Pinned' },
      waiting: { zh: '等我回话', en: 'Waiting on you' },
      unread: { zh: '跑完未读', en: 'Finished, unread' },
      running: { zh: '在跑', en: 'Running' },
      seen: { zh: '已看过', en: 'Seen' },
    }
    const MAX_ORDER = 500
    const MAX_ID_LENGTH = 200

    /** Deduplicated, bounded list of Session ids. */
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
    const SAVE_DEBOUNCE_MS = 300
    const MOUNT_DEBOUNCE_MS = 120

    function detectAppBase(doc, href) {
      const strip = (value) => String(value || '').replace(/\/+$/, '')
      const fromPath = (path) => {
        const match = /^(.*?)\/plugins\//.exec(String(path || ''))
        return match ? strip(match[1]) : null
      }
      if (!doc) return ''
      try {
        const src = doc.currentScript && doc.currentScript.src
        if (src) {
          const base = fromPath(new URL(src, doc.baseURI || href).pathname)
          if (base !== null) return base
        }
      } catch (error) {
        // Non-browser or non-script loading: fall through.
      }
      try {
        const scripts = doc.querySelectorAll ? doc.querySelectorAll('script[src]') : []
        for (const element of scripts) {
          const base = fromPath(new URL(element.src, doc.baseURI || href).pathname)
          if (base !== null) return base
        }
      } catch (error) {
        // Minimal DOM without querySelectorAll.
      }
      try {
        const path = new URL(doc.baseURI).pathname
        if (path.endsWith('/')) return strip(path)
      } catch (error) {
        // No document.baseURI.
      }
      return ''
    }

    const APP_BASE = detectAppBase(
      typeof document === 'undefined' ? null : document,
      typeof location === 'undefined' ? '' : location.href,
    )

    function absAppPath(path) {
      const value = String(path == null ? '' : path)
      if (!value || value[0] !== '/' || value[1] === '/') return value
      if (!APP_BASE || value === APP_BASE || value.indexOf(`${APP_BASE}/`) === 0) return value
      return APP_BASE + value
    }

    const CSS = `
[${ROOT_ATTR}] {
  --dshss-row-height: 32px;
  flex: none;
  display: flex;
  flex-direction: column;
  margin: 0 0 6px;
  /* No horizontal padding here: every row carries the native 3px paint inset
     and 12px row padding itself, so text and hover fill line up with the
     workspace rows instead of being indented twice. */
  padding: 0 0 6px;
  min-width: 0;
  /* 和下面的工作区列表分开：一条分隔线加两侧留白，两块钱一眼能看出是两块。
     用官方侧栏自己的边框色，深浅主题都跟着走。 */
  border-bottom: 1px solid var(--dsw-alias-border-l, rgba(127, 127, 127, 0.22));
}
[${ROOT_ATTR}][hidden] { display: none !important; }
[${ROOT_ATTR}] .dshss-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 calc(var(--dsh-sidebar-row-padding, 12px) + 4px) 0 var(--dsh-sidebar-row-padding, 12px);
  box-sizing: border-box;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 32px;
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
  width: 100%;
  text-align: left;
  min-width: 0;
}
[${ROOT_ATTR}] .dshss-head:hover { background-color: var(--dsw-alias-interactive-bg-hover); }
[${ROOT_ATTR}] .dshss-chevron {
  flex: none;
  width: 12px;
  height: 12px;
  transition: transform 140ms ease;
}
[${ROOT_ATTR}] .dshss-head[aria-expanded="false"] .dshss-chevron { transform: rotate(-90deg); }
[${ROOT_ATTR}] .dshss-head:focus-visible { outline: 1px solid currentColor; outline-offset: -2px; }
[${ROOT_ATTR}] .dshss-workspace-toggle[hidden] { display: none; }
[${ROOT_ATTR}] .dshss-workspace-toggle { border-top: 1px solid var(--dsw-alias-border-l); }
[${ROOT_ATTR}] .dshss-label { flex: none; }
[${ROOT_ATTR}] .dshss-count {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
/* 28px 的点击区，右缘再多留 4px，别贴着侧栏边界。 */
[${ROOT_ATTR}] .dshss-sweep {
  flex: none;
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  opacity: 0.7;
  cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}
[${ROOT_ATTR}] .dshss-head:hover .dshss-sweep { opacity: 0.9; }
[${ROOT_ATTR}] .dshss-sweep[hidden] { display: none; }
[${ROOT_ATTR}] .dshss-sweep:hover,
[${ROOT_ATTR}] .dshss-sweep:focus-visible {
  opacity: 1;
  background-color: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
[${ROOT_ATTR}] .dshss-sweep:focus-visible {
  outline: 1px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
[${ROOT_ATTR}] .dshss-sweep svg { display: block; width: 16px; height: 16px; }
[${ROOT_ATTR}] .dshss-body {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 0;
  max-height: 232px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}
[${ROOT_ATTR}].is-collapsed .dshss-body { display: none; }
/* 收起时只留一行标题，分隔线底下不用再留那么大的空。 */
[${ROOT_ATTR}].is-collapsed { padding-bottom: 2px; }
[${ROOT_ATTR}] .dshss-empty {
  flex: none;
  padding: 4px var(--dsh-sidebar-row-padding, 12px) 6px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
}
[${ROOT_ATTR}] .dshss-gap { flex: none; height: 5px; }
/* Same geometry as the native session row: 32px tall, 3px transparent
   paint inset, 9px content padding, 14px/20px label. */
[${ROOT_ATTR}] .dshss-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 0;
  box-sizing: border-box;
  height: var(--dshss-row-height);
  border-inline: var(--dsh-sidebar-paint-inset, 3px) solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  background-clip: padding-box;
  padding: 0 8px;
  padding-inline-start: calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px));
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  line-height: 20px;
  min-width: 0;
  cursor: pointer;
  user-select: none;
}
[${ROOT_ATTR}] .dshss-row:hover { background-color: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
[${ROOT_ATTR}] .dshss-row.is-current,
[${ROOT_ATTR}] .dshss-row.is-current:hover {
  position: relative;
  background-color: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
[${ROOT_ATTR}] .dshss-row.is-current::before {
  content: "";
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 2px;
  border-radius: 1px;
  background: var(--dsw-alias-state-business-primary);
}
[${ROOT_ATTR}] .dshss-row.is-dragging { opacity: 0.45; }
[${ROOT_ATTR}] .dshss-row.is-drop-before { box-shadow: inset 0 2px 0 0 var(--dsw-alias-state-business-primary); }
[${ROOT_ATTR}] .dshss-row.is-drop-after { box-shadow: inset 0 -2px 0 0 var(--dsw-alias-state-business-primary); }
/* Same 16px gutter, 10px dot and 14px spinner as the native Session row. */
[${ROOT_ATTR}] .dshss-dot {
  flex: none;
  width: 16px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-tertiary);
}
[${ROOT_ATTR}] .dshss-dot::after {
  content: "";
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: currentColor;
}
[${ROOT_ATTR}] .dshss-dot[data-kind="waiting"] { color: var(--dsw-alias-state-warn-primary); }
[${ROOT_ATTR}] .dshss-dot[data-kind="unread"] { color: var(--dsw-alias-state-success-primary); }
[${ROOT_ATTR}] .dshss-dot[data-kind="idle"] { color: var(--dsw-alias-state-idle-primary); }
[${ROOT_ATTR}] .dshss-dot[data-kind="running"] { color: var(--dsw-alias-label-primary); }
[${ROOT_ATTR}] .dshss-dot[data-kind="running"]::after { content: none; }
[${ROOT_ATTR}] .dshss-spinner { flex: none; display: block; }
[${ROOT_ATTR}] .dshss-spinner-motion { transform-origin: 50% 50%; animation: dshss-orbit 1.5s linear infinite; }
@keyframes dshss-orbit { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { [${ROOT_ATTR}] .dshss-spinner-motion { animation: none; } }
[${ROOT_ATTR}] .dshss-rowbtn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: 2px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  /* 2026-12-08: 行内按钮（固定 / 取消固定 / ×）常驻显示，不再悬停才出现。 */
  opacity: 0.55;
  cursor: pointer;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}
[${ROOT_ATTR}] .dshss-row:hover .dshss-rowbtn,
[${ROOT_ATTR}] .dshss-rowbtn:focus-visible { opacity: 1; }
[${ROOT_ATTR}] .dshss-rowbtn:hover {
  background-color: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
[${ROOT_ATTR}] .dshss-rowbtn:focus-visible {
  outline: 1px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
[${ROOT_ATTR}] .dshss-archive:hover {
  color: var(--dsw-alias-state-warning-primary, #b8791a);
}
[${ROOT_ATTR}] .dshss-close:hover {
  color: var(--dsw-alias-state-error-primary, #d64545);
}
[${ROOT_ATTR}] .dshss-rowbtn svg { display: block; width: 14px; height: 14px; }
[${ROOT_ATTR}] .dshss-title {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0 6px 0 var(--dsh-sidebar-label-gap, 6px);
  font-size: 14px;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 2026-12-13: 工作区名永远全长显示，不再截断。它是行的"来源"信息，
   短了就认不出来；宽度让左边的标题让位（标题自带 ellipsis），所以这里
   flex 不收缩、也不设 max-width，只靠 nowrap 保持一行。 */
[${ROOT_ATTR}] .dshss-ws {
  flex: 0 0 auto;
  min-width: max-content;
  max-width: none;
  margin-inline-end: 6px;
  line-height: 20px;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
[${ROOT_ATTR}] .dshss-grip {
  flex: none;
  width: 10px;
  color: var(--dsw-alias-label-tertiary);
  opacity: 0;
  font-size: 11px;
  line-height: 1;
  cursor: grab;
}
[${ROOT_ATTR}] .dshss-row:hover .dshss-grip { opacity: 0.7; }
/* Pin everything above the workspace list. The native sidebar scroller lays its
   sections out as a grid whose workspace row is max-content, so the workspace
   browser grows to its content and the shell scroller (menus included) does the
   scrolling. Give that row the remaining height and let the browser fill it, so
   only the list inside it scrolls. The marks are set by pinLayout() and dropped
   again when the sidebar collapses into the rail, where this container is a
   flex column instead of a grid. */
[data-dshss-sidebar-scroll] {
  grid-template-rows: 8px max-content 2px minmax(0, 1fr) !important;
}
[data-dshss-ws-root] {
  flex: 1 1 auto !important;
  min-height: 0 !important;
  max-height: none !important;
}
[data-dshss-ws-root] > [${ROOT_ATTR}].is-workspace-collapsed:not([hidden]) ~ :is([data-sidebar-list-area], :has([data-sidebar-list-area])) {
  display: none !important;
}
[data-dshss-ws-root] > [${ROOT_ATTR}].is-workspace-collapsed:not(.is-collapsed) {
  flex: 1 1 0;
  min-height: 0;
}
[data-dshss-ws-root] > [${ROOT_ATTR}].is-workspace-collapsed .dshss-body {
  flex: 1 1 auto;
  min-height: 0;
  max-height: none;
}
`

    const CHEVRON_SVG =
      '<svg class="dshss-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M4 6.5L8 10.5L12 6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'

    /** "Fold to the top" glyph: a tray line with an arrow rising into it. */
    const SWEEP_SVG =
      '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M3.5 12.75h9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '<path d="M8 10.25V3.25" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
      '<path d="M5 6.25L8 3.25L11 6.25" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>'

    const pinMark = (off) => `<svg viewBox="0 0 20 20" fill="none" aria-hidden="true" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.45"><path d="M6 3h8l-1.3 6 3.3 3H4l3.3-3Z M10 12v5"/>${off ? '<path d="M2 2l16 16"/>' : ''}</svg>`
    const UNPIN_SVG = pinMark(true)
    const PIN_SVG = pinMark(false)

    /** × : close one conversation from the section (the header folds all). */
    const REMOVE_SVG =
      '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '</svg>'

    const STATE_DOT_SPINNER =
      '<svg class="dshss-spinner" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><g class="dshss-spinner-motion"><circle cx="8" cy="8" r="2"/><path fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" d="M2 8a6 6 0 0 1 9-5.2M14 8a6 6 0 0 1-9 5.2"/></g></svg>'

    /** Archive box: file this Session into the app's own archive set. */
    const ARCHIVE_SVG =
      '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<rect x="2" y="2.6" width="12" height="3.3" rx="1" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M3.2 5.9v6.5a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.9" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
      '<path d="M6.2 8.9h3.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>' +
      '</svg>'

    function isZh() {
      try {
        const lang = String(document.documentElement.lang || navigator.language || '')
        return /^zh/i.test(lang)
      } catch (error) {
        return true
      }
    }

    function textOf(row) {
      const title = row && typeof row.displayTitle === 'string' ? row.displayTitle : ''
      const trimmed = title.trim()
      return trimmed.length > 0 ? trimmed : ''
    }

    function basename(path) {
      const value = String(path || '')
        .replace(/[/\\]+$/, '')
        .split(/[/\\]/)
      return value[value.length - 1] || ''
    }

    /** Read a Map-or-object snapshot as [id, value] pairs. */
    function entriesOf(value) {
      const out = []
      if (!value) return out
      if (typeof value.forEach === 'function' && typeof value.keys === 'function') {
        value.forEach((entry, id) => out.push([id, entry]))
        return out
      }
      if (typeof value === 'object') {
        for (const id of Object.keys(value)) out.push([id, value[id]])
      }
      return out
    }

    // This is the app launcher in the left navigation, not Session pinning.
    function connectNavigationPins(slots) {
      if (typeof slots?.entriesOfSlot !== 'function' || typeof slots.subscribe !== 'function') return
      const endpoint = absAppPath(`${API}/navigation-pins`)
      const validId = (id) => typeof id === 'string' && id !== 'plugins'
        && id.length > 0 && id.length <= MAX_ID_LENGTH && id === id.trim()
      const ids = (value) => new Set(Array.isArray(value) ? value.filter(validId).slice(0, MAX_ORDER) : [])
      let binding

      function connect() {
        const entry = slots.entriesOfSlot('sidebar').find((item) =>
          item.locale === 'sidebar' && item.children?.['sidebar.panellist.actions'])
        if (entry === binding?.entry) return
        binding?.stop()
        binding = undefined
        const face = entry?.inject?.()
        const pins = face?.hooks?.entryPins
        if (typeof pins?.subscribe !== 'function' || typeof pins.getSnapshot !== 'function'
          || typeof face.setPinned !== 'function') return
        let previous = ids(pins.getSnapshot())
        const pending = new Map([...previous].map((id) => [id, { unpinned: true }]))
        let stopped = false
        let running = false
        let hydrated = false
        let restoring = false
        let failures = 0
        let retryTimer

        async function run() {
          if (stopped || running || (hydrated && pending.size === 0)) return
          running = true
          try {
            if (!hydrated) {
              const saved = await fetchJson(endpoint)
              if (stopped) return
              if (!Array.isArray(saved?.unpinned)) throw new Error('invalid navigation preferences')
              const target = ids(saved.unpinned)
              for (const [id, { unpinned }] of pending) unpinned ? target.add(id) : target.delete(id)
              restoring = true
              try {
                for (const id of previous) if (!target.has(id)) face.setPinned(id, true)
                for (const id of target) if (!previous.has(id)) face.setPinned(id, false)
              } finally {
                restoring = false
                previous = ids(pins.getSnapshot())
              }
              hydrated = true
            }
            if (pending.size) {
              const batch = [...pending].slice(0, MAX_ORDER)
              await fetchJson(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ changes: batch.map(([id, value]) => [id, value.unpinned]) }),
              })
              for (const [id, value] of batch) if (pending.get(id) === value) pending.delete(id)
            }
            failures = 0
          } catch {
            failures += 1
          } finally {
            running = false
            if (!stopped && failures < 5 && (!hydrated || pending.size)) {
              retryTimer = window.setTimeout(run, failures ? 250 * 2 ** (failures - 1) : 0)
            }
          }
        }

        const off = pins.subscribe(() => {
          if (stopped || restoring) return
          const next = ids(pins.getSnapshot())
          for (const id of previous) if (!next.has(id)) pending.set(id, { unpinned: false })
          for (const id of next) if (!previous.has(id)) pending.set(id, { unpinned: true })
          previous = next
          failures = 0
          window.clearTimeout(retryTimer)
          void run()
        })
        binding = { entry, stop() {
          stopped = true
          window.clearTimeout(retryTimer)
          off()
        } }
        void run()
      }

      const off = slots.subscribe('sidebar', connect)
      connect()
      return () => { off(); binding?.stop() }
    }

    /** Canonical shape shared by the Host file and the in-memory copy. */
    function normalizeState(input, base) {
      const source = input && typeof input === 'object' ? input : {}
      const sourceOrder = source.order && typeof source.order === 'object' ? source.order : {}
      const baseOrder = (base && base.order) || {}
      const order = {}
      for (const group of GROUPS) {
        const value = Array.isArray(sourceOrder[group]) ? sourceOrder[group] : baseOrder[group]
        order[group] = Array.isArray(value)
          ? value.filter((id) => typeof id === 'string' && id.length > 0).slice(0, MAX_ORDER)
          : []
      }
      return {
        collapsed: typeof source.collapsed === 'boolean' ? source.collapsed : Boolean(base && base.collapsed),
        tracked: Array.isArray(source.tracked)
          ? idList(source.tracked)
          : idList(base && base.tracked),
        order,
      }
    }

    return {
      inject: ['sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'workspaces', 'locale', 'contextMenus', 'slots'],
      apply(ctx) {
        ctx.effect(() => connectNavigationPins(ctx.slots), 'session-shelf: remember navigation pins')
        const zh = isZh()
        const t = (key) => {
          if (key === 'section') return zh ? '活动' : 'Active'
          if (key === 'workspaceSection') return zh ? '工作空间' : 'Workspaces'
          if (key === 'sweep') return zh ? '收起' : 'Tidy'
          if (key === 'sweepTitle') return zh ? '收起已看过、不需要再操作的会话' : 'Fold away seen Sessions that need nothing more'
          if (key === 'unpin') return zh ? '取消置顶' : 'Unpin'
          if (key === 'pin') return zh ? '锁定到活动区（置顶）' : 'Pin to Active (keep on top)'
          if (key === 'remove')
            return zh
              ? '关闭这个对话（会话本身保留，可再从工作区打开）'
              : 'Close this conversation (the Session itself stays)'
          if (key === 'closeCurrent')
            return zh ? '关闭当前对话，回到工作区' : 'Close the open conversation and go back'
          if (key === 'archive')
            return zh ? '归档（收进归档区，可随时取消归档）' : 'Archive (restorable from the archive)'
          if (key === 'archiveStop')
            return zh
              ? '这个会话还有正在跑的工作。停止它并归档吗？'
              : 'This Session still has running work. Stop it and archive?'
          if (key === 'archiveFailed') return zh ? '归档失败' : 'Archive failed'
          if (key === 'empty') return ''
          return (GROUP_LABEL[key] && (zh ? GROUP_LABEL[key].zh : GROUP_LABEL[key].en)) || key
        }

        const doc = document

        let state = normalizeState({})
        let element = null
        let body = null
        let headLabel = null
        let headCount = null
        let sweepButton = null
        let observer = null
        let keepAlive
        let mountTimer = null
        let renderFrame = 0
        let lastSignature = ''
        let saveTimer = null
        let disposed = false
        /** Ids of Sessions a schedule task created; the Host classifies them. */
        const scheduledIds = new Set()
        let scheduledTimer = null
        /** The model the last paint drew, so the 收起 button acts on what is on screen. */
        let lastModel = null
        /** What we last saw as the main-view Session, to repaint when it changes. */
        let prevMainId
        /**
         * Sessions closed or archived by hand from this section. The workspace
         * list repaints asynchronously, so a just-closed conversation can still
         * be the main-view one for a frame; without this it would be tracked
         * right back into 已看过. It only stays out while it needs no attention:
         * a new turn, a pin or reopening it in the main view brings it back.
         */
        const recentlyClosed = new Set()

        // ---- state persistence -------------------------------------------------

        function cache() {
          try {
            window.localStorage.setItem('dsh.session-shelf.state', JSON.stringify(state))
          } catch (error) {
            // Private mode or a locked store: persistence is best effort.
          }
        }

        function cached() {
          try {
            const raw = window.localStorage.getItem('dsh.session-shelf.state')
            return raw ? normalizeState(JSON.parse(raw)) : null
          } catch (error) {
            return null
          }
        }

        function scheduleSave() {
          cache()
          if (saveTimer !== undefined) window.clearTimeout(saveTimer)
          saveTimer = window.setTimeout(() => {
            saveTimer = undefined
            fetchJson(absAppPath(`${API}/state`), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ state }),
            }).catch(() => {
              // Offline: the localStorage copy stays authoritative for this browser.
            })
          }, SAVE_DEBOUNCE_MS)
        }

        async function loadState() {
          const local = cached()
          if (local) {
            state = normalizeState(local, state)
            scheduleRender()
          }
          try {
            const bodyJson = await fetchJson(absAppPath(`${API}/state`))
            const remote = normalizeState(bodyJson && bodyJson.state, state)
            state = normalizeState(remote, state)
            cache()
            scheduleRender()
          } catch (error) {
            // Host route unavailable (older build): keep the local copy.
          }
        }

        /**
         * Drop remembered schedule-created Sessions from tracked / order. They
         * are never shown in the section, even if they were followed earlier
         * (已看过) or pinned from the registry before this rule existed.
         */
        function pruneScheduled() {
          if (scheduledIds.size === 0) return
          const tracked = state.tracked.filter((id) => !scheduledIds.has(id))
          const order = {}
          let changed = tracked.length !== state.tracked.length
          for (const group of GROUPS) {
            const before = state.order[group] || []
            order[group] = before.filter((id) => !scheduledIds.has(id))
            if (order[group].length !== before.length) changed = true
          }
          if (!changed) return
          state = normalizeState({ ...state, tracked, order }, state)
          scheduleSave()
        }

        /**
         * Ask the Host which Sessions were created by a schedule task. Their
         * results are delivered elsewhere (e.g. another channel), so they stay out of
         * the activity section. Until the Host answers, show everything rather
         * than hide a Session on a guess; on a later failure keep the last
         * known classification.
         */
        async function refreshScheduled() {
          if (disposed) return
          try {
            const answer = await fetchJson(absAppPath(`${API}/scheduled`))
            if (disposed || !answer || !Array.isArray(answer.ids)) return
            const next = new Set(answer.ids.filter((id) => typeof id === 'string' && id.length > 0))
            let changed = next.size !== scheduledIds.size
            if (!changed) {
              for (const id of next) {
                if (!scheduledIds.has(id)) {
                  changed = true
                  break
                }
              }
            }
            if (changed) {
              scheduledIds.clear()
              for (const id of next) scheduledIds.add(id)
            }
            pruneScheduled()
            if (changed) {
              lastSignature = ''
              scheduleRender()
            }
          } catch (error) {
            // A Host without this route (older build) or offline: show all.
          }
        }

        /**
         * Lock or unlock one Session through the Host's own workspace registry,
         * so the pin lands in the pinned set every client already reads
         * (`workspaces.list.pinnedSessionIds`) — the official sidebar shows it
         * too, there is only one pinned set.
         */
        function setPinned(sessionId, pinned) {
          if (!sessionId) return
          fetchJson(absAppPath(`${API}/pin`), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId, pinned }),
          })
            .then(() => {
              // Let the next paint rebuild rows even if only pins changed.
              lastSignature = ''
              scheduleRender()
            })
            .catch((error) => {
              console.warn('[dsh-session-shelf] pin failed:', error)
            })
        }

        /** Ask a yes/no question without assuming the page has confirm(). */
        function askYes(question) {
          try {
            return window.confirm(question) === true
          } catch (error) {
            return false
          }
        }

        /** Leave the main view: the conversation on screen is released. */
        function leaveMain() {
          try {
            if (ctx.uiWorkspace && typeof ctx.uiWorkspace.clearMain === 'function') ctx.uiWorkspace.clearMain()
          } catch (error) {
            console.warn('[dsh-session-shelf] could not leave the main view:', error)
          }
        }

        /**
         * Stop following one Session here: it leaves `tracked` and every group's
         * order. The Session itself is untouched — history, pin and running state
         * all stay, and the workspace list below keeps showing it.
         */
        function forget(sessionId) {
          recentlyClosed.add(sessionId)
          const order = {}
          for (const group of GROUPS) {
            order[group] = (state.order[group] || []).filter((entry) => entry !== sessionId)
          }
          state = normalizeState(
            { ...state, tracked: state.tracked.filter((entry) => entry !== sessionId), order },
            state,
          )
          scheduleSave()
          lastSignature = ''
          scheduleRender()
        }

        /**
         * Per-row ×: close one conversation. Closing the one on screen also leaves
         * the main view — that is what closing means for a tab-like conversation —
         * while the Session keeps its history and can be reopened from the list.
         */
        function closeSession(sessionId) {
          if (!sessionId) return
          const wasCurrent = Boolean(lastModel && lastModel.mainId === sessionId)
          forget(sessionId)
          if (wasCurrent) leaveMain()
        }

        /**
         * Per-row 归档: file the Session into the app's own archive set through the
         * Host's workspace registry — the same set the official sidebar 归档 writes
         * — so it leaves every list and stays restorable. Work that is still
         * running is refused first; stopping it is the user's decision.
         */
        function archive(sessionId) {
          if (!sessionId) return
          const wasCurrent = Boolean(lastModel && lastModel.mainId === sessionId)
          const send = (stopActivity) =>
            requestJson(absAppPath(`${API}/archive`), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(stopActivity === true ? { sessionId, stopActivity: true } : { sessionId }),
            })
          const finish = () => {
            forget(sessionId)
            if (wasCurrent) leaveMain()
          }
          send(false)
            .then((reply) => {
              if (reply.ok) {
                finish()
                return
              }
              const code = reply.body && reply.body.code
              if (code === 'workspace/session-active') {
                if (!askYes(t('archiveStop'))) return
                return send(true).then((retry) => {
                  if (retry.ok) finish()
                  else console.warn('[dsh-session-shelf] ' + t('archiveFailed') + ':', retry.body)
                })
              }
              console.warn('[dsh-session-shelf] ' + t('archiveFailed') + ':', reply.body)
            })
            .catch((error) => {
              console.warn('[dsh-session-shelf] archive failed:', error)
            })
        }

        // ---- derived model -----------------------------------------------------

        /**
         * One read of the three stores. A store that is not mounted yet (or a
         * context that has gone away) yields null instead of throwing: the block
         * then simply draws nothing, which is what a missing store looks like.
         */
        function readSnapshot() {
          const read = (fn) => {
            try {
              const value = fn()
              return value === undefined ? null : value
            } catch (error) {
              return null
            }
          }
          const list = read(() =>
            ctx.sessions && ctx.sessions.list ? ctx.sessions.list.getSnapshot() : undefined)
          const statuses = read(() =>
            ctx.uiSession && ctx.uiSession.sessionStatus
              ? ctx.uiSession.sessionStatus.getSnapshot()
              : undefined)
          const workspaces = read(() =>
            ctx.workspaces && ctx.workspaces.list ? ctx.workspaces.list.getSnapshot() : undefined)
          return { list, statuses, workspaces }
        }

        /** Workspace display name for one Session, or '' when ungrouped. */
        function workspaceNameOf(workspaces, sessionId) {
          const items = (workspaces && workspaces.items) || []
          for (const item of items) {
            if (item && Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId)) {
              const title = typeof item.title === 'string' ? item.title.trim() : ''
              if (title.length > 0) return title
              const path = item.cwd || item.path || item.directory || ''
              const label = basename(path)
              if (label.length > 0) return label
              break
            }
          }
          return ''
        }

        /**
         * How many child agents of one Session are still working.
         *
         * A Session whose own turn has already finished but whose subagent is
         * still running is NOT idle: the official sidebar reads the same
         * subagent catalog and shows it as 进行中 with "n 个子智能体运行中". Its
         * child rows are separate Sessions in the list, so the parent looks
         * finished unless we look the children up here.
         */
        function runningChildCountOf(list, parentId, statusMap) {
          const catalog = list && list.projectionsBySession && list.projectionsBySession[parentId]
            ? list.projectionsBySession[parentId].values &&
              list.projectionsBySession[parentId].values.subagentCatalog
            : undefined
          if (!Array.isArray(catalog)) return 0
          const byId = (list && list.byId) || {}
          let count = 0
          for (const child of catalog) {
            const id = child && child.id
            if (typeof id !== 'string' || id.length === 0) continue
            const status = statusMap.get(id)
            const running = (status ? status.running : undefined) ?? (byId[id] ? byId[id].running : undefined)
            if (running === true) count += 1
          }
          return count
        }

        /**
         * The status dot always mirrors the Session's real state, even when the
         * row is filed under 置顶: a pinned Session that is running must still
         * show running, or the pinned group would look idle forever. Running
         * child agents count as running too — that is still work in progress.
         */
        function kindOf(row, status, childRunning) {
          if (status && status.pendingInteraction) return 'waiting'
          if (status && status.completionUnread === true) return 'unread'
          if ((status && status.running === true) || row.running === true) return 'running'
          if (childRunning > 0) return 'running'
          return 'idle'
        }

        /** Live group for one Session: pin / waiting / unread / running. */
        function groupOf(row, status, pinned, childRunning) {
          if (!row || row.blank === true) return undefined
          if (row.origin === 'subagent' || row.parentId !== undefined) return undefined
          if (pinned) return 'pin'
          const pending = status && status.pendingInteraction
          if (pending) return 'waiting'
          if (status && status.completionUnread === true) return 'unread'
          if ((status && status.running === true) || row.running === true) return 'running'
          if (childRunning > 0) return 'running'
          return undefined
        }

        function collect() {
          const empty = {
            groups: { pin: [], waiting: [], unread: [], running: [], seen: [] },
            mainId: undefined,
            total: 0,
            sweepable: 0,
          }
          const { list, statuses, workspaces } = readSnapshot()
          if (!list) return empty
          const byId = list.byId || {}
          const statusMap = new Map(entriesOf(statuses))
          const pinnedIds = (workspaces && workspaces.pinnedSessionIds) || []
          const archivedIds = (workspaces && workspaces.archivedSessionIds) || []
          const archived = new Set(archivedIds)
          // Prune here too: loadState or a status repaint can race the refresh.
          pruneScheduled()
          const pinned = new Set(pinnedIds)

          let mainId
          for (const row of Object.values(byId)) {
            if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) {
              mainId = row.id
              break
            }
          }
          // Reopening a Session in the main view brings it back if closing it by
          // hand had taken it out of the section.
          if (mainId !== undefined && mainId !== prevMainId) recentlyClosed.delete(mainId)
          prevMainId = mainId

          const groups = { pin: [], waiting: [], unread: [], running: [], seen: [] }
          const push = (group, item) => {
            if (groups[group].length < 200) groups[group].push(item)
          }
          const itemOf = (row, id, group, seen, childRunning = 0) => ({
            id,
            title: textOf(row),
            workspace: workspaceNameOf(workspaces, id),
            group,
            seen,
            kind: kindOf(row, statusMap.get(id), childRunning),
            childRunning,
            updatedAt: typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : 0,
            current: id === mainId,
          })

          /** Sessions the section is following, including the ones already read. */
          const tracked = new Set(state.tracked)

          // Feature: whatever the user opens in the main view is followed from
          // that moment on. Clicking a Session in the workspace list below is
          // exactly that, so an idle Session the section had stopped following
          // reappears in 已看过 instead of staying out of sight. Blank,
          // sub-agent and archived Sessions are not "opened work" and stay out.
          if (mainId && !archived.has(mainId) && !recentlyClosed.has(mainId) && !scheduledIds.has(mainId)) {
            const mainRow = byId[mainId]
            if (
              mainRow &&
              mainRow.blank !== true &&
              mainRow.origin !== 'subagent' &&
              mainRow.parentId === undefined
            ) {
              tracked.add(mainId)
            }
          }

          // Only Sessions the Session list actually knows: a stale status entry
          // must never surface a row that cannot be opened or titled.
          const candidates = new Set(Object.keys(byId))

          for (const id of candidates) {
            if (scheduledIds.has(id)) {
              // Created by a schedule task: synced elsewhere, never listed here.
              tracked.delete(id)
              continue
            }
            if (archived.has(id)) continue
            const row = byId[id] || { id }
            // Child agents still working count as work in progress here too.
            const childRunning = runningChildCountOf(list, id, statusMap)
            const active = groupOf(row, statusMap.get(id), pinned.has(id), childRunning)
            if (active) {
              // Anything that needs attention gets followed again, even when a
              // previous 收起 had dropped it, and a Session closed by hand comes
              // back as soon as it has work again. A pinned-on-demand row is not
              // tracked: unpinning an idle Session should let it leave, not
              // park it in 已看过.
              recentlyClosed.delete(id)
              if (active !== 'pin') tracked.add(id)
              push(active, itemOf(row, id, active, false, childRunning))
              continue
            }
            // Closed or archived by hand: it stays out until it needs attention,
            // instead of being re-tracked the moment the list repaints.
            if (recentlyClosed.has(id)) {
              tracked.delete(id)
              continue
            }
            // Read, idle, nothing pending: it stays as "已看过" until 收起.
            if (tracked.has(id)) push('seen', itemOf(row, id, 'seen', true, childRunning))
          }

          // Forget Sessions the list dropped or the user archived, so the
          // tracking set cannot grow forever.
          for (const id of [...tracked]) {
            if (!candidates.has(id) || archived.has(id)) tracked.delete(id)
          }
          for (const id of [...recentlyClosed]) {
            if (!candidates.has(id)) recentlyClosed.delete(id)
          }
          const unchanged =
            tracked.size === state.tracked.length && state.tracked.every((id) => tracked.has(id))
          if (!unchanged) {
            state = normalizeState({ ...state, tracked: [...tracked] }, state)
            scheduleSave()
          }

          for (const group of GROUPS) {
            const stored = state.order[group] || []
            const rank = new Map()
            stored.forEach((id, index) => rank.set(id, index))
            const fresh = groups[group]
              .filter((item) => !rank.has(item.id))
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            const known = groups[group]
              .filter((item) => rank.has(item.id))
              .sort((a, b) => rank.get(a.id) - rank.get(b.id))
            groups[group] = [...fresh, ...known]
          }

          let total = 0
          for (const group of GROUPS) total += groups[group].length
          const sweepable = groups.seen.filter((item) => item.id !== mainId).length
          return { groups, mainId, total, sweepable }
        }

        /** The 收起 button: fold away read, idle rows — never the open Session. */
        function sweep() {
          const model = lastModel
          if (!model) return
          const removable = model.groups.seen
            .filter((item) => item.id !== model.mainId)
            .map((item) => item.id)
          if (removable.length === 0) return
          const drop = new Set(removable)
          const order = {}
          for (const group of GROUPS) {
            order[group] = (state.order[group] || []).filter((id) => !drop.has(id))
          }
          state = normalizeState(
            { ...state, tracked: state.tracked.filter((id) => !drop.has(id)), order },
            state,
          )
          scheduleSave()
          lastSignature = ''
          scheduleRender()
        }

        // ---- drawing -----------------------------------------------------------

        function ensureStyle() {
          if (doc.getElementById(STYLE_ID)) return
          const style = doc.createElement('style')
          style.id = STYLE_ID
          style.textContent = CSS
          ;(doc.head || doc.documentElement).appendChild(style)
        }

        function build() {
          const root = doc.createElement('div')
          root.setAttribute(ROOT_ATTR, '')
          root.setAttribute('role', 'region')

          // A div rather than a button: the header also carries the 收起 button
          // and interactive elements must not be nested inside each other.
          const head = doc.createElement('div')
          head.className = 'dshss-head'
          head.setAttribute('role', 'button')
          head.setAttribute('tabindex', '0')
          head.setAttribute('aria-expanded', 'true')
          head.innerHTML = CHEVRON_SVG
          headLabel = doc.createElement('span')
          headLabel.className = 'dshss-label'
          headLabel.textContent = t('section')
          headCount = doc.createElement('span')
          headCount.className = 'dshss-count'
          sweepButton = doc.createElement('button')
          sweepButton.type = 'button'
          sweepButton.className = 'dshss-sweep'
          sweepButton.innerHTML = SWEEP_SVG
          sweepButton.title = t('sweepTitle')
          sweepButton.setAttribute('aria-label', t('sweepTitle'))
          sweepButton.addEventListener('click', (event) => {
            event.stopPropagation()
            sweep()
          })
          head.append(headLabel, headCount, sweepButton)
          const toggleCollapsed = () => {
            state = normalizeState({ ...state, collapsed: !state.collapsed }, state)
            lastSignature = ''
            scheduleSave()
            scheduleRender()
          }
          head.addEventListener('click', toggleCollapsed)
          head.addEventListener('keydown', (event) => {
            if (event.target !== head) return
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggleCollapsed()
          })

          body = doc.createElement('div')
          body.className = 'dshss-body'
          body.setAttribute('role', 'list')
          // The app sidebar's wheel handoff listens on the viewport and, unless
          // the pointer is over the workspace list, prevents the default scroll
          // and scrolls the workspace list instead. While this list can still
          // move in the wheel's direction, keep the event here so native
          // scrolling applies; at its ends let it bubble and hand off as usual.
          body.addEventListener('wheel', (event) => {
            const delta = Number(event.deltaY) || 0
            if (delta === 0) return
            if (body.scrollHeight <= body.clientHeight + 1) return
            const canScroll = delta > 0
              ? body.scrollTop + body.clientHeight < body.scrollHeight - 1
              : body.scrollTop > 0
            if (canScroll) event.stopPropagation()
          }, { passive: true })

          const workspaceToggle = doc.createElement('button')
          workspaceToggle.type = 'button'
          workspaceToggle.className = 'dshss-head dshss-workspace-toggle'
          workspaceToggle.innerHTML = CHEVRON_SVG
          workspaceToggle.hidden = true
          const workspaceLabel = doc.createElement('span')
          workspaceToggle.append(workspaceLabel)
          const workspaceKey = 'dsh.session-shelf.workspace-collapsed'
          let workspaceCollapsed = false
          try { workspaceCollapsed = window.localStorage.getItem(workspaceKey) === 'true' } catch {}
          const syncWorkspace = () => {
            const parent = root.parentElement
            let list = root.nextElementSibling
            while (list && !list.matches('[data-sidebar-list-area]') && !list.querySelector('[data-sidebar-list-area]')) {
              list = list.nextElementSibling
            }
            const available = Boolean(parent?.hasAttribute(PIN_ROOT_ATTR) && list)
            workspaceToggle.hidden = !available
            root.classList.toggle('is-workspace-collapsed', available && workspaceCollapsed)
            workspaceToggle.setAttribute('aria-expanded', String(!workspaceCollapsed))
            workspaceLabel.textContent = t('workspaceSection')
          }
          workspaceToggle.addEventListener('click', () => {
            workspaceCollapsed = !workspaceCollapsed
            try { window.localStorage.setItem(workspaceKey, String(workspaceCollapsed)) } catch {}
            syncWorkspace()
          })
          root.append(head, body, workspaceToggle)
          return { root, head, body, syncWorkspace }
        }

        function signatureOf(model, hidden) {
          let out = `${hidden ? 'h' : 'v'}${state.collapsed ? 'c' : 'o'}${model.total === 0 ? 'e' : 'n'}${model.sweepable || 0}|`
          for (const group of GROUPS) {
            out += `${group}:`
            for (const item of model.groups[group]) {
              out += `${item.id},${item.kind},${item.seen ? 1 : 0},${item.current ? 1 : 0},${item.childRunning || 0},${item.title},${item.workspace};`
            }
            out += '|'
          }
          return out
        }

        function paint(ui, model) {
          lastModel = model
          const host = ui.root.parentElement
          // The icon-only rail has no room for row labels: stay out of the way.
          // Zero active Sessions is not a hiding reason: the section is a fixed
          // fixture of the workspace view, and an empty it says so in one line.
          const rail = host ? host.clientWidth < 120 : false
          const hidden = rail
          ui.syncWorkspace()
          const signature = signatureOf(model, hidden)
          if (signature === lastSignature) return
          lastSignature = signature

          ui.root.classList.toggle('is-collapsed', state.collapsed)
          ui.head.setAttribute('aria-expanded', state.collapsed ? 'false' : 'true')
          headLabel.textContent = t('section')
          headCount.textContent = ` · ${model.total}`
          // Always shown: a control that appears and disappears is harder to
          // find than one that simply does nothing when there is nothing to fold.
          if (sweepButton) sweepButton.hidden = false
          ui.root.hidden = hidden
          if (hidden) return

          const fragment = doc.createDocumentFragment()
          let first = true
          if (model.total === 0) {
            const empty = doc.createElement('div')
            empty.className = 'dshss-empty'
            empty.setAttribute('role', 'note')
            empty.textContent = zh ? '暂无活动会话' : 'No active sessions'
            fragment.appendChild(empty)
          }
          for (const group of GROUPS) {
            const items = model.groups[group]
            if (items.length === 0) continue
            if (!first) {
              const gap = doc.createElement('div')
              gap.className = 'dshss-gap'
              fragment.appendChild(gap)
            }
            first = false
            for (const item of items) fragment.appendChild(rowNode(item))
          }
          body.replaceChildren(fragment)
          syncSpinnerPhase(body)
        }

        // The native StateDot zeroes every animation's startTime on mount so all
        // spinners turn in lockstep. Rows are rebuilt on each render, so redoing it
        // here keeps several 在跑 rows from drifting apart.
        function syncSpinnerPhase(rootNode) {
          try {
            if (typeof rootNode.querySelectorAll !== 'function') return
            const nodes = rootNode.querySelectorAll('.dshss-spinner-motion')
            for (const node of nodes) {
              if (typeof node.getAnimations !== 'function') return
              for (const animation of node.getAnimations()) {
                animation.startTime = 0
              }
            }
          } catch (error) {
            return
          }
        }

        // Only idle, seen rows stay removed. Never add the action to workspace menus.
        const removableTargets = new WeakSet()
        ctx.effect(() => ctx.contextMenus.register({
          id: 'dsh-session-shelf.remove', target: 'session', order: 550,
          resolve: (target) => removableTargets.has(target) ? [{
            id: 'remove', label: zh ? '从活动区移除' : 'Remove from Active',
            run: () => { closeSession(target.sessionId) },
          }] : [],
        }), 'dsh-session-shelf: session menu')

        function rowNode(item) {
          const row = doc.createElement('div')
          row.className = 'dshss-row'
          if (item.current) row.classList.add('is-current')
          if (item.seen) row.classList.add('is-seen')
          row.setAttribute('role', 'listitem')
          row.dataset.sessionId = item.id
          row.dataset.group = item.group
          row.draggable = true
          const parts = [item.title || item.id]
          if (item.childRunning > 0) {
            parts.push(zh ? `${item.childRunning} 个子智能体正在运行` : `${item.childRunning} subagent(s) running`)
          }
          if (item.workspace) parts.push(item.workspace)
          row.title = parts.join('\n')

          const dot = doc.createElement('span')
          dot.className = 'dshss-dot'
          dot.dataset.kind = item.kind
          if (item.kind === 'running') dot.innerHTML = STATE_DOT_SPINNER

          const title = doc.createElement('span')
          title.className = 'dshss-title'
          title.textContent = item.title || (zh ? '未命名会话' : 'Untitled session')

          const ws = doc.createElement('span')
          ws.className = 'dshss-ws'
          ws.textContent = item.workspace

          const grip = doc.createElement('span')
          grip.className = 'dshss-grip'
          grip.textContent = '⋮⋮'
          grip.setAttribute('aria-hidden', 'true')

          row.append(dot, title, ws)
          // 归档: every row can be filed away, the one on screen included — the
          // app's own archive set takes it, so it leaves every list and can be
          // restored from the archive view.
          const archiveButton = doc.createElement('button')
          archiveButton.type = 'button'
          archiveButton.className = 'dshss-rowbtn dshss-archive'
          archiveButton.innerHTML = ARCHIVE_SVG
          archiveButton.title = t('archive')
          archiveButton.setAttribute('aria-label', t('archive'))
          archiveButton.addEventListener('mousedown', (event) => event.stopPropagation())
          archiveButton.addEventListener('click', (event) => {
            event.stopPropagation()
            archive(item.id)
          })
          // 锁定: any row that is not pinned yet can be pinned from the section
          // itself, so the workspace list is no longer the only way in.
          if (item.group !== 'pin') {
            const pin = doc.createElement('button')
            pin.type = 'button'
            pin.className = 'dshss-rowbtn dshss-pin'
            pin.innerHTML = PIN_SVG
            pin.title = t('pin')
            pin.setAttribute('aria-label', t('pin'))
            pin.addEventListener('mousedown', (event) => event.stopPropagation())
            pin.addEventListener('click', (event) => {
              event.stopPropagation()
              setPinned(item.id, true)
            })
            row.appendChild(pin)
          }
          // A pinned row offers the way back out, right where it is listed.
          if (item.group === 'pin') {
            const unpin = doc.createElement('button')
            unpin.type = 'button'
            unpin.className = 'dshss-rowbtn'
            unpin.innerHTML = UNPIN_SVG
            unpin.title = t('unpin')
            unpin.setAttribute('aria-label', t('unpin'))
            unpin.addEventListener('mousedown', (event) => event.stopPropagation())
            unpin.addEventListener('click', (event) => {
              event.stopPropagation()
              setPinned(item.id, false)
            })
            row.appendChild(unpin)
          }
          row.appendChild(archiveButton)
          // ×: close one conversation from here. The open one closes too — the
          // main view is released and the row leaves the section — while the
          // Session keeps its history, pin and running state.
          const close = doc.createElement('button')
          close.type = 'button'
          close.className = 'dshss-rowbtn dshss-remove dshss-close'
          close.innerHTML = REMOVE_SVG
          close.title = item.current ? t('closeCurrent') : t('remove')
          close.setAttribute('aria-label', close.title)
          close.addEventListener('mousedown', (event) => event.stopPropagation())
          close.addEventListener('click', (event) => {
            event.stopPropagation()
            closeSession(item.id)
          })
          row.appendChild(close)
          row.appendChild(grip)
          row.addEventListener('contextmenu', (event) => {
            event.preventDefault()
            event.stopPropagation()
            const value = { sessionId: item.id, displayTitle: item.title }
            if (item.seen) removableTargets.add(value)
            ctx.contextMenus.open({ kind: 'session', value }, { x: event.clientX, y: event.clientY })
          })
          row.addEventListener('click', () => {
            if (row.__dasDragged) {
              row.__dasDragged = false
              return
            }
            ctx.uiWorkspace.openSession(item.id)
          })
          wireDrag(row)
          return row
        }

        // ---- drag to reorder (within one group only) ---------------------------

        let dragging = null

        function clearDropMarks() {
          if (!body) return
          for (const row of body.children) {
            row.classList.remove('is-drop-before', 'is-drop-after')
          }
        }

        function wireDrag(row) {
          row.addEventListener('dragstart', (event) => {
            dragging = row
            row.classList.add('is-dragging')
            try {
              event.dataTransfer.setData('text/plain', row.dataset.sessionId)
              event.dataTransfer.effectAllowed = 'move'
            } catch (error) {
              // Older engines: drag still works from the closure above.
            }
          })
          row.addEventListener('dragover', (event) => {
            if (!dragging || dragging === row) return
            if (dragging.dataset.group !== row.dataset.group) return
            event.preventDefault()
            const rect = row.getBoundingClientRect()
            const after = event.clientY > rect.top + rect.height / 2
            clearDropMarks()
            row.classList.add(after ? 'is-drop-after' : 'is-drop-before')
          })
          row.addEventListener('drop', (event) => {
            if (!dragging || dragging === row) return
            if (dragging.dataset.group !== row.dataset.group) return
            event.preventDefault()
            const after = row.classList.contains('is-drop-after')
            clearDropMarks()
            const parent = row.parentElement
            if (!parent) return
            if (after) parent.insertBefore(dragging, row.nextSibling)
            else parent.insertBefore(dragging, row)
            commitOrder()
          })
          row.addEventListener('dragend', () => {
            row.classList.remove('is-dragging')
            row.__dasDragged = true
            if (dragging === row) dragging = null
            clearDropMarks()
            window.setTimeout(() => {
              row.__dasDragged = false
            }, 0)
          })
        }

        function commitOrder() {
          if (!body) return
          const order = { pin: [], waiting: [], unread: [], running: [] }
          for (const row of body.children) {
            const group = row.dataset.group
            if (order[group]) order[group].push(row.dataset.sessionId)
          }
          state = normalizeState({ ...state, order }, state)
          scheduleSave()
          scheduleRender()
        }

        // ---- mount / unmount ---------------------------------------------------

        function observeHost() {
          if (!observer) return
          const host = element && element.root.parentElement
          const target = host || doc.body
          if (observer.__target === target) return
          observer.disconnect()
          observer.observe(target, { childList: true })
          observer.__target = target
        }

        function mainSessionId() {
          const list = ctx.sessions.list.getSnapshot()
          const byId = (list && list.byId) || {}
          for (const row of Object.values(byId)) {
            if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return row.id
          }
          return undefined
        }

        function headerElement() {
          return doc.querySelector('[data-sidebar-workspace-header]')
        }

        function scrollHostOf(node) {
          if (typeof window.getComputedStyle !== 'function') return null
          let current = node ? node.parentElement : null
          let depth = 0
          while (current && depth < 12) {
            let overflowY = ''
            try {
              overflowY = window.getComputedStyle(current).overflowY
            } catch (error) {
              return null
            }
            if (overflowY === 'auto' || overflowY === 'scroll') return current
            current = current.parentElement
            depth += 1
          }
          return null
        }

        /**
         * Keep the menus above and this block fixed: hand the shell's section
         * scroller the remaining height for the workspace row, and let the
         * workspace browser fill it, so only the list below scrolls. Both marks
         * are dropped in the rail, whose container is a flex column, not a grid.
         */
        function pinLayout() {
          const header = headerElement()
          if (!header || !header.parentElement) return
          const workspaceRoot = header.parentElement
          const host = scrollHostOf(workspaceRoot)
          let wide = false
          if (host) {
            try {
              // Wide sidebar: grid sections; rail: flex column.
              wide = window.getComputedStyle(host).display === 'grid'
            } catch (error) {
              wide = false
            }
          }
          if (host && wide !== host.hasAttribute(PIN_SCROLL_ATTR)) {
            if (wide) host.setAttribute(PIN_SCROLL_ATTR, '')
            else host.removeAttribute(PIN_SCROLL_ATTR)
          }
          if (wide !== workspaceRoot.hasAttribute(PIN_ROOT_ATTR)) {
            if (wide) workspaceRoot.setAttribute(PIN_ROOT_ATTR, '')
            else workspaceRoot.removeAttribute(PIN_ROOT_ATTR)
          }
          // A sidebar rebuilt elsewhere can leave a stale mark behind.
          if (typeof doc.querySelectorAll === 'function') {
            for (const node of doc.querySelectorAll(`[${PIN_SCROLL_ATTR}]`)) {
              if (node !== host) node.removeAttribute(PIN_SCROLL_ATTR)
            }
          }
        }

        function mount() {
          if (disposed) return
          ensureStyle()
          const header = headerElement()
          if (!header || !header.parentElement) return
          pinLayout()
          dropDeadBlocks()
          if (
            element &&
            element.root.parentElement === header.parentElement &&
            element.root.previousSibling === header
          ) {
            return
          }
          if (element && element.root.parentElement) {
            // Still attached but in the old place: move it below the header.
            header.parentElement.insertBefore(element.root, header.nextSibling)
            return
          }
          if (!element) element = build()
          header.parentElement.insertBefore(element.root, header.nextSibling)
          scheduleRender()
        }

        function unmount() {
          if (element && element.root.parentElement) element.root.parentElement.removeChild(element.root)
          // Leave the host layout exactly as it was before we touched it.
          try {
            if (typeof doc.querySelectorAll === 'function') {
              for (const node of doc.querySelectorAll(`[${PIN_SCROLL_ATTR}],[${PIN_ROOT_ATTR}]`)) {
                node.removeAttribute(PIN_SCROLL_ATTR)
                node.removeAttribute(PIN_ROOT_ATTR)
              }
            }
          } catch (error) {
            // A detached document must not block teardown.
          }
        }

        /**
         * Remove blocks left behind by an instance that stopped rendering (its
         * context failed or was unloaded before it could clean up). A live
         * instance beats on every render; a dead one has no fresh beat.
         */
        function dropDeadBlocks() {
          try {
            if (typeof doc.querySelectorAll !== 'function') return
            const now = Date.now()
            for (const node of doc.querySelectorAll('[' + ROOT_ATTR + ']')) {
              if (element && node === element.root) continue
              const beat = Number(node.getAttribute(BEAT_ATTR) || 0)
              if (!beat || now - beat > DEAD_BLOCK_MS) {
                if (node.parentElement) node.parentElement.removeChild(node)
              }
            }
          } catch (error) {
            // A detached document must not block mounting.
          }
        }

        function scheduleRender() {
          if (disposed || renderFrame) return
          renderFrame = window.requestAnimationFrame(() => {
            renderFrame = 0
            if (disposed) return
            if (!element || !element.root.isConnected) {
              mount()
              return
            }
            if (dragging) {
              // Never rebuild the list under an in-flight drag; repaint after it ends.
              window.setTimeout(scheduleRender, 250)
              return
            }
            try {
              paint(element, collect())
              // Heartbeat: a block left behind by a dead plugin instance stops
              // beating, which is how mount() recognises and removes it.
              element.root.setAttribute(BEAT_ATTR, String(Date.now()))
            } catch (error) {
              console.warn('[dsh-session-shelf] render failed:', error)
            }
          })
        }

        function scheduleMount() {
          if (disposed || mountTimer) return
          mountTimer = window.setTimeout(() => {
            mountTimer = undefined
            mount()
            scheduleRender()
          }, MOUNT_DEBOUNCE_MS)
        }

        // ---- wiring ------------------------------------------------------------

        ctx.effect(() => {
          const unsubscribers = []
          const sub = (read, label) => {
            let store
            try {
              store = read()
            } catch (error) {
              // A service this build no longer exposes must not take the block
              // down with it: skip that store and draw from the others.
              console.warn('[dsh-session-shelf] store unavailable: ' + label, error)
              return
            }
            if (!store || typeof store.subscribe !== 'function') return
            unsubscribers.push(store.subscribe(() => scheduleRender()))
          }
          sub(() => ctx.sessions.list, 'sessions')
          sub(() => ctx.uiSession.sessionStatus, 'status')
          sub(() => ctx.workspaces.list, 'workspaces')

          observer = new MutationObserver(() => scheduleMount())
          observeHost()
          window.addEventListener('resize', scheduleRender)

          // The sidebar can be unmounted and rebuilt by the app shell; a cheap
          // periodic check re-attaches the block instead of observing the whole page.
          keepAlive = window.setInterval(() => {
            if (disposed) return
            observeHost()
            pinLayout()
            if (!element || !element.root.isConnected) {
              scheduleMount()
              return
            }
            try {
              if (mainSessionId() !== prevMainId) scheduleRender()
            } catch (error) {
              // A store that is still loading is not an error.
            }
          }, 1500)

          mount()
          scheduleRender()
          loadState()
          refreshScheduled()
          scheduledTimer = window.setInterval(refreshScheduled, SCHEDULED_REFRESH_MS)

          return () => {
            disposed = true
            for (const off of unsubscribers) {
              try {
                off()
              } catch (error) {
                // A torn-down store must not block the rest of the teardown.
              }
            }
            if (observer) observer.disconnect()
            observer = null
            if (keepAlive !== undefined) window.clearInterval(keepAlive)
            if (scheduledTimer !== null) window.clearInterval(scheduledTimer)
            scheduledTimer = null
            window.removeEventListener('resize', scheduleRender)
            if (mountTimer !== undefined) window.clearTimeout(mountTimer)
            if (saveTimer !== undefined) window.clearTimeout(saveTimer)
            if (renderFrame) window.cancelAnimationFrame(renderFrame)
            unmount()
            element = null
            body = null
            headLabel = null
            headCount = null
            sweepButton = null
          }
        }, 'session-shelf: sidebar section')
      },
    }

    function fetchJson(url, init) {
      return fetch(url, { ...init, headers: { ...init?.headers, 'X-Session-Shelf': '1' } }).then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
    }

    /**
     * Like fetchJson, but a non-2xx answer comes back as data instead of
     * throwing: 409 carries the refusal code (a Session whose work is running).
     */
    function requestJson(url, init) {
      return fetch(url, { ...init, headers: { ...init?.headers, 'X-Session-Shelf': '1' } }).then((response) =>
        response
          .json()
          .catch(() => ({}))
          .then((body) => ({ ok: response.ok, status: response.status, body })),
      )
    }
  },
})
