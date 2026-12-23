/**
 * dsh-local-desktop — host half.
 *
 * Runs GUI apps on a separate Win32 desktop object (`WinSta0\DSHDesktop-Main`)
 * in the background and NEVER calls SwitchDesktop(). The user's main screen is
 * untouched; the DSH client shows a small resizable live preview window
 * (`shell.overlay` slot) fed by PrintWindow frames from the hidden desktop.
 * Mouse/keyboard actions are posted directly to the hidden desktop's windows.
 *
 * This is window isolation, NOT a VM and NOT a security boundary.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCdpBridge } from './cdp.js'

export const name = 'dsh-local-desktop'
export const inject = ['tools', 'webServer', 'systemPrompt', 'attachments']

const HERE = dirname(fileURLToPath(import.meta.url))
const HELPER = join(HERE, 'bin', 'desktop-helper.exe')
const PANEL = join(HERE, 'panel.html')
const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DATA_DIR = join(HOME, 'dsh-local-desktop')
const HELPER_RUNTIME = join(DATA_DIR, 'bin', 'desktop-helper.exe')
const REQ_DIR = join(DATA_DIR, 'req')
const SHOTS_DIR = join(DATA_DIR, 'shots')
const LATEST_PNG = join(DATA_DIR, 'latest.png')
const LIVE_PNG = join(DATA_DIR, 'live.png')
const LIVE_FAST = join(DATA_DIR, 'live.fast.jpg')
const PREVIEW_STATS = join(DATA_DIR, 'preview-stats.json')
const PREVIEW_SETTINGS = join(DATA_DIR, 'preview-settings.json')
const EXTERNAL_DIR = join(DATA_DIR, 'external')
const EXTERNAL_DEFAULT = join(EXTERNAL_DIR, 'frame.png')
const PREVIEW_REQ = join(DATA_DIR, 'preview-req.json')
const PREVIEW_STOP = join(DATA_DIR, 'preview-stop.txt')
const HELD_KEYS_FILE = join(DATA_DIR, 'held-keys.json')
const REGISTER_LOG = join(DATA_DIR, 'register.log')
const AUDIT_LOG = join(DATA_DIR, 'audit.log')

const VISUAL_CMDS = new Set([
  'screenshot', 'batch', 'click', 'move', 'drag', 'scroll', 'type', 'key', 'keydown', 'keyup',
  'copyselection', 'launch', 'close',
])

// Preview modes:
//   standard  - existing PrintWindow PNG loop (low load, ~2 fps)
//   highfps   - target-rate fast JPEG capture (target FPS from FPS_CHOICES)
//   external  - project frames written by another program to a local image file
const PREVIEW_MODES = ['standard', 'highfps', 'external', 'cdp']
const FPS_CHOICES = [24, 30, 60, 120, 255]
const HIGHFPS_SCALES = { 24: 0.375, 30: 0.375, 60: 0.375, 120: 0.375, 255: 0.375 }
const DEFAULT_PREVIEW_SETTINGS = {
  mode: 'standard', fps: 30, externalPath: EXTERNAL_DEFAULT, cdpPort: 9222, cdpBrowserPath: '',
  cdpWidth: 960, cdpHeight: 540, cdpQuality: 60,
}
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

function ensureDirs() {
  for (const d of [DATA_DIR, REQ_DIR, SHOTS_DIR, EXTERNAL_DIR]) {
    try { mkdirSync(d, { recursive: true }) } catch { /* ignore */ }
  }
}

function logLine(file, text) {
  try {
    ensureDirs()
    appendFileSync(file, `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch { /* never fail a tool because logging failed */ }
}

// Run the helper from a copy under the user's profile. If the plugin folder
// lives on a drive/folder carrying a Low Mandatory Label (some sandboxed
// workspace folders are marked this way), a process started straight from there
// inherits Low integrity, where PrintWindow / PostMessage to normal apps and
// writing screenshots can fail. Copying the exe into ~/.dsh gives it the
// normal Medium integrity of the user.
function helperBinary() {
  if (!existsSync(HELPER)) return null
  try {
    ensureDirs()
    const src = statSync(HELPER)
    let need = true
    try {
      const dst = statSync(HELPER_RUNTIME)
      need = dst.size !== src.size || dst.mtimeMs < src.mtimeMs
    } catch { need = true }
    if (need) {
      mkdirSync(dirname(HELPER_RUNTIME), { recursive: true })
      copyFileSync(HELPER, HELPER_RUNTIME)
    }
    if (existsSync(HELPER_RUNTIME)) return HELPER_RUNTIME
  } catch { /* fall back to the in-place helper */ }
  return existsSync(HELPER) ? HELPER : null
}

function audit(action, ok, detail) {
  try {
    logLine(AUDIT_LOG, `${ok ? 'OK' : 'FAIL'} ${action}${detail ? ' ' + detail : ''}`)
  } catch { /* ignore */ }
}

function stamp() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
}

function clampFps(v) {
  const n = Number(v)
  return FPS_CHOICES.includes(Math.round(n)) ? Math.round(n) : DEFAULT_PREVIEW_SETTINGS.fps
}

function normalizeExternalPath(v) {
  let raw = typeof v === 'string' ? v.trim() : ''
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim()
  }
  if (!raw) raw = EXTERNAL_DEFAULT
  return isAbsolute(raw) ? resolve(raw) : resolve(DATA_DIR, raw)
}

function loadPreviewSettings() {
  const out = { ...DEFAULT_PREVIEW_SETTINGS }
  try {
    const j = JSON.parse(readFileSync(PREVIEW_SETTINGS, 'utf8'))
    if (j && typeof j === 'object') {
      if (PREVIEW_MODES.includes(j.mode)) out.mode = j.mode
      out.fps = clampFps(j.fps)
      if (typeof j.externalPath === 'string' && j.externalPath.trim()) out.externalPath = normalizeExternalPath(j.externalPath)
      if (Number.isInteger(Number(j.cdpPort)) && Number(j.cdpPort) >= 1 && Number(j.cdpPort) <= 65535) out.cdpPort = Number(j.cdpPort)
      if (typeof j.cdpBrowserPath === 'string') out.cdpBrowserPath = j.cdpBrowserPath
      if (Number.isInteger(Number(j.cdpWidth)) && Number(j.cdpWidth) >= 320 && Number(j.cdpWidth) <= 2560) out.cdpWidth = Number(j.cdpWidth)
      if (Number.isInteger(Number(j.cdpHeight)) && Number(j.cdpHeight) >= 180 && Number(j.cdpHeight) <= 1600) out.cdpHeight = Number(j.cdpHeight)
      if (Number.isInteger(Number(j.cdpQuality)) && Number(j.cdpQuality) >= 20 && Number(j.cdpQuality) <= 100) out.cdpQuality = Number(j.cdpQuality)
    }
  } catch { /* first run or corrupt file: defaults */ }
  return out
}

function savePreviewSettings(s) {
  try {
    ensureDirs()
    writeFileSync(PREVIEW_SETTINGS, JSON.stringify(s, null, 2), 'utf8')
  } catch { /* ignore */ }
}

function imageMimeForPath(p, buf) {
  const e = extname(String(p || '')).toLowerCase()
  if (e === '.png') return 'image/png'
  if (e === '.jpg' || e === '.jpeg' || e === '.jfif') return 'image/jpeg'
  if (e === '.webp') return 'image/webp'
  if (e === '.gif') return 'image/gif'
  if (e === '.bmp') return 'image/bmp'
  if (buf && buf.length >= 4) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
    if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) return 'image/webp'
  }
  return 'application/octet-stream'
}

function readPreviewStats() {
  try {
    const j = JSON.parse(readFileSync(PREVIEW_STATS, 'utf8'))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}

export function apply(ctx, config = {}) {
  ensureDirs()
  const DESKTOP = typeof config.desktopName === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(config.desktopName)
    ? config.desktopName
    : 'DSHDesktop-Main'
  const AUTO_LEAVE_MS = Number(config.autoLeaveMs) > 5000 ? Number(config.autoLeaveMs) : 120000
  let sticky = false          // preview window visible / session active
  let holdEntered = false
  let lastActivity = 0
  let leaveAfterMs = AUTO_LEAVE_MS
  let watchdog = null
  let disposed = false
  let previewProc = null
  let previewStartedAt = 0
  let previewEpoch = 0      // bumped on every explicit leave/stop; guards stale starts
  let previewSettings = loadPreviewSettings()
  let configEpoch = 0       // bumped whenever preview mode/fps/source changes
  let inputProc = null      // persistent interactive helper (--serve)
  let inputBuf = ''
  const inputPending = []
  let lastCdpLaunchAt = 0

  function publicPreviewConfig() {
    return {
      mode: previewSettings.mode,
      fps: previewSettings.fps,
      externalPath: previewSettings.externalPath,
      defaultExternalPath: EXTERNAL_DEFAULT,
      cdpPort: previewSettings.cdpPort,
      cdpBrowserPath: previewSettings.cdpBrowserPath || '',
      cdpWidth: previewSettings.cdpWidth,
      cdpHeight: previewSettings.cdpHeight,
      cdpQuality: previewSettings.cdpQuality,
    }
  }

  function findCdpBrowserExe() {
    const env = process.env
    const configured = typeof previewSettings.cdpBrowserPath === 'string' ? previewSettings.cdpBrowserPath.trim() : ''
    const cands = [
      configured,
      env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      env.ProgramFiles && join(env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      env.ProgramFiles && join(env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter(Boolean)
    for (const p of cands) { try { if (existsSync(p)) return p } catch { /* ignore */ } }
    return null
  }

  function launchCdpBrowser(port) {
    if (lastCdpLaunchAt && Date.now() - lastCdpLaunchAt < 15000) return { ok: true, reused: true }
    const exe = findCdpBrowserExe()
    if (!exe) return { ok: false, error: '未找到 Edge/Chrome，请安装或在配置里设置 cdpBrowserPath' }
    lastCdpLaunchAt = Date.now()
    const profileDir = join(DATA_DIR, port === 9222 ? 'cdp-profile' : `cdp-profile-${port}`)
    try { mkdirSync(profileDir, { recursive: true }) } catch { /* ignore */ }
    const args = `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1 --user-data-dir="${profileDir}" --no-first-run --no-default-browser-check --disable-sync --disable-features=msEdgeFirstRunExperience --start-maximized https://www.bing.com`
    const r = rawCall({ cmd: 'launch', command: exe, args, workdir: '', waitMs: 500 }, 20000)
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || '浏览器启动失败' }
    audit('cdp-launch', true, `${exe} pid=${r.pid || '?'}`)
    return { ok: true, pid: r.pid }
  }

  const cdpBridge = createCdpBridge({
    getPort: () => previewSettings.cdpPort,
    getCaptureOptions: () => ({
      width: previewSettings.cdpWidth,
      height: previewSettings.cdpHeight,
      quality: previewSettings.cdpQuality,
    }),
    isActive: () => !!sticky && previewSettings.mode === 'cdp' && !disposed,
    launchBrowser: launchCdpBrowser,
    log: (line) => audit('cdp-bridge', true, line || ''),
  })

  function currentPreviewStats() {
    if (previewSettings.mode === 'cdp') {
      const f = cdpBridge.getFrame()
      if (f.buf) {
        return { fps: f.fps, targetFps: previewSettings.fps, width: f.width, height: f.height, mode: 'cdp' }
      }
      return null
    }
    return readPreviewStats()
  }

  function activatePreviewBackend() {
    if (previewSettings.mode === 'cdp') {
      cdpBridge.ensure().catch(() => {})
      return
    }
    ensurePreviewDaemon()
    warmInputServer()
  }

  function rawCall(req, timeout = 45000) {
    const bin = helperBinary()
    if (!bin) {
      return { ok: false, error: `找不到原生助手: ${HELPER}` }
    }
    const payload = { desktop: DESKTOP, stateFile: HELD_KEYS_FILE, ...req }
    const reqPath = join(REQ_DIR, `req-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
    try {
      writeFileSync(reqPath, JSON.stringify(payload), 'utf8')
      const r = spawnSync(bin, [reqPath], {
        encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
      })
      if (r.error) return { ok: false, error: `helper 调用失败: ${r.error.message}` }
      const out = String(r.stdout || '').trim()
      let parsed
      try { parsed = JSON.parse(out) } catch {
        return { ok: false, error: `helper 输出无法解析: ${out.slice(0, 200)} ${String(r.stderr || '').slice(0, 200)}` }
      }
      return parsed
    } finally {
      try { rmSync(reqPath, { force: true }) } catch { /* ignore */ }
    }
  }

  function stopPreviewDaemon() {
    previewEpoch++
    try { writeFileSync(PREVIEW_STOP, '1', 'utf8') } catch { /* ignore */ }
    if (previewProc) {
      try { previewProc.kill() } catch { /* ignore */ }
      previewProc = null
    }
    previewStartedAt = 0
    try { rmSync(PREVIEW_STATS, { force: true }) } catch { /* ignore */ }
  }

  function ensurePreviewDaemon() {
    // Only run while the preview session is actually active. In particular a
    // late /live.png poll from the client overlay after /leave or
    // desk_switch_desktop("main") must never resurrect the daemon.
    if (disposed || !sticky) return
    // External frame source and CDP bridge supply frames themselves; they
    // never launch the PrintWindow capture daemon.
    if (previewSettings.mode === 'external' || previewSettings.mode === 'cdp') return
    if (previewProc && previewProc.exitCode === null && !previewProc.killed) return
    const bin = helperBinary()
    if (!bin) return
    try {
      try { rmSync(PREVIEW_STOP, { force: true }) } catch { /* ignore */ }
      const fast = previewSettings.mode === 'highfps'
      const fps = clampFps(previewSettings.fps)
      const intervalMs = fast ? Math.max(1, Math.round(1000 / fps)) : 450
      const payload = {
        cmd: 'preview', desktop: DESKTOP, stateFile: HELD_KEYS_FILE,
        path: fast ? LIVE_FAST : LIVE_PNG,
        stopFile: PREVIEW_STOP, intervalMs, maxMs: 1200000,
        format: fast ? 'jpeg' : 'png',
        jpegQuality: fast ? 78 : 85,
        scale: fast ? (HIGHFPS_SCALES[fps] || 1.0) : 1.0,
        watermark: fast ? 0 : 1,
        fps: fast ? fps : Math.round(1000 / intervalMs),
        statsFile: fast ? PREVIEW_STATS : '',
      }
      writeFileSync(PREVIEW_REQ, JSON.stringify(payload), 'utf8')
      const child = spawn(bin, [PREVIEW_REQ], { windowsHide: true, stdio: 'ignore' })
      previewProc = child
      previewStartedAt = Date.now()
      try { rmSync(PREVIEW_STATS, { force: true }) } catch { /* ignore */ }
      child.on('error', () => { if (previewProc === child) previewProc = null })
      child.on('exit', () => { if (previewProc === child) previewProc = null })
      if (typeof child.unref === 'function') child.unref()
    } catch { /* preview is best-effort; tools still work */ }
  }

  function restartPreviewDaemonIfNeeded(prevSettings) {
    configEpoch++
    stopPreviewDaemon()
    if (previewSettings.mode === 'cdp') {
      const prev = prevSettings || {}
      if (prev.mode !== 'cdp' || prev.cdpPort !== previewSettings.cdpPort || prev.cdpBrowserPath !== previewSettings.cdpBrowserPath
        || prev.cdpWidth !== previewSettings.cdpWidth || prev.cdpHeight !== previewSettings.cdpHeight || prev.cdpQuality !== previewSettings.cdpQuality) {
        cdpBridge.disconnect()
        lastCdpLaunchAt = 0
      }
      if (sticky) cdpBridge.ensure().catch(() => {})
    } else {
      cdpBridge.disconnect()
      lastCdpLaunchAt = 0
      if (sticky) ensurePreviewDaemon()
    }
  }

  // Persistent JSON-line helper for interactive preview input. Spawning
  // desktop-helper.exe per click/key costs 150-300ms; one long-lived process
  // brings clicks down to tens of milliseconds and typing/drags stay ordered.
  function stopInputServer() {
    if (inputProc) {
      try { inputProc.stdin.end() } catch { /* ignore */ }
      try { inputProc.kill() } catch { /* ignore */ }
      inputProc = null
    }
    inputBuf = ''
    const pending = inputPending.splice(0, inputPending.length)
    for (const p of pending) { try { p.reject(new Error('input helper stopped')) } catch { /* ignore */ } }
  }

  function ensureInputServer() {
    if (inputProc && inputProc.exitCode === null && !inputProc.killed && inputProc.stdin && !inputProc.stdin.destroyed) return inputProc
    const bin = helperBinary()
    if (!bin) return null
    stopInputServer()
    let child
    try {
      child = spawn(bin, ['--serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    } catch { return null }
    inputProc = child
    inputBuf = ''
    if (child.stdout && typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8')
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => {
        inputBuf += String(chunk || '')
        let idx
        while ((idx = inputBuf.indexOf('\n')) >= 0) {
          const line = inputBuf.slice(0, idx).trim()
          inputBuf = inputBuf.slice(idx + 1)
          if (!line) continue
          let obj
          try { obj = JSON.parse(line) } catch { obj = { ok: false, error: 'invalid helper output' } }
          const p = inputPending.shift()
          if (p) p.resolve(obj)
        }
      })
    }
    if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', () => { /* handled on exit */ })
    child.on('error', (e) => {
      if (inputProc === child) { inputProc = null; inputBuf = '' }
      const pending = inputPending.splice(0, inputPending.length)
      const err = e instanceof Error ? e : new Error(String((e && e.message) || e || 'input helper error'))
      for (const p of pending) { try { p.reject(err) } catch { /* ignore */ } }
    })
    child.on('exit', () => {
      if (inputProc === child) { inputProc = null; inputBuf = '' }
      const pending = inputPending.splice(0, inputPending.length)
      for (const p of pending) { try { p.reject(new Error('input helper exited')) } catch { /* ignore */ } }
    })
    return child
  }

  function inputCall(req) {
    return new Promise((resolve, reject) => {
      const child = ensureInputServer()
      if (!child || !child.stdin || child.stdin.destroyed) { reject(new Error('input helper unavailable')); return }
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        // Keep the queue slot so a late helper response is consumed by the
        // right request instead of resolving the next one.
        finish(reject, new Error('input helper timeout'))
      }, 4000)
      if (typeof timer.unref === 'function') timer.unref()
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const done = (v) => finish(resolve, v)
      const fail = (e) => finish(reject, e)
      inputPending.push({ resolve: done, reject: fail })
      try {
        child.stdin.write(JSON.stringify({ desktop: DESKTOP, stateFile: HELD_KEYS_FILE, fast: 1, ...req }) + '\n')
      } catch (e) {
        const i = inputPending.findIndex((p) => p.resolve === done)
        if (i >= 0) inputPending.splice(i, 1)
        finish(reject, e)
      }
    })
  }

  function warmInputServer() {
    try { inputCall({ cmd: 'status' }).catch(() => { /* best-effort warmup */ }) } catch { /* ignore */ }
  }

  function showPreview() {
    if (disposed) return
    sticky = true
    lastActivity = Date.now()
    activatePreviewBackend()
    armWatchdog()
  }

  function call(req, timeout) {
    const epochAtStart = previewEpoch
    const r = rawCall(req, timeout)
    if (r && r.ok) {
      if (VISUAL_CMDS.has(req && req.cmd)) {
        // If an explicit leave happened while the action was running, do not
        // re-open the preview for the finishing action.
        if (epochAtStart === previewEpoch) showPreview()
      } else if (sticky) {
        lastActivity = Date.now()
      }
    }
    return r
  }

  function helperLeave() {
    // Clear state before killing/spawning anything so queued /live.png polls
    // observe sticky=false and cannot recreate the daemon.
    sticky = false
    holdEntered = false
    leaveAfterMs = AUTO_LEAVE_MS
    stopPreviewDaemon()
    cdpBridge.disconnect()
    const r = rawCall({ cmd: 'leave' }, 20000)
    return r
  }

  function doEnter(timeoutMs) {
    const r = rawCall({ cmd: 'enter' })
    if (r && r.ok) {
      sticky = true
      holdEntered = false
      leaveAfterMs = AUTO_LEAVE_MS
      if (Number.isFinite(timeoutMs)) {
        leaveAfterMs = Math.max(10000, Math.min(600000, Math.round(timeoutMs)))
      }
      lastActivity = Date.now()
      activatePreviewBackend()
      armWatchdog()
      return r
    }
    return r
  }

  function doLeave() {
    return helperLeave()
  }

  // Forward a user interaction from the floating preview card to the hidden
  // desktop via the same background helper commands the desk_* tools use.
  async function handlePreviewInput(msg) {
    if (!sticky) return { ok: false, error: 'preview is closed' }
    if (!msg || typeof msg !== 'object') return { ok: false, error: 'invalid input' }
    if (previewSettings.mode === 'cdp') {
      const r = await cdpBridge.handleInput(msg)
      if (r && r.ok) lastActivity = Date.now()
      return r
    }
    const action = String(msg.action || '').trim().toLowerCase()
    const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
    const coord = (v) => Math.max(0, Math.min(1000, Number(v)))
    let req = null
    if (action === 'click') {
      if (!isNum(msg.x) || !isNum(msg.y)) return { ok: false, error: 'x/y 必须是数字' }
      const button = ['left', 'right', 'middle'].includes(msg.button) ? msg.button : 'left'
      req = { cmd: 'click', x: coord(msg.x), y: coord(msg.y), button, count: 1 }
    } else if (action === 'drag') {
      for (const k of ['fromX', 'fromY', 'toX', 'toY']) {
        if (!isNum(msg[k])) return { ok: false, error: `${k} 必须是数字` }
      }
      const button = ['left', 'right', 'middle'].includes(msg.button) ? msg.button : 'left'
      const dur = isNum(msg.durationMs) ? Math.max(80, Math.min(1500, Math.round(msg.durationMs))) : 420
      req = {
        cmd: 'drag', fromX: coord(msg.fromX), fromY: coord(msg.fromY),
        toX: coord(msg.toX), toY: coord(msg.toY), button, durationMs: dur,
      }
    } else if (action === 'scroll') {
      if (!isNum(msg.delta) || Math.round(msg.delta) === 0) return { ok: false, error: 'delta 必须是非零数字' }
      req = { cmd: 'scroll', delta: Math.max(-20, Math.min(20, Math.round(msg.delta))) }
      if (isNum(msg.x) && isNum(msg.y)) { req.x = coord(msg.x); req.y = coord(msg.y) }
    } else if (action === 'type') {
      if (typeof msg.text !== 'string' || msg.text.length === 0) return { ok: false, error: 'text 不能为空' }
      req = { cmd: 'type', text: msg.text.slice(0, 4000) }
    } else if (action === 'key') {
      if (typeof msg.keys !== 'string' || !msg.keys.trim()) return { ok: false, error: 'keys 不能为空' }
      req = { cmd: 'key', keys: msg.keys.trim().slice(0, 80) }
    } else {
      return { ok: false, error: `未知 input action: ${action}` }
    }
    let r
    try { r = await inputCall(req) } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) } }
    if (r && r.ok) {
      lastActivity = Date.now()
      return { ok: true }
    }
    return { ok: false, error: (r && r.error) || 'helper error' }
  }

  function armWatchdog() {
    if (watchdog) return
    watchdog = setInterval(() => {
      if (disposed) return
      if (!sticky) return
      if (Date.now() - lastActivity > leaveAfterMs) {
        try {
          sticky = false
          holdEntered = false
          leaveAfterMs = AUTO_LEAVE_MS
          stopPreviewDaemon()
          cdpBridge.disconnect()
          const r = rawCall({ cmd: 'leave' }, 20000)
          audit('auto-hide-preview', !!r.ok, r.ok ? 'inactivity timeout' : (r.error || ''))
        } catch (e) {
          audit('auto-hide-preview', false, e instanceof Error ? e.message : String(e))
        }
      }
    }, 2000)
    if (typeof watchdog.unref === 'function') watchdog.unref()
  }

  function cleanup() {
    if (disposed) return
    disposed = true
    try { if (watchdog) clearInterval(watchdog) } catch { /* ignore */ }
    watchdog = null
    stopPreviewDaemon()
    stopInputServer()
    cdpBridge.disconnect()
    try { rawCall({ cmd: 'leave' }, 10000) } catch { /* ignore */ }
    sticky = false
    holdEntered = false
  }
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => cleanup, 'dsh-local-desktop: cleanup')
  } catch { /* ignore */ }
  armWatchdog()

  // ---------- format helpers for model-facing messages ----------
  function windowLines(wins) {
    const list = Array.isArray(wins) ? wins : []
    if (list.length === 0) return '（独立桌面上没有可见窗口）'
    return list.map((w) => `  [pid ${w.pid}] ${w.title || '(无标题)'}  ${w.x},${w.y} ${w.width}×${w.height}`).join('\n')
  }

  function shortText(text, max = 8000) {
    const s = String(text == null ? '' : text)
    return s.length > max ? s.slice(0, max) + `\n…（已截断，共 ${s.length} 字符）` : s
  }

  function clickVerb(r) {
    if (r.button === 'right') return '右键单击'
    if (r.button === 'middle') return '中键单击'
    return r.count >= 3 ? '三击' : r.count === 2 ? '双击' : '单击'
  }

  function messageFor(action, r) {
    if (!r || r.ok === false) return `${action} 失败：${(r && r.error) || '未知错误'}`
    switch (action) {
      case 'status': {
        const s = r
        const scr = s.screen ? `屏幕 ${s.screen.width}×${s.screen.height}（${s.screen.left},${s.screen.top}）` : '屏幕未知'
        const prev = sticky ? 'DSH 小窗预览显示中' : 'DSH 小窗预览未展开'
        return `后台独立桌面 ${s.desktop}：${s.exists ? '已创建' : '尚未创建'}；用户主屏幕未被切换（当前显示桌面：${s.activeDesktop || '未知'}）；${scr}；${prev}。\n可见窗口：\n${windowLines(s.windows)}`
      }
      case 'enter':
        return `已在后台准备好独立桌面 ${r.desktop}，并在 DSH 页面打开可缩放的小窗预览（不切换用户屏幕、不全屏）。无操作约 ${Math.round(leaveAfterMs / 1000)} 秒后小窗自动收起；完成后也可调用 desk_leave 隐藏。`
      case 'leave':
        return `已隐藏虚拟桌面小窗预览并释放按住的键；用户主屏幕全程未被切换。`
      case 'windows':
        return `后台独立桌面 ${r.desktop} 的可见窗口：\n${windowLines(r.windows)}`
      case 'launch': {
        const stagedNote = r.staged ? `（源程序位于低完整性目录，已自动复制到 ${r.stagedTo} 后启动）` : ''
        const warnNote = r.warning ? `\n注意：${r.warning}` : ''
        return `已在后台独立桌面 ${r.desktop} 启动（pid ${r.pid}）：${r.commandLine}${stagedNote}。不切屏；DSH 小窗预览会显示它，也可调用 desk_list_windows 或 desk_screenshot 查看。${warnNote}`
      }
      case 'screenshot':
        return `已后台截取独立桌面 ${r.desktop}（${r.width}×${r.height}，PrintWindow 合成，不切屏）。图片已直接附在本结果中，同时保存在：${r.path}\n点击/拖拽/滚动坐标用相对这张截图的 0–1000 归一化值（左上 0,0，右下 1000,1000）。`
      case 'click':
        return `已在后台独立桌面${clickVerb(r)}（${r.button}，归一化 ${r.x},${r.y}；不切屏）。建议 desk_screenshot 或下一次 desk_batch 末尾自动截图核对。`
      case 'move':
        return `已在后台独立桌面向目标窗口发送鼠标悬停（归一化 ${r.x},${r.y}；不切屏）。`
      case 'drag':
        return `已在后台独立桌面拖拽：(${r.fromX},${r.fromY}) → (${r.toX},${r.toY})（不切屏）。`
      case 'scroll':
        return `已在后台独立桌面滚动 ${r.delta > 0 ? '向上' : '向下'} ${Math.abs(r.delta)} 格（不切屏）。`
      case 'type':
        return `已在后台独立桌面输入 ${r.length} 个字符（WM_CHAR，不切屏）。`
      case 'key':
        return `已在后台独立桌面发送按键 ${r.keys}（不切屏）。`
      case 'press':
        return `已在后台独立桌面按下并松开按键 ${r.keys}（不切屏）。`
      case 'hotkey':
        return `已在后台独立桌面发送组合键 ${r.keys}（不切屏）。`
      case 'clipget':
        return `剪贴板内容（${r.length} 字符）：\n${r.text ? shortText(r.text) : '（空）'}`
      case 'clipset':
        return `已写入剪贴板（${r.length} 字符）。`
      case 'copyselection':
        if (r.copied) return `已在后台复制焦点窗口选区并读取剪贴板（${r.length} 字符；不切屏）：\n${r.text ? shortText(r.text) : '（空）'}`
        return `已在后台向焦点窗口发送 WM_COPY，但剪贴板内容没有变化（可能没有选中文本，或该应用不接受 WM_COPY；${r.length} 字符）：\n${r.text ? shortText(r.text) : '（空）'}`
      case 'batch': {
        const names = Array.isArray(r.steps) ? r.steps.map((s) => s.action).filter((a) => a !== 'screenshot') : []
        const shot = r.path ? `\n图片已直接附在本结果中，同时保存在：${r.path}（${r.width}×${r.height}）；坐标用相对这张截图的 0–1000 归一化值。` : ''
        return `已在后台独立桌面完成 ${r.count} 个动作（不切屏）：${names.join(' → ') || '无'}。${shot}`
      }
      case 'close':
        return `已向后台独立桌面窗口发送关闭请求：${(r.closed || []).join('、') || '无'}${(r.failed || []).length ? '；失败：' + r.failed.join('、') : ''}。`
      default:
        return '完成'
    }
  }

  async function attachShot(r) {
    if (!r || !r.ok || !r.path) return r
    try { copyFileSync(r.path, LATEST_PNG) } catch { /* ignore */ }
    try {
      const attachments = typeof ctx.get === 'function' ? ctx.get('attachments') : ctx.attachments
      if (attachments && typeof attachments.saveImage === 'function') {
        const data = readFileSync(r.path)
        const ref = await attachments.saveImage({ data, mediaType: 'image/png', name: basename(r.path) })
        const image = {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
        }
        if (ref.name) image.name = ref.name
        if (ref.originalDimensions) image.originalDimensions = { ...ref.originalDimensions }
        r.image = image
      }
    } catch (e) {
      audit('inline-image', false, e instanceof Error ? e.message : String(e))
    }
    return r
  }

  // Normalize desk_batch steps from model-friendly snake_case into the
  // helper's internal camelCase fields, validating early for clear errors.
  const BATCH_ACTIONS = new Set([
    'click', 'double_click', 'triple_click', 'right_click', 'move', 'hover',
    'drag', 'scroll', 'type', 'key', 'hotkey', 'press', 'key_down', 'key_up', 'wait', 'screenshot',
  ])

  function normalizeSteps(rawSteps) {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) throw new Error('steps 必须是非空数组')
    if (rawSteps.length > 40) throw new Error('steps 最多 40 步')
    const needNum = (v, name, i) => {
      if (!Number.isFinite(v)) throw new Error(`steps[${i}].${name} 必须是数字`)
      return v
    }
    return rawSteps.map((st, i) => {
      if (!st || typeof st !== 'object' || Array.isArray(st)) throw new Error(`steps[${i}] 必须是对象`)
      const raw = typeof st.action === 'string' ? st.action.trim().toLowerCase() : ''
      if (!BATCH_ACTIONS.has(raw)) throw new Error(`steps[${i}].action 不支持: ${raw || '(空)'}`)
      if (raw === 'click' || raw === 'double_click' || raw === 'triple_click' || raw === 'right_click') {
        const out = { action: 'click', x: needNum(st.x, 'x', i), y: needNum(st.y, 'y', i) }
        if (raw === 'double_click') { out.button = 'left'; out.count = 2 }
        else if (raw === 'triple_click') { out.button = 'left'; out.count = 3 }
        else if (raw === 'right_click') { out.button = 'right'; out.count = 1 }
        else {
          out.button = typeof st.button === 'string' ? st.button : 'left'
          out.count = Number.isFinite(st.count) ? Math.max(1, Math.min(3, Math.round(st.count))) : 1
        }
        return out
      }
      if (raw === 'move' || raw === 'hover') {
        return { action: 'move', x: needNum(st.x, 'x', i), y: needNum(st.y, 'y', i) }
      }
      if (raw === 'drag') {
        const fx = Number.isFinite(st.from_x) ? st.from_x : st.fromX
        const fy = Number.isFinite(st.from_y) ? st.from_y : st.fromY
        const tx = Number.isFinite(st.to_x) ? st.to_x : st.toX
        const ty = Number.isFinite(st.to_y) ? st.to_y : st.toY
        const dur = Number.isFinite(st.duration_ms) ? st.duration_ms : st.durationMs
        return { action: 'drag', fromX: needNum(fx, 'from_x', i), fromY: needNum(fy, 'from_y', i), toX: needNum(tx, 'to_x', i), toY: needNum(ty, 'to_y', i), button: typeof st.button === 'string' ? st.button : 'left', durationMs: Number.isFinite(dur) ? Math.round(dur) : 500 }
      }
      if (raw === 'scroll') {
        const out = { action: 'scroll', delta: needNum(st.delta, 'delta', i) }
        if (out.delta === 0) throw new Error(`steps[${i}].delta 不能为 0`)
        if (Number.isFinite(st.x) && Number.isFinite(st.y)) { out.x = st.x; out.y = st.y }
        return out
      }
      if (raw === 'type') {
        if (typeof st.text !== 'string') throw new Error(`steps[${i}].text 必须是字符串`)
        return { action: 'type', text: st.text }
      }
      if (raw === 'key' || raw === 'hotkey' || raw === 'press' || raw === 'key_down' || raw === 'key_up') {
        const keysRaw = st.keys != null ? st.keys : st.key
        const keys = Array.isArray(keysRaw) ? keysRaw.join('+') : keysRaw
        if (typeof keys !== 'string' || !keys.trim()) throw new Error(`steps[${i}] 缺少 keys/key`)
        return { action: raw === 'press' ? 'press' : raw, keys }
      }
      if (raw === 'wait') {
        const ms = Number.isFinite(st.ms) ? Math.max(0, Math.min(5000, Math.round(st.ms))) : 300
        return { action: 'wait', ms }
      }
      return { action: 'screenshot' }
    })
  }

  const tools = ctx.tools
  const logRegister = (line) => logLine(REGISTER_LOG, line)

  // ---------- tool definitions ----------
  function registerAll(toolsCtx) {
    const reg = (nm, description, parameters, execute) => {
      try {
        toolsCtx.tools.register(defineTool({
          name: nm,
          description,
          parameters,
          output: {
            schema: { type: 'json' },
            render: (_args, value) => {
              const blocks = [{ type: 'text', text: value && value.message ? value.message : String(value) }]
              const img = value && value.image
              if (img && img.attachmentId) {
                const attachment = {
                  attachmentId: img.attachmentId,
                  mediaType: img.mediaType,
                  bytes: img.bytes,
                  width: img.width,
                  height: img.height,
                }
                if (img.name) attachment.name = img.name
                if (img.originalDimensions) attachment.originalDimensions = { ...img.originalDimensions }
                blocks.push({ type: 'image', attachment })
              }
              return blocks
            },
          },
          async execute(args, _exec) {
            try {
              const r = await execute(args || {})
              if (r && r.ok !== false) audit(nm, true, '')
              else audit(nm, false, (r && r.error) || '')
              return r
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              audit(nm, false, msg)
              return { ok: false, error: msg, message: `${nm} 失败：${msg}` }
            }
          },
        }))
        logRegister(`OK ${nm}`)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        logRegister(`FAIL ${nm} ${msg}`)
        try { ctx.logger && ctx.logger.error && ctx.logger.error(`[dsh-local-desktop] 注册 ${nm} 失败: ${msg}`) } catch { /* ignore */ }
      }
    }

    reg('desk_status',
      '查看后台独立桌面 DSHDesktop-Main 的状态、用户当前显示桌面、屏幕尺寸与其中的可见窗口。全程不切屏、不改变任何东西。',
      {},
      () => {
        const r = call({ cmd: 'status' })
        return { ...r, previewVisible: sticky, previewConfig: publicPreviewConfig(), previewStats: currentPreviewStats(), cdp: cdpBridge.statusInfo(), message: messageFor('status', r) }
      })

    reg('desk_switch_desktop',
      '在 DSH 内控制虚拟桌面小窗预览（对应豆包的 switch_desktop）：desktop="virtual" 打开/保持可缩放的小窗预览并确保后台独立桌面就绪（不切屏、不全屏）；desktop="main" 隐藏小窗并释放按键（用户主屏幕始终未被切换）。一般单步 desk_* 工具会自动显示小窗，不必先调它。',
      {
        desktop: { type: 'string', enum: ['virtual', 'main'], description: 'virtual=显示小窗预览，main=收起小窗' },
        timeout_ms: { type: 'number', description: '可选：小窗无操作自动收起毫秒数（10 秒–10 分钟）' },
      },
      (args) => {
        const d = typeof args.desktop === 'string' ? args.desktop.trim().toLowerCase() : ''
        if (['virtual', 'pip', 'independent', 'desk'].includes(d)) {
          const r = doEnter(args.timeout_ms)
          return { ...r, message: messageFor('enter', r) }
        }
        if (['main', 'default', 'user'].includes(d)) {
          const r = doLeave()
          return { ...r, message: messageFor('leave', r) }
        }
        return { ok: false, error: 'desktop 只能是 "virtual" 或 "main"', message: 'desk_switch_desktop 失败：desktop 只能是 "virtual" 或 "main"' }
      })

    reg('desk_enter',
      '在后台确保独立桌面就绪，并在 DSH 页面显示一个可缩放的小窗实时预览（不切屏、不全屏、不遮挡用户工作）。不调用工具达到超时（默认 120 秒）后小窗自动收起；一般其他 desk_* 工具会自动显示小窗。',
      { timeout_ms: { type: 'number', description: '可选：小窗无操作自动收起的毫秒数，会被限制在 10 秒到 10 分钟之间' } },
      (args) => {
        const r = doEnter(args.timeout_ms)
        return { ...r, message: messageFor('enter', r) }
      })

    reg('desk_leave',
      '立即隐藏 DSH 内的虚拟桌面小窗预览并释放按住的键；不切屏，用户主屏幕不受影响。',
      {},
      () => {
        const r = doLeave()
        return { ...r, message: messageFor('leave', r) }
      })

    reg('desk_launch',
      '在后台独立桌面启动一个已安装的 Windows 程序（不切屏、不影响用户主屏幕）。command 可以是 exe 名称或完整路径如 "C:\\\\Program Files\\\\Adobe\\\\Adobe Photoshop 2026\\\\Photoshop.exe"；args 为可选命令行参数。若 exe 位于 Low 完整性标签目录（如 G:\\\\deepseek），会自动复制到 ~/.dsh/dsh-local-desktop/staged/ 再启动（仅单文件 exe；依赖同目录 DLL/资源的程序请先复制整个目录到普通目录）。也可用 desk_launch_app 直接按开始菜单里的应用名启动。',
      {
        command: { type: 'string', description: '可执行文件名或完整路径' },
        args: { type: 'string', description: '可选：传给程序的参数' },
        workdir: { type: 'string', description: '可选：工作目录' },
        wait_ms: { type: 'number', description: '可选：启动后等待多少毫秒再返回，默认 700' },
      },
      (args) => {
        if (!args || typeof args.command !== 'string' || !args.command.trim()) return { ok: false, error: 'command 不能为空', message: 'desk_launch 失败：command 不能为空' }
        const r = call({ cmd: 'launch', command: args.command, args: args.args || '', workdir: args.workdir || '', waitMs: Number.isFinite(args.wait_ms) ? Math.round(args.wait_ms) : 700 })
        return { ...r, message: messageFor('launch', r) }
      })

    reg('desk_list_windows',
      '列出后台独立桌面上当前可见的顶层窗口（标题、pid、位置与大小）。不切屏。',
      {},
      () => {
        const r = call({ cmd: 'windows' })
        return { ...r, message: messageFor('windows', r) }
      })

    reg('desk_screenshot',
      '后台截取独立桌面主显示器为 PNG（枚举可见窗口并用 PrintWindow 逐个合成，全程不切屏、不切到全屏）。截图图片会直接附在工具结果里供你查看，同时返回图片绝对路径。坐标用相对这张截图的 0–1000 归一化值（左上 0,0，右下 1000,1000）；实际像素尺寸见返回的 width×height。',
      { delay_ms: { type: 'number', description: '可选：截图前等待绘制完成的毫秒数，默认 120' } },
      async (args) => {
        const shot = join(SHOTS_DIR, `shot-${stamp()}.png`)
        const r = call({ cmd: 'screenshot', path: shot, delayMs: Number.isFinite(args.delay_ms) ? Math.max(0, Math.min(5000, Math.round(args.delay_ms))) : 120 })
        await attachShot(r)
        return { ...r, message: messageFor('screenshot', r) }
      })

    reg('desk_hover',
      '在后台独立桌面向指定位置的窗口发送鼠标移动消息（不点击、不切屏），用于触发悬停菜单/提示；坐标用相对截图的 0–1000 归一化值（左上 0,0，右下 1000,1000）。',
      {
        x: { type: 'number', description: '0–1000 归一化 x' },
        y: { type: 'number', description: '0–1000 归一化 y' },
      },
      (args) => {
        for (const k of ['x', 'y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_hover 失败：${k} 必须是数字` }
        const r = call({ cmd: 'move', x: args.x, y: args.y })
        return { ...r, message: messageFor('move', r) }
      })

    reg('desk_wait',
      '等待一段时间（不切屏、不动键鼠）。只给 ms 就是普通等待（默认 500，最大 30000 毫秒）；同时给 window_title 时轮询独立桌面窗口，直到出现标题包含该子串的可见窗口或等待 ms 超时（此时 ms 是超时时间，默认 10000）。',
      {
        ms: { type: 'number', description: '等待毫秒数；给 window_title 时是超时毫秒数' },
        window_title: { type: 'string', description: '可选：等待标题包含该子串的独立桌面窗口出现' },
      },
      async (args) => {
        const title = typeof args.window_title === 'string' ? args.window_title.trim() : ''
        const ms = Number.isFinite(args.ms) ? Math.max(0, Math.min(30000, Math.round(args.ms))) : (title ? 10000 : 500)
        if (!title) {
          await new Promise((resolve) => setTimeout(resolve, ms))
          return { ok: true, message: `已等待 ${ms} 毫秒（不切屏、不动键鼠）。` }
        }
        const start = Date.now()
        let wins = []
        while (true) {
          const r = call({ cmd: 'windows' })
          if (!r.ok) return { ...r, message: messageFor('windows', r) }
          wins = r.windows || []
          const hits = wins.filter((w) => String(w.title || '').toLowerCase().includes(title.toLowerCase()))
          if (hits.length) {
            return { ok: true, message: `已等到窗口（${Date.now() - start} ms）：${hits.map((w) => `[pid ${w.pid}] ${w.title}`).join('、')}` }
          }
          if (Date.now() - start >= ms) {
            return { ok: false, error: `等待窗口超时: ${title}`, message: `等待 ${ms} ms 仍未出现标题包含「${title}」的窗口。当前可见窗口：\n${windowLines(wins)}` }
          }
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      })

    reg('desk_list_apps',
      '扫描本机开始菜单的应用快捷方式（.lnk），按名称或目标路径筛选，返回应用名与目标 exe/路径；用于挑选 desk_launch 的 command。只读，不启动程序、不切屏。',
      {
        query: { type: 'string', description: '可选：按应用名或目标路径做不区分大小写的子串筛选，如 "photo"、"blender"' },
        limit: { type: 'number', description: '可选：最多显示多少项，默认 40，最大 150' },
      },
      (args) => {
        const r = call({ cmd: 'listapps' }, 60000)
        if (!r.ok) return { ...r, message: `desk_list_apps 失败：${r.error || '未知错误'}` }
        const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        let apps = Array.isArray(r.apps) ? r.apps : []
        if (q) apps = apps.filter((a) => String(a.name || '').toLowerCase().includes(q) || String(a.target || '').toLowerCase().includes(q))
        const total = apps.length
        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(150, Math.round(args.limit))) : 40
        const shown = apps.slice(0, limit)
        if (total === 0) return { ok: true, total: 0, apps: [], message: q ? `没有找到名称或路径包含「${q}」的开始菜单快捷方式。` : '没有扫描到可用的开始菜单快捷方式。' }
        const lines = shown.map((a, i) => `${i + 1}. ${a.name} → ${a.target}${a.args ? ' ' + a.args : ''}`)
        return {
          ok: true,
          total,
          apps: shown,
          message: `开始菜单应用快捷方式：匹配 ${total} 个，显示前 ${shown.length} 个（名称 → 目标）：\n${lines.join('\n')}\n可将显示的目标路径作为 desk_launch 的 command；若直接给出 .lnk 路径也会自动解析目标与参数，或直接用 desk_launch_app 按应用名启动。`,
        }
      })

    reg('desk_launch_app',
      '按应用名称在后台独立桌面启动程序（对应豆包的 launch_app）：从开始菜单快捷方式匹配 name（精确名优先，其次包含匹配），无需知道 exe 路径；不会切换用户当前屏幕。',
      {
        name: { type: 'string', description: '应用名称，如 "记事本"、"Notepad"、"Blender"' },
        args: { type: 'string', description: '可选：传给程序的命令行参数；默认用快捷方式自带参数' },
        wait_ms: { type: 'number', description: '可选：启动后等待多少毫秒再返回，默认 700' },
      },
      (args) => {
        const q = args && typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
        if (!q) return { ok: false, error: 'name 不能为空', message: 'desk_launch_app 失败：name 不能为空' }
        const lr = rawCall({ cmd: 'listapps' }, 60000)
        if (!lr.ok) return { ...lr, message: `desk_launch_app 失败：${lr.error || '无法读取开始菜单应用列表'}` }
        const apps = Array.isArray(lr.apps) ? lr.apps : []
        const exact = apps.find((a) => String(a.name || '').trim().toLowerCase() === q)
        const partial = apps.find((a) => String(a.name || '').toLowerCase().includes(q))
        const app = exact || partial
        if (!app) return { ok: false, error: `未找到名称包含「${args.name}」的开始菜单应用`, message: `desk_launch_app 失败：未找到名称包含「${args.name}」的开始菜单应用，可先用 desk_list_apps 查看可用应用。` }
        const r = call({
          cmd: 'launch',
          command: app.lnk || app.target,
          args: typeof args.args === 'string' ? args.args : (app.args || ''),
          workdir: app.workdir || '',
          waitMs: Number.isFinite(args.wait_ms) ? Math.round(args.wait_ms) : 700,
        })
        return { ...r, app: app.name, message: messageFor('launch', r) }
      })

    reg('desk_click',
      '在后台独立桌面对指定位置下的目标窗口发送鼠标点击消息（不切屏、不影响用户鼠标）。x、y 用相对截图的 0–1000 归一化坐标：左上角 (0,0)，右下角 (1000,1000)；button 可选 left/right/middle，count 可选 1–3（2 双击、3 三击）。也可用 desk_double_click / desk_triple_click / desk_right_click。执行前先 desk_screenshot 看准位置。',
      {
        x: { type: 'number', description: '0–1000 归一化 x' },
        y: { type: 'number', description: '0–1000 归一化 y' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '可选：left（默认）/right/middle' },
        count: { type: 'number', description: '可选：1（单击，默认）/2（双击）/3（三击）' },
      },
      (args) => {
        for (const k of ['x', 'y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_click 失败：${k} 必须是数字` }
        const r = call({ cmd: 'click', x: args.x, y: args.y, button: args.button || 'left', count: Number.isFinite(args.count) ? Math.round(args.count) : 1 })
        return { ...r, message: messageFor('click', r) }
      })

    reg('desk_double_click',
      '在后台独立桌面左键双击指定位置（对应豆包的 left_double / double）；坐标为 0–1000 归一化值，不切屏。',
      { x: { type: 'number', description: '0–1000 归一化 x' }, y: { type: 'number', description: '0–1000 归一化 y' } },
      (args) => {
        for (const k of ['x', 'y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_double_click 失败：${k} 必须是数字` }
        const r = call({ cmd: 'click', x: args.x, y: args.y, button: 'left', count: 2 })
        return { ...r, message: messageFor('click', r) }
      })

    reg('desk_triple_click',
      '在后台独立桌面左键三击指定位置（对应豆包的 triple_click），常用于选中整行/整段文本；坐标为 0–1000 归一化值，不切屏。',
      { x: { type: 'number', description: '0–1000 归一化 x' }, y: { type: 'number', description: '0–1000 归一化 y' } },
      (args) => {
        for (const k of ['x', 'y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_triple_click 失败：${k} 必须是数字` }
        const r = call({ cmd: 'click', x: args.x, y: args.y, button: 'left', count: 3 })
        return { ...r, message: messageFor('click', r) }
      })

    reg('desk_right_click',
      '在后台独立桌面右键单击指定位置（对应豆包的 right_single），用于打开右键菜单；坐标为 0–1000 归一化值，不切屏。',
      { x: { type: 'number', description: '0–1000 归一化 x' }, y: { type: 'number', description: '0–1000 归一化 y' } },
      (args) => {
        for (const k of ['x', 'y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_right_click 失败：${k} 必须是数字` }
        const r = call({ cmd: 'click', x: args.x, y: args.y, button: 'right', count: 1 })
        return { ...r, message: messageFor('click', r) }
      })

    reg('desk_drag',
      '在后台独立桌面从 (from_x,from_y) 拖拽到 (to_x,to_y)，坐标为相对截图的 0–1000 归一化值；向起点窗口发送鼠标按下/移动/抬起消息，不切屏。用于选择文本、拖文件、调整面板等。',
      {
        from_x: { type: 'number' }, from_y: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '可选：默认 left' },
        duration_ms: { type: 'number', description: '可选：拖拽持续时间，默认 500' },
      },
      (args) => {
        for (const k of ['from_x', 'from_y', 'to_x', 'to_y']) if (!Number.isFinite(args[k])) return { ok: false, error: `${k} 必须是数字`, message: `desk_drag 失败：${k} 必须是数字` }
        const r = call({ cmd: 'drag', fromX: args.from_x, fromY: args.from_y, toX: args.to_x, toY: args.to_y, button: args.button || 'left', durationMs: Number.isFinite(args.duration_ms) ? Math.round(args.duration_ms) : 500 })
        return { ...r, message: messageFor('drag', r) }
      })

    reg('desk_scroll',
      '在后台独立桌面滚动鼠标滚轮（向目标窗口发送 WM_MOUSEWHEEL，不切屏）。delta 为正向上/负向下（单位：格，1 格 = 120）。x、y 可选，给出时滚动该 0–1000 归一化位置下的窗口。',
      {
        delta: { type: 'number', description: '滚动格数，正数向上、负数向下' },
        x: { type: 'number', description: '可选：0–1000 归一化 x' },
        y: { type: 'number', description: '可选：0–1000 归一化 y' },
      },
      (args) => {
        if (!Number.isFinite(args.delta) || args.delta === 0) return { ok: false, error: 'delta 必须是非零数字', message: 'desk_scroll 失败：delta 必须是非零数字' }
        const req = { cmd: 'scroll', delta: Math.round(args.delta) }
        if (Number.isFinite(args.x) && Number.isFinite(args.y)) { req.x = args.x; req.y = args.y }
        const r = call(req)
        return { ...r, message: messageFor('scroll', r) }
      })

    reg('desk_type',
      '向后台独立桌面当前焦点窗口键入文本（WM_CHAR，支持中文与换行，不切屏）。首次输入前先用 desk_click 在预览/截图里点中输入框；若目标应用不响应，可改用 desk_set_clipboard + desk_hotkey("ctrl+v")。',
      { text: { type: 'string', description: '要输入的完整文本' } },
      (args) => {
        if (typeof args.text !== 'string') return { ok: false, error: 'text 必须是字符串', message: 'desk_type 失败：text 必须是字符串' }
        const r = call({ cmd: 'type', text: args.text })
        return { ...r, message: messageFor('type', r) }
      })

    reg('desk_key',
      '向后台独立桌面焦点窗口发送按键/组合键（不切屏），例如 "enter"、"esc"、"tab"、"ctrl+s"、"ctrl+shift+esc"、"alt+f4"、"win+r"、"f5"。ctrl+c/v/x/z/a 通过 WM_COPY/WM_PASTE/WM_CUT/WM_UNDO/EM_SETSEL 发送，alt+f4 通过 WM_SYSCOMMAND 关闭。每个键名用已识别的英文名。',
      { keys: { type: 'string', description: '按键或组合键，用 + 连接' } },
      (args) => {
        if (typeof args.keys !== 'string' || !args.keys.trim()) return { ok: false, error: 'keys 不能为空', message: 'desk_key 失败：keys 不能为空' }
        const r = call({ cmd: 'key', keys: args.keys })
        return { ...r, message: messageFor('key', r) }
      })

    reg('desk_press',
      '在后台独立桌面按下并松开单个按键（对应豆包的 press），如 "enter"、"esc"、"tab"、"f5"、"delete"；组合键请用 desk_hotkey。不切屏。',
      { key: { type: 'string', description: '单个按键名，如 enter / esc / tab / f5' } },
      (args) => {
        const key = args && typeof args.key === 'string' ? args.key.trim() : ''
        if (!key) return { ok: false, error: 'key 不能为空', message: 'desk_press 失败：key 不能为空' }
        const r = call({ cmd: 'key', keys: key })
        return { ...r, message: messageFor('press', r) }
      })

    reg('desk_hotkey',
      '在后台独立桌面发送组合键（对应豆包的 hotkey），用 + 连接，如 "ctrl+s"、"ctrl+shift+esc"、"alt+f4"、"win+r"、"ctrl+c"。也接受单一按键。不切屏。',
      { keys: { type: 'string', description: '组合键，如 ctrl+s / alt+f4 / win+r' } },
      (args) => {
        if (!args || typeof args.keys !== 'string' || !args.keys.trim()) return { ok: false, error: 'keys 不能为空', message: 'desk_hotkey 失败：keys 不能为空' }
        const r = call({ cmd: 'key', keys: args.keys.trim() })
        return { ...r, message: messageFor('hotkey', r) }
      })

    reg('desk_key_down',
      '在后台独立桌面按住某个键（对应豆包的 key_down），常用于按住 Shift/Ctrl 再点击或拖拽；修饰键状态会记录并附加到后续后台鼠标消息的 wParam（不切屏）。',
      { key: { type: 'string', description: '要按住的按键名，如 shift / ctrl / alt / win / a' } },
      (args) => {
        const key = args && typeof args.key === 'string' ? args.key.trim() : ''
        if (!key) return { ok: false, error: 'key 不能为空', message: 'desk_key_down 失败：key 不能为空' }
        const r = call({ cmd: 'keydown', keys: key }, 25000)
        if (!r.ok) return { ...r, message: `desk_key_down 失败：${r.error || '未知错误'}` }
        const held = Array.isArray(r.held) ? r.held : []
        return { ...r, message: `已在后台独立桌面按住 ${r.keys}（不切屏）。当前仍按住：${held.join(' + ') || '无'}。` }
      })

    reg('desk_key_up',
      '松开由 desk_key_down 按住的键（对应豆包的 key_up）。不切屏。',
      { key: { type: 'string', description: '要松开的按键名，如 shift / ctrl / alt' } },
      (args) => {
        const key = args && typeof args.key === 'string' ? args.key.trim() : ''
        if (!key) return { ok: false, error: 'key 不能为空', message: 'desk_key_up 失败：key 不能为空' }
        const r = call({ cmd: 'keyup', keys: key }, 25000)
        if (!r.ok) return { ...r, message: `desk_key_up 失败：${r.error || '未知错误'}` }
        const held = Array.isArray(r.held) ? r.held : []
        return { ...r, message: `已在后台独立桌面松开按键 ${r.keys}（不切屏）。当前仍按住：${held.join(' + ') || '无'}。` }
      })

    reg('desk_get_clipboard',
      '读取本机剪贴板里的文本（对应豆包的 get_clipboard）。不切屏；剪贴板在整个窗口站内共享。',
      {},
      () => {
        const r = call({ cmd: 'clipget' }, 20000)
        return { ...r, message: messageFor('clipget', r) }
      })

    reg('desk_set_clipboard',
      '把一段文本写入本机剪贴板（对应豆包的 set_clipboard），之后可在后台独立桌面用 desk_hotkey("ctrl+v") 粘贴。不切屏。',
      { text: { type: 'string', description: '要写入剪贴板的文本（支持中文/换行）' } },
      (args) => {
        if (!args || typeof args.text !== 'string') return { ok: false, error: 'text 必须是字符串', message: 'desk_set_clipboard 失败：text 必须是字符串' }
        const r = call({ cmd: 'clipset', text: args.text }, 20000)
        return { ...r, message: messageFor('clipset', r) }
      })

    reg('desk_copy_selection',
      '在后台独立桌面复制当前选中文本并读取（对应豆包的 copy_selection）：向焦点窗口发送 WM_COPY，等剪贴板变化后读取文本；不切屏。',
      {},
      () => {
        const r = call({ cmd: 'copyselection' }, 25000)
        return { ...r, message: messageFor('copyselection', r) }
      })

    reg('desk_batch',
      '一次调用里在后台独立桌面按顺序执行多个动作（不切屏；动作间窗口不切换），最后自动用 PrintWindow 截图并作为图片附在结果里——最接近豆包电脑操作“一次连续操作再截图”的方式。steps 是动作对象数组，支持：click / double_click / triple_click / right_click（x,y，可选 button/count）、move / hover（x,y）、drag（from_x,from_y,to_x,to_y，可选 button/duration_ms）、scroll（delta，可选 x,y）、type（text）、key / hotkey / press（keys 或 key，如 "ctrl+s"）、key_down / key_up（key）、wait（ms，最多 5000）、screenshot（占位，结尾总会截图）。坐标全部 0–1000 归一化；单次最多 40 步，wait 总计最多 15 秒；中途某步失败会停止并报错。',
      {
        steps: { type: 'array', description: '动作对象数组，按顺序执行；每项形如 {"action":"click","x":500,"y":300}' },
        delay_ms: { type: 'number', description: '可选：截图前额外等待绘制毫秒数，默认 120' },
      },
      async (args) => {
        let normalized
        try { normalized = normalizeSteps(args && args.steps) } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          return { ok: false, error: msg, message: `desk_batch 失败：${msg}` }
        }
        const shot = join(SHOTS_DIR, `batch-${stamp()}.png`)
        const r = call({ cmd: 'batch', steps: normalized, path: shot, delayMs: Number.isFinite(args.delay_ms) ? Math.max(0, Math.min(5000, Math.round(args.delay_ms))) : 120 }, 60000)
        if (r.ok) await attachShot(r)
        return { ...r, message: messageFor('batch', r) }
      })

    reg('desk_close',
      '向后台独立桌面上的可见应用窗口发送关闭消息（WM_CLOSE）。可选 pid 只关闭该进程的窗口；不传则请求关闭独立桌面上的全部带标题窗口。不会触碰主桌面的窗口，不切屏。',
      { pid: { type: 'number', description: '可选：只关闭此 pid 的窗口' } },
      (args) => {
        const pid = Number.isFinite(args.pid) ? Math.round(args.pid) : 0
        const r = call({ cmd: 'close', pid })
        return { ...r, message: messageFor('close', r) }
      })
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (sub) => {
      try { registerAll(sub) } catch (e) { logRegister(`FAIL registerAll ${e instanceof Error ? e.message : String(e)}`) }
    })
  } else {
    try { registerAll(ctx) } catch (e) { logRegister(`FAIL registerAll ${e instanceof Error ? e.message : String(e)}`) }
  }

  // ---------- short system-prompt guidance (finite numeric order is required on DSH 0.3.x) ----------
  try {
    const systemPrompt = ctx.systemPrompt ?? (typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined)
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      const dispose = systemPrompt.section({
        name: 'dsh-local-desktop:usage',
        order: 10260,
        text: [
          '【本机后台虚拟桌面 desk_* 工具（豆包风格 · 小窗预览）】',
          '当需要 GUI 操作但不想打扰用户当前屏幕时，用 desk_* 工具：它们在同一个 Windows 的独立桌面对象（默认 DSHDesktop-Main）里后台运行，全程不调用 SwitchDesktop、不切屏、不抢用户鼠标键盘焦点。DSH 页面会显示一个可拖动、可缩放的小窗实时预览（PrintWindow 抓帧），用户能一边看 DSH 一边看虚拟桌面。',
          '小窗预览还有 标准 / 高帧率 / 外部帧源 / CDP 浏览器 四种模式（小窗工具栏或设置页切换）：CDP 模式通过 Chrome DevTools Protocol 控制 Edge/Chrome 页面（约 60fps screencast + Input.dispatch* 输入，只覆盖网页内容、不含标签栏/地址栏）；外部帧源模式可只读投影外部渲染的 PNG/JPG。',
          '工具面：desk_status / desk_switch_desktop（desktop="virtual" 打开小窗预览，desktop="main" 收起）/ desk_enter / desk_leave / desk_launch / desk_launch_app（按开始菜单应用名启动）/ desk_list_apps / desk_list_windows / desk_screenshot / desk_click / desk_double_click / desk_triple_click / desk_right_click / desk_hover / desk_drag / desk_scroll / desk_type / desk_press / desk_hotkey / desk_key / desk_key_down / desk_key_up / desk_wait / desk_get_clipboard / desk_set_clipboard / desk_copy_selection / desk_batch / desk_close。',
          '工作循环（和豆包电脑操作一致）：先 desk_launch / desk_launch_app 启动程序 → desk_screenshot 或 desk_wait(window_title) 看屏 → 思考 → 优先用一个 desk_batch 按顺序完成“点击→输入→按键→等待”等连续动作（后台执行，末尾自动附结果截图）→ 看返回截图核对。坐标统一用相对截图的 0–1000 归一化值（左上 0,0，右下 1000,1000），不要用屏幕绝对像素。',
          '后台输入通过 PostMessage/WM_CHAR/WM_COPY 等窗口消息发送，不是全局 SendInput：Win32/WinForms/WPF/传统应用通常可用；部分 Chromium/Electron/自绘控件可能忽略后台消息（例如点击或按键无反应），此时先确认点中了输入框，或改用 desk_set_clipboard + desk_hotkey("ctrl+v")，仍不行就如实告知用户限制。desk_launch 遇到 Low 完整性目录里的 exe 时会自动暂存到普通目录再启动（单文件 exe）；只保证 DPI-aware 应用的截图与坐标一致，DPI-unaware 旧程序在非 100% 缩放下可能偏移。',
          '任何 desk_* 动作都会自动在 DSH 页面展开小窗预览；无操作约 120 秒后自动收起，desk_leave 可立即隐藏并释放按住的键。desk_get_clipboard / desk_set_clipboard 不切屏；剪贴板是用户共享的，不要外传敏感内容。desk_wait 可等待毫秒或等待标题含 window_title 的窗口出现；desk_list_apps 可查开始菜单应用路径。',
          '文件系统与主桌面共用：产物直接保存到工作区即可。独立桌面不是安全沙箱；遇到登录密码、验证码、UAC 或付款界面，停手并把控制权交还用户（desk_leave）。',
        ].join('\n'),
      })
      if (typeof dispose === 'function') {
        try { if (typeof ctx.effect === 'function') ctx.effect(() => dispose, 'dsh-local-desktop: prompt section') } catch { /* ignore */ }
      }
    }
  } catch (e) {
    logRegister(`WARN prompt-section ${e instanceof Error ? e.message : String(e)}`)
  }

  // ---------- local read-only dashboard route + live preview frames ----------
  try {
    const webServer = ctx.webServer ?? (typeof ctx.get === 'function' ? ctx.get('webServer') : undefined)
    if (webServer && typeof webServer.register === 'function') {
      const handler = (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          const path = u.pathname
          const send = (code, type, body, extra) => {
            res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...(extra || {}) })
            res.end(body)
          }
          if (req.method === 'POST' && path === '/dsh-local-desktop/leave') {
            const r = helperLeave()
            send(200, 'application/json; charset=utf-8', JSON.stringify({ ...r, previewVisible: false }))
            return
          }
          if (req.method === 'POST' && path === '/dsh-local-desktop/open') {
            sticky = true
            lastActivity = Date.now()
            leaveAfterMs = AUTO_LEAVE_MS
            activatePreviewBackend()
            armWatchdog()
            send(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, previewVisible: true, config: publicPreviewConfig() }))
            return
          }
          if (req.method === 'POST' && path === '/dsh-local-desktop/config') {
            const finish = (obj, code) => {
              try { send(code || 200, 'application/json; charset=utf-8', JSON.stringify(obj)) } catch { /* ignore */ }
            }
            if (typeof req.on !== 'function') { finish({ ok: false, error: 'unsupported request' }, 400); return }
            let done = false
            let size = 0
            const chunks = []
            const fail = (code, msg) => {
              if (done) return
              done = true
              finish({ ok: false, error: msg }, code)
            }
            req.on('data', (chunk) => {
              if (done) return
              const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
              size += b.length
              if (size > 16384) { fail(413, 'config too large'); try { req.destroy() } catch { /* ignore */ } return }
              chunks.push(b)
            })
            req.on('error', () => fail(400, 'request error'))
            req.on('end', () => {
              if (done) return
              done = true
              let msg
              try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { finish({ ok: false, error: 'invalid json' }, 400); return }
              try {
                if (!msg || typeof msg !== 'object') throw new Error('config must be an object')
                const prevSettings = { ...previewSettings }
                const next = { ...previewSettings }
                let changed = false
                if (Object.prototype.hasOwnProperty.call(msg, 'mode')) {
                  const m = String(msg.mode || '').trim().toLowerCase()
                  if (!PREVIEW_MODES.includes(m)) throw new Error('mode 只能是 standard / highfps / external / cdp')
                  if (next.mode !== m) { next.mode = m; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'fps')) {
                  const f = Number(msg.fps)
                  if (!FPS_CHOICES.includes(f)) throw new Error(`fps 只能是 ${FPS_CHOICES.join(' / ')}`)
                  if (next.fps !== f) { next.fps = f; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'externalPath')) {
                  const raw = typeof msg.externalPath === 'string' ? msg.externalPath.trim() : ''
                  const p = normalizeExternalPath(raw)
                  if (p.length > 1000) throw new Error('externalPath 太长')
                  if (!IMAGE_EXTS.has(extname(p).toLowerCase())) throw new Error('外部帧源只支持 png / jpg / jpeg / webp / gif / bmp 文件')
                  if (next.externalPath !== p) { next.externalPath = p; changed = true }
                  try { mkdirSync(dirname(p), { recursive: true }) } catch { /* ignore */ }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'cdpPort')) {
                  const cp = Number(msg.cdpPort)
                  if (!Number.isInteger(cp) || cp < 1 || cp > 65535) throw new Error('cdpPort 必须是 1–65535 的整数')
                  if (next.cdpPort !== cp) { next.cdpPort = cp; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'cdpBrowserPath')) {
                  const bp = typeof msg.cdpBrowserPath === 'string' ? msg.cdpBrowserPath.trim() : ''
                  if (bp.length > 1000) throw new Error('cdpBrowserPath 太长')
                  if (bp && !existsSync(bp)) throw new Error('cdpBrowserPath 指向的浏览器不存在')
                  if ((next.cdpBrowserPath || '') !== bp) { next.cdpBrowserPath = bp; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'cdpWidth')) {
                  const cw = Number(msg.cdpWidth)
                  if (!Number.isInteger(cw) || cw < 320 || cw > 2560) throw new Error('cdpWidth 必须是 320–2560 的整数')
                  if (next.cdpWidth !== cw) { next.cdpWidth = cw; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'cdpHeight')) {
                  const chh = Number(msg.cdpHeight)
                  if (!Number.isInteger(chh) || chh < 180 || chh > 1600) throw new Error('cdpHeight 必须是 180–1600 的整数')
                  if (next.cdpHeight !== chh) { next.cdpHeight = chh; changed = true }
                }
                if (Object.prototype.hasOwnProperty.call(msg, 'cdpQuality')) {
                  const cq = Number(msg.cdpQuality)
                  if (!Number.isInteger(cq) || cq < 20 || cq > 100) throw new Error('cdpQuality 必须是 20–100 的整数')
                  if (next.cdpQuality !== cq) { next.cdpQuality = cq; changed = true }
                }
                if (changed) {
                  previewSettings = next
                  savePreviewSettings(next)
                  restartPreviewDaemonIfNeeded(prevSettings)
                  lastActivity = Date.now()
                  audit('preview-config', true, `mode=${next.mode} fps=${next.fps} external=${next.externalPath} cdpPort=${next.cdpPort} cdp=${next.cdpWidth}x${next.cdpHeight}/q${next.cdpQuality}`)
                }
                finish({ ok: true, config: publicPreviewConfig(), fpsChoices: FPS_CHOICES, stats: currentPreviewStats(), cdp: cdpBridge.statusInfo() }, 200)
              } catch (e) {
                finish({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400)
              }
            })
            return
          }
          if (req.method === 'POST' && path === '/dsh-local-desktop/input') {
            const finish = (obj, code) => {
              try { send(code || 200, 'application/json; charset=utf-8', JSON.stringify(obj)) } catch { /* ignore */ }
            }
            if (!sticky) { finish({ ok: false, error: 'preview is closed' }, 200); return }
            if (typeof req.on !== 'function') { finish({ ok: false, error: 'unsupported request' }, 400); return }
            let raw = ''
            let done = false
            let size = 0
            const chunks = []
            const fail = (code, msg) => {
              if (done) return
              done = true
              finish({ ok: false, error: msg }, code)
            }
            req.on('data', (chunk) => {
              if (done) return
              const b = typeof Buffer !== 'undefined' && Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
              size += b.length
              if (size > 65536) { fail(413, 'input too large'); try { req.destroy() } catch { /* ignore */ } return }
              chunks.push(b)
            })
            req.on('error', () => fail(400, 'request error'))
            req.on('end', () => {
              if (done) return
              done = true
              let msg
              try {
                raw = Buffer.concat(chunks).toString('utf8')
                msg = JSON.parse(raw || '{}')
              } catch { finish({ ok: false, error: 'invalid json' }, 400); return }
              Promise.resolve(handlePreviewInput(msg))
                .then((out) => finish(out, 200))
                .catch((e) => finish({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500))
            })
            return
          }
          if (req.method !== 'GET') { send(405, 'text/plain; charset=utf-8', 'method not allowed'); return }
          if (path === '/dsh-local-desktop' || path === '/dsh-local-desktop/') {
            const html = readFileSync(PANEL, 'utf8')
            send(200, 'text/html; charset=utf-8', html)
            return
          }
          if (path === '/dsh-local-desktop/status') {
            const light = u.searchParams.get('light') === '1'
            let latest = false, live = false, liveMtime = 0
            try { latest = existsSync(LATEST_PNG) && statSync(LATEST_PNG).isFile() } catch { latest = false }
            try {
              if (existsSync(LIVE_PNG)) { const st = statSync(LIVE_PNG); live = st.isFile(); liveMtime = st.mtimeMs }
            } catch { live = false }
            if (light) {
              send(200, 'application/json; charset=utf-8', JSON.stringify({
                ok: true, sticky, previewVisible: sticky, mode: 'background',
                autoLeaveMs: sticky ? leaveAfterMs : AUTO_LEAVE_MS, latest, live, liveMtime,
                config: publicPreviewConfig(), fpsChoices: FPS_CHOICES, stats: currentPreviewStats(), cdp: cdpBridge.statusInfo(),
              }))
              return
            }
            const r = rawCall({ cmd: 'status' }, 10000)
            send(200, 'application/json; charset=utf-8', JSON.stringify({
              ok: !!r.ok, sticky, previewVisible: sticky, shared: false, sharedFallback: false,
              mode: 'background', autoLeaveMs: sticky ? leaveAfterMs : AUTO_LEAVE_MS,
              latest, live, liveMtime, config: publicPreviewConfig(), fpsChoices: FPS_CHOICES,
              stats: currentPreviewStats(), cdp: cdpBridge.statusInfo(), helper: r,
            }))
            return
          }
          if (path === '/dsh-local-desktop/live.png') {
            // Never start/restart the preview daemon from an image poll: only
            // serve frames while the preview session is open. This prevents a
            // late client poll from racing with /leave or desk_leave.
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            ensurePreviewDaemon()
            // The daemon may just be starting: wait briefly for its first frame.
            for (let i = 0; i < 12 && sticky && !existsSync(LIVE_PNG); i++) {
              try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50) } catch { /* ignore */ }
            }
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            if (!existsSync(LIVE_PNG)) { send(404, 'text/plain; charset=utf-8', 'no live frame yet'); return }
            let buf
            try { buf = readFileSync(LIVE_PNG) } catch { send(404, 'text/plain; charset=utf-8', 'no live frame yet'); return }
            send(200, 'image/png', buf)
            return
          }
          if (path === '/dsh-local-desktop/live.fast.jpg') {
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            if (previewSettings.mode !== 'highfps') { send(409, 'text/plain; charset=utf-8', 'highfps mode is not active'); return }
            ensurePreviewDaemon()
            if (!existsSync(LIVE_FAST)) { send(404, 'text/plain; charset=utf-8', 'no live frame yet'); return }
            let buf
            try { buf = readFileSync(LIVE_FAST) } catch { send(404, 'text/plain; charset=utf-8', 'no live frame yet'); return }
            send(200, 'image/jpeg', buf)
            return
          }
          if (path === '/dsh-local-desktop/external-frame') {
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            if (previewSettings.mode !== 'external') { send(409, 'text/plain; charset=utf-8', 'external mode is not active'); return }
            let buf
            try { buf = readFileSync(previewSettings.externalPath) } catch { send(404, 'text/plain; charset=utf-8', 'external frame not found'); return }
            send(200, imageMimeForPath(previewSettings.externalPath, buf), buf)
            return
          }
          if (path === '/dsh-local-desktop/cdp.jpg') {
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            if (previewSettings.mode !== 'cdp') { send(409, 'text/plain; charset=utf-8', 'cdp mode is not active'); return }
            const f = cdpBridge.getFrame()
            if (!f.buf) { send(404, 'text/plain; charset=utf-8', 'no cdp frame yet'); return }
            send(200, 'image/jpeg', f.buf)
            return
          }
          if (path === '/dsh-local-desktop/stream.mjpg') {
            if (!sticky) { send(404, 'text/plain; charset=utf-8', 'preview is closed'); return }
            if (previewSettings.mode === 'standard') { send(409, 'text/plain; charset=utf-8', 'stream is only for highfps/external/cdp mode'); return }
            if (previewSettings.mode === 'cdp') cdpBridge.ensure().catch(() => {})
            else ensurePreviewDaemon()
            const fpsNow = clampFps(previewSettings.fps)
            const streamEpoch = configEpoch
            const interval = Math.max(1, Math.floor(1000 / fpsNow))
            res.writeHead(200, {
              'Content-Type': 'multipart/x-mixed-replace; boundary=dshframe',
              'Cache-Control': 'no-store, no-cache, must-revalidate',
              'Pragma': 'no-cache',
              'Connection': 'keep-alive',
              'X-Accel-Buffering': 'no',
            })
            let closed = false
            let timer = null
            let nextAt = Date.now()
            let lastSig = ''
            let streamMime = ''
            let lastCdpSeq = 0
            const canSendFrame = () => {
              try { return !(res && typeof res.writableLength === 'number' && res.writableLength > 512 * 1024) } catch { return true }
            }
            const cleanup = () => {
              if (closed) return
              closed = true
              if (timer) { clearTimeout(timer); timer = null }
              try { res.end() } catch { /* ignore */ }
            }
            try { req.on('close', cleanup) } catch { /* ignore */ }
            try { req.on('error', cleanup) } catch { /* ignore */ }
            try { res.on('close', cleanup) } catch { /* ignore */ }
            try { res.on('error', cleanup) } catch { /* ignore */ }
            const pump = () => {
              if (closed) return
              if (!sticky || configEpoch !== streamEpoch || previewSettings.mode === 'standard') { cleanup(); return }
              if (previewSettings.mode === 'cdp') {
                const f = cdpBridge.getFrame()
                if (f.buf && f.seq !== lastCdpSeq && canSendFrame()) {
                  lastCdpSeq = f.seq
                  if (!streamMime) streamMime = 'image/jpeg'
                  res.write(`--dshframe\r\nContent-Type: ${streamMime}\r\nContent-Length: ${f.buf.length}\r\n\r\n`)
                  res.write(f.buf)
                  res.write('\r\n')
                }
              } else {
                try {
                  if (!canSendFrame()) throw new Error('backpressure')
                  const src = previewSettings.mode === 'highfps' ? LIVE_FAST : previewSettings.externalPath
                  const st = statSync(src)
                  if (st.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024) {
                    const sig = `${st.mtimeMs}:${st.size}`
                    if (sig !== lastSig) {
                      lastSig = sig
                      const buf = readFileSync(src)
                      if (buf.length > 0) {
                        if (!streamMime) streamMime = imageMimeForPath(src, buf)
                        res.write(`--dshframe\r\nContent-Type: ${streamMime}\r\nContent-Length: ${buf.length}\r\n\r\n`)
                        res.write(buf)
                        res.write('\r\n')
                      }
                    }
                  }
                } catch { lastSig = '' }
              }
              const now = Date.now()
              nextAt += interval
              if (nextAt <= now) nextAt = now + interval
              timer = setTimeout(pump, Math.max(1, nextAt - now))
            }
            pump()
            return
          }
          if (path === '/dsh-local-desktop/latest.png') {
            if (!existsSync(LATEST_PNG)) { send(404, 'text/plain; charset=utf-8', 'no screenshot yet'); return }
            const buf = readFileSync(LATEST_PNG)
            send(200, 'image/png', buf)
            return
          }
          send(404, 'text/plain; charset=utf-8', 'not found')
        } catch (e) {
          try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('error: ' + (e instanceof Error ? e.message : String(e))) } catch { /* ignore */ }
        }
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => webServer.register({ kind: 'prefix', path: '/dsh-local-desktop', handler }), 'dsh-local-desktop: dashboard route')
      } else {
        webServer.register({ kind: 'prefix', path: '/dsh-local-desktop', handler })
      }
      logRegister('OK route /dsh-local-desktop')
    }
  } catch (e) {
    logRegister(`WARN route ${e instanceof Error ? e.message : String(e)}`)
  }

  logRegister(`APPLIED desktop=${DESKTOP} mode=background-preview helper=${existsSync(HELPER) ? 'present' : 'MISSING'} autoLeaveMs=${AUTO_LEAVE_MS}`)
}
