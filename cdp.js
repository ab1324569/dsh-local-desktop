/**
 * CDP bridge for dsh-local-desktop.
 *
 * Controls a Chromium/Edge page through the Chrome DevTools Protocol:
 *   - frames come from Page.startScreencast (browser-composited JPEG frames,
 *     not PrintWindow / desktop capture)
 *   - input is dispatched with Input.dispatchMouseEvent / dispatchKeyEvent /
 *     insertText, so it is real browser input even in a hidden/headless browser
 *
 * The browser page is what is controlled; browser chrome (tabs/address bar/
 * native context menus) is not part of the screencast.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function jpegSize(buf) {
  try {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
      const len = (buf[i + 2] << 8) | buf[i + 3]
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: (buf[i + 5] << 8) | buf[i + 6], width: (buf[i + 7] << 8) | buf[i + 8] }
      }
      if (len < 2) break
      i += 2 + len
    }
  } catch { /* ignore */ }
  return null
}

const KEY_MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, win: 4, cmd: 4, command: 4, shift: 8 }
const SPECIAL_KEYS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
}

export function createCdpBridge(options = {}) {
  const getPort = typeof options.getPort === 'function' ? options.getPort : () => 9222
  const getCaptureOptions = typeof options.getCaptureOptions === 'function' ? options.getCaptureOptions : () => ({})
  const launchBrowser = typeof options.launchBrowser === 'function' ? options.launchBrowser : async () => ({ ok: false, error: 'launchBrowser not configured' })
  const isActive = typeof options.isActive === 'function' ? options.isActive : () => true
  const log = typeof options.log === 'function' ? options.log : () => {}

  let ws = null
  let connected = false
  let connecting = null
  let intentionalClose = false
  let retryTimer = null
  let viewportTimer = null
  let viewport = null
  let viewportAt = 0
  let targetUrl = ''
  let targetTitle = ''
  let currentPort = 0
  let currentWsUrl = ''
  let followTimer = null
  let nextId = 1
  let pending = new Map()
  let frame = null
  let frameSeq = 0
  let frameAt = 0
  let frameWidth = 0
  let frameHeight = 0
  let frameTimes = []
  let fps = 0
  let status = 'idle'
  let lastError = ''

  function resetConnectionState() {
    connected = false
    frame = null
    frameSeq = 0
    frameAt = 0
    frameTimes = []
    fps = 0
  }

  function rejectPending(message) {
    const list = [...pending.values()]
    pending.clear()
    for (const p of list) { try { p.reject(new Error(message)) } catch { /* ignore */ } }
  }

  async function fetchJson(url, timeoutMs = 900) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }

  async function findPageTarget(port) {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 1000)
    if (!Array.isArray(list)) return null
    const pages = list.filter((t) => t && t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string')
    if (!pages.length) return null
    const normal = pages.find((t) => !String(t.url || '').startsWith('devtools://')) || pages[0]
    return { wsUrl: normal.webSocketDebuggerUrl, url: normal.url || '', title: normal.title || '' }
  }

  function scheduleReconnect() {
    if (retryTimer || intentionalClose || !isActive()) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (isActive() && !connected) ensure().catch(() => {})
    }, 1200)
    if (typeof retryTimer.unref === 'function') retryTimer.unref()
  }

  async function connect(wsUrl, port, target) {
    intentionalClose = false
    if (ws) { try { ws.close() } catch { /* ignore */ } }
    rejectPending('CDP reconnecting')
    const sock = new WebSocket(wsUrl)
    ws = sock
    currentPort = port
    targetUrl = target.url || ''
    targetTitle = target.title || ''
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 6000)
      if (typeof timer.unref === 'function') timer.unref()
      const cleanup = () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')) }
      sock.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      sock.addEventListener('error', cleanup, { once: true })
    }).catch((e) => { try { sock.close() } catch { /* ignore */ } throw e })

    sock.addEventListener('message', (event) => {
      let raw = event && event.data
      if (typeof raw !== 'string') {
        try { raw = Buffer.from(raw).toString('utf8') } catch { raw = String(raw) }
      }
      let msg
      try { msg = JSON.parse(raw) } catch { return }
      if (msg.id) {
        const p = pending.get(msg.id)
        if (p) {
          pending.delete(msg.id)
          clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
          else p.resolve(msg.result || {})
        }
        return
      }
      if (msg.method === 'Page.screencastFrame') {
        const p = msg.params || {}
        if (p.data) {
          try {
            const buf = Buffer.from(p.data, 'base64')
            frame = buf
            frameSeq++
            frameAt = Date.now()
            const dim = jpegSize(buf)
            if (dim) { frameWidth = dim.width; frameHeight = dim.height }
            frameTimes.push(frameAt)
            while (frameTimes.length && frameTimes[0] < frameAt - 1000) frameTimes.shift()
            fps = frameTimes.length
          } catch { /* ignore bad frame */ }
        }
        if (p.sessionId != null) {
          try { send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {}) } catch { /* ignore */ }
        }
        return
      }
      if (msg.method === 'Page.frameResized') {
        if (!viewportTimer) {
          viewportTimer = setTimeout(() => { viewportTimer = null; refreshViewport().catch(() => {}) }, 120)
          if (typeof viewportTimer.unref === 'function') viewportTimer.unref()
        }
        return
      }
      if (msg.method === 'Page.frameNavigated') {
        const f = msg.params && msg.params.frame
        if (f && !f.parentId) { targetUrl = f.url || targetUrl; targetTitle = f.name || targetTitle }
      }
    })
    sock.addEventListener('close', () => {
      if (ws !== sock) return
      ws = null
      resetConnectionState()
      rejectPending('CDP 连接已断开')
      status = 'disconnected'
      if (!intentionalClose && isActive()) scheduleReconnect()
    })
    sock.addEventListener('error', () => {
      if (ws !== sock) return
      lastError = 'CDP WebSocket error'
    })

    status = 'connected'
    lastError = ''
    await send('Page.enable', {})
    await send('Runtime.enable', {}).catch(() => {})
    connected = true
    await refreshViewport().catch(() => {})
    currentWsUrl = wsUrl
    const cap = getCaptureOptions() || {}
    const capWidth = Math.max(320, Math.min(2560, Math.round(Number(cap.width) || 960)))
    const capHeight = Math.max(180, Math.min(1600, Math.round(Number(cap.height) || 540)))
    const capQuality = Math.max(20, Math.min(100, Math.round(Number(cap.quality) || 60)))
    await send('Page.startScreencast', { format: 'jpeg', quality: capQuality, maxWidth: capWidth, maxHeight: capHeight, everyNthFrame: 1 })
    log(`cdp connected port=${port} url=${targetUrl}`)
    startFollowActiveTarget()
  }

  // Chromium may open links in a new tab/target. Follow the newest page target
  // so preview and input stay on the page the user is actually looking at.
  function startFollowActiveTarget() {
    if (followTimer) return
    const tick = async () => {
      followTimer = null
      if (!connected || !ws || !isActive()) return
      try {
        const t = await findPageTarget(currentPort)
        if (t && t.wsUrl && t.wsUrl !== currentWsUrl && connected && ws) {
          log(`cdp follow active target url=${t.url || ''}`)
          await connect(t.wsUrl, currentPort, t)
          return
        }
      } catch { /* transient; retry below */ }
      if (connected && ws && isActive()) {
        followTimer = setTimeout(tick, 900)
        if (typeof followTimer.unref === 'function') followTimer.unref()
      }
    }
    followTimer = setTimeout(tick, 900)
    if (typeof followTimer.unref === 'function') followTimer.unref()
  }

  async function ensure() {
    if (connecting) return connecting
    if (connected && ws) return
    if (intentionalClose) intentionalClose = false
    connecting = (async () => {
      status = 'probing'
      lastError = ''
      const port = Number(getPort()) || 9222
      let target = null
      try { target = await findPageTarget(port) } catch { target = null }
      if (!target) {
        status = 'launching'
        const launched = await launchBrowser(port)
        if (launched && launched.ok === false) throw new Error(launched.error || '浏览器启动失败')
        for (let i = 0; i < 45 && !intentionalClose && isActive(); i++) {
          await sleep(250)
          try { target = await findPageTarget(port) } catch { target = null }
          if (target) break
        }
      }
      if (!target) throw new Error(`未在端口 ${port} 发现可调试的浏览器页面`)
      await connect(target.wsUrl, port, target)
    })().catch((e) => {
      status = 'error'
      lastError = e instanceof Error ? e.message : String(e)
      resetConnectionState()
      scheduleReconnect()
    }).finally(() => { connecting = null })
    return connecting
  }

  function send(method, params = {}, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!ws || (typeof ws.readyState === 'number' && ws.readyState !== 1)) { reject(new Error('CDP 未连接')); return }
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('CDP 命令超时: ' + method))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      pending.set(id, { resolve, reject, timer })
      try { ws.send(JSON.stringify({ id, method, params })) } catch (e) {
        clearTimeout(timer); pending.delete(id); reject(e)
      }
    })
  }

  async function refreshViewport() {
    if (!connected || !ws) return
    try {
      const r = await send('Runtime.evaluate', {
        expression: 'JSON.stringify({w: document.documentElement.clientWidth || window.innerWidth || 1280, h: document.documentElement.clientHeight || window.innerHeight || 720})',
        returnByValue: true,
      })
      const v = r && r.result && r.result.value
      if (typeof v === 'string') {
        const j = JSON.parse(v)
        if (Number(j.w) > 0 && Number(j.h) > 0) {
          viewport = { w: Number(j.w), h: Number(j.h) }
          viewportAt = Date.now()
        }
      }
    } catch { /* keep previous viewport */ }
  }

  async function ensureViewport() {
    if (!viewport || Date.now() - viewportAt > 1500) await refreshViewport().catch(() => {})
  }

  function toPagePoint(nx, ny) {
    const w = viewport && viewport.w > 0 ? viewport.w : 1280
    const h = viewport && viewport.h > 0 ? viewport.h : 720
    const x = Math.max(0, Math.min(w - 1, (Number(nx) / 1000) * w))
    const y = Math.max(0, Math.min(h - 1, (Number(ny) / 1000) * h))
    return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
  }

  function keyDef(token) {
    const t = String(token || '').trim().toLowerCase()
    if (!t) return null
    if (SPECIAL_KEYS[t]) return SPECIAL_KEYS[t]
    const fm = /^f(\d{1,2})$/.exec(t)
    if (fm) {
      const n = Math.max(1, Math.min(24, Number(fm[1])))
      return { key: 'F' + n, code: 'F' + n, vk: 111 + n }
    }
    if (t.length === 1) {
      const up = t.toUpperCase()
      let code = ''
      if (/[a-z]/i.test(t)) code = 'Key' + up
      else if (/[0-9]/.test(t)) code = 'Digit' + t
      else if (t === '+') code = 'NumpadAdd'
      else if (t === '-') code = 'Minus'
      else if (t === '=') code = 'Equal'
      else if (t === '/') code = 'Slash'
      else if (t === '.') code = 'Period'
      else if (t === ',') code = 'Comma'
      else code = ''
      return { key: t, code, vk: up.charCodeAt(0), text: t }
    }
    return null
  }

  async function dispatchKey(keys) {
    const parts = String(keys || '').split('+').map((s) => s.trim().toLowerCase()).filter(Boolean)
    if (!parts.length) return
    let modifiers = 0
    const mains = []
    for (const p of parts) {
      if (KEY_MODS[p] != null) modifiers |= KEY_MODS[p]
      else mains.push(p)
    }
    if (!mains.length) return
    const def = keyDef(mains[mains.length - 1])
    if (!def) throw new Error('CDP 不支持的按键: ' + keys)
    const hasCmdMod = (modifiers & (1 | 2 | 4)) !== 0
    const base = {
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
    }
    const down = { ...base, type: hasCmdMod || !def.text ? 'rawKeyDown' : 'keyDown' }
    if (!hasCmdMod && def.text) down.text = def.text
    if (!hasCmdMod && def.text && def.key === 'Enter') down.unmodifiedText = def.text
    await send('Input.dispatchKeyEvent', down)
    await send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
  }

  async function handleInput(msg) {
    if (!msg || typeof msg !== 'object') return { ok: false, error: 'invalid input' }
    if (!connected || !ws) return { ok: false, error: 'CDP 浏览器未连接' }
    const action = String(msg.action || '').trim().toLowerCase()
    try {
      await ensureViewport()
      if (action === 'click') {
        if (!Number.isFinite(Number(msg.x)) || !Number.isFinite(Number(msg.y))) return { ok: false, error: 'x/y 必须是数字' }
        const p = toPagePoint(msg.x, msg.y)
        const button = ['left', 'right', 'middle'].includes(msg.button) ? msg.button : 'left'
        const bits = button === 'right' ? 2 : (button === 'middle' ? 4 : 1)
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: 0 })
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, buttons: bits, clickCount: 1 })
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: 1 })
        return { ok: true }
      }
      if (action === 'move') {
        if (!Number.isFinite(Number(msg.x)) || !Number.isFinite(Number(msg.y))) return { ok: false, error: 'x/y 必须是数字' }
        const p = toPagePoint(msg.x, msg.y)
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: Number(msg.buttons) || 0 })
        return { ok: true }
      }
      if (action === 'drag') {
        for (const k of ['fromX', 'fromY', 'toX', 'toY']) if (!Number.isFinite(Number(msg[k]))) return { ok: false, error: `${k} 必须是数字` }
        const a = toPagePoint(msg.fromX, msg.fromY)
        const b = toPagePoint(msg.toX, msg.toY)
        const button = ['left', 'right', 'middle'].includes(msg.button) ? msg.button : 'left'
        const bits = button === 'right' ? 2 : (button === 'middle' ? 4 : 1)
        const dur = Number.isFinite(Number(msg.durationMs)) ? Math.max(20, Math.min(2000, Number(msg.durationMs))) : 100
        const steps = Math.max(3, Math.min(20, Math.round(dur / 10)))
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y, button: 'none', buttons: 0 })
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button, buttons: bits, clickCount: 1 })
        try {
          for (let i = 1; i <= steps; i++) {
            const u = i / steps
            await send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: Math.round((a.x + (b.x - a.x) * u) * 100) / 100,
              y: Math.round((a.y + (b.y - a.y) * u) * 100) / 100,
              button: 'none', buttons: bits,
            })
            if (i < steps) await sleep(Math.max(1, Math.round(dur / steps)))
          }
        } finally {
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button, buttons: 0, clickCount: 1 }).catch(() => {})
        }
        return { ok: true }
      }
      if (action === 'scroll') {
        const delta = Number(msg.delta)
        if (!Number.isFinite(delta) || delta === 0) return { ok: false, error: 'delta 必须是非零数字' }
        const p = toPagePoint(Number.isFinite(Number(msg.x)) ? msg.x : 500, Number.isFinite(Number(msg.y)) ? msg.y : 500)
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: -Math.max(-20, Math.min(20, Math.round(delta))) * 100 })
        return { ok: true }
      }
      if (action === 'type') {
        if (typeof msg.text !== 'string' || !msg.text.length) return { ok: false, error: 'text 不能为空' }
        const text = msg.text.slice(0, 4000)
        const pieces = text.split(/(\n)/)
        for (const piece of pieces) {
          if (!piece) continue
          if (piece === '\n') await dispatchKey('enter')
          else await send('Input.insertText', { text: piece })
        }
        return { ok: true }
      }
      if (action === 'key') {
        if (typeof msg.keys !== 'string' || !msg.keys.trim()) return { ok: false, error: 'keys 不能为空' }
        await dispatchKey(msg.keys.trim().slice(0, 80))
        return { ok: true }
      }
      return { ok: false, error: `未知 input action: ${action}` }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  function statusInfo() {
    return {
      connected, status, port: currentPort || Number(getPort()) || 9222,
      fps, width: frameWidth, height: frameHeight, url: targetUrl, title: targetTitle, error: lastError,
    }
  }

  function getFrame() {
    return { buf: frame, seq: frameSeq, at: frameAt, width: frameWidth, height: frameHeight, fps }
  }

  function disconnect() {
    intentionalClose = true
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
    if (viewportTimer) { clearTimeout(viewportTimer); viewportTimer = null }
    if (followTimer) { clearTimeout(followTimer); followTimer = null }
    if (ws) { try { ws.close() } catch { /* ignore */ } }
    ws = null
    resetConnectionState()
    rejectPending('CDP disconnected')
    viewport = null
    currentPort = 0
    currentWsUrl = ''
    status = 'idle'
    lastError = ''
  }

  return { ensure, disconnect, handleInput, statusInfo, getFrame, get connected() { return connected }, send }
}
