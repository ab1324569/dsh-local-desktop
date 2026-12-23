import { readFileSync } from 'node:fs'
const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let def = null
globalThis.window = {
  __ModuleLoader__: { load(d) { def = d } },
  innerWidth: 1400,
  innerHeight: 900,
  addEventListener() {},
  removeEventListener() {},
}
new Function('window', code)(globalThis.window)
if (!def || def.id !== 'dsh-local-desktop') { console.error('CLIENT_FAIL: not registered with id dsh-local-desktop'); process.exit(1) }

// Capture preview input requests instead of hitting the network.
const sent = []
let defer = null
globalThis.fetch = (url, opts) => {
  let body = null
  try { body = opts && opts.body ? JSON.parse(opts.body) : null } catch { body = opts && opts.body }
  sent.push({ url: String(url), method: (opts && opts.method) || 'GET', body })
  if (defer) {
    const d = defer
    return new Promise((resolve) => { d.release = () => { defer = null; resolve({ ok: false, json: async () => ({}) }) } })
  }
  return Promise.resolve({ ok: false, json: async () => ({}) })
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// Tiny hook-capable fake React for component smoke tests (no DOM needed).
const states = []
const refs = []
let stateIdx = 0
let refIdx = 0
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props || {}), children: children.length <= 1 ? children[0] : children },
  }),
  useState(init) {
    const i = stateIdx++
    if (i >= states.length) states[i] = init
    return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
  },
  useRef(init) {
    const i = refIdx++
    if (!refs[i]) refs[i] = { current: init }
    return refs[i]
  },
  useEffect() {},
}
const ex = def.factory((n) => (n === 'react' ? React : {}))
if (!Array.isArray(ex.inject) || !ex.inject.includes('slots')) { console.error('CLIENT_FAIL: inject'); process.exit(1) }
const regs = []
const slots = {
  inject(name, run) { this.current = name; run() },
  register(meta) { regs.push({ slot: meta.name ?? this.current, id: meta.id ?? meta.key, order: meta.order }); return () => {} },
}
ex.apply({ get: (k) => (k === 'slots' ? slots : undefined) })
const hit = regs.find((r) => r.slot === 'settings.section' && r.id === 'dsh-local-desktop')
if (!hit) { console.error('CLIENT_FAIL: settings.section missing'); process.exit(1) }
const overlay = regs.find((r) => r.slot === 'shell.overlay' && r.id === 'dsh-local-desktop-preview')
if (!overlay) { console.error('CLIENT_FAIL: shell.overlay missing'); process.exit(1) }
const panel = ex.__test.DesktopPanel()
if (!panel || panel.type !== 'iframe' || !String(panel.props.src).startsWith('/dsh-local-desktop')) { console.error('CLIENT_FAIL: panel'); process.exit(1) }
if (typeof ex.__test.DesktopPreviewOverlay !== 'function') { console.error('CLIENT_FAIL: overlay component missing'); process.exit(1) }

// Render the expanded preview card and exercise dragging + input forwarding.
// Hook order: useState(visible, ready, pos, focused, dark); refs(img, card, drag, input, pointer, composing, wheel, wheelHandler, io).
function renderOverlay(initial) {
  stateIdx = 0
  refIdx = 0
  states.length = 0
  for (const v of initial) states.push(v)
  if (states.length < 6) states[5] = { mode: 'standard', fps: 30, externalPath: '', stats: null, fpsChoices: [24, 30, 60, 120, 255], cdpPort: 9222, cdp: null }
  if (states.length < 7) states[6] = null
  return ex.__test.DesktopPreviewOverlay()
}
let tree = renderOverlay([true, true, null, false, true])
if (!tree || !tree.props || !tree.props['data-dsh-local-desktop']) { console.error('CLIENT_FAIL: preview card not rendered'); process.exit(1) }
// Flat solid-color UI: rounded 8px, no gradient; must receive pointer events itself.
if (tree.props.style.borderRadius !== '8px') { console.error('CLIENT_FAIL: card style not minimal'); process.exit(1) }
if (tree.props.style.pointerEvents !== 'auto') { console.error('CLIENT_FAIL: card must set pointerEvents auto'); process.exit(1) }
if (tree.props['data-theme'] !== 'dark' || tree.props.style.background !== '#1b1b1b') { console.error('CLIENT_FAIL: dark theme wrong'); process.exit(1) }
// Follow system light theme when dark=false.
let lightTree = renderOverlay([true, true, null, false, false])
if (lightTree.props['data-theme'] !== 'light' || lightTree.props.style.background !== '#ffffff' || lightTree.props.style.color !== '#1a1a1a' || lightTree.props.children[0].props.style.background !== '#f5f5f5') {
  console.error('CLIENT_FAIL: light theme wrong', JSON.stringify(lightTree.props.style)); process.exit(1)
}
// Hidden state: pill with explicit reopen label, themed and clickable.
let pillTree = renderOverlay([false, false, null, false, true])
if (pillTree.type !== 'button' || pillTree.props['data-dsh-local-desktop'] !== 'pill' || pillTree.props.style.pointerEvents !== 'auto') {
  console.error('CLIENT_FAIL: reopen pill missing'); process.exit(1)
}
if (pillTree.props.children[1] !== '打开虚拟桌面' || pillTree.props.style.background !== '#1b1b1b') {
  console.error('CLIENT_FAIL: reopen pill label/theme wrong', JSON.stringify(pillTree.props.children)); process.exit(1)
}
let pillLight = renderOverlay([false, false, null, false, false])
if (pillLight.props['data-theme'] !== 'light' || pillLight.props.style.background !== '#ffffff' || pillLight.props.style.color !== '#1a1a1a') {
  console.error('CLIENT_FAIL: light pill wrong'); process.exit(1)
}
sent.length = 0
pillTree = renderOverlay([false, false, null, false, true])
pillTree.props.onClick()
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/open' && x.method === 'POST') || states[0] !== true) {
  console.error('CLIENT_FAIL: reopen pill click failed', JSON.stringify({ sent, visible: states[0] })); process.exit(1)
}
// Hidden pill can be dragged to a custom position; double-click resets it.
pillTree = renderOverlay([false, false, null, false, true])
refs[9].current = { getBoundingClientRect: () => ({ left: 1250, top: 845, width: 120, height: 30 }) }
let pillCapture = false
let pillRelease = false
const pillEvt = (x, y) => ({
  pointerType: 'mouse', button: 0, pointerId: 5, clientX: x, clientY: y,
  currentTarget: { setPointerCapture() { pillCapture = true }, releasePointerCapture() { pillRelease = true } },
})
pillTree.props.onPointerDown(pillEvt(1300, 850))
pillTree.props.onPointerMove(pillEvt(250, 105))
if (!pillCapture || !states[6] || states[6].left !== 200 || states[6].top !== 100) {
  console.error('CLIENT_FAIL: pill drag position wrong', JSON.stringify({ capture: pillCapture, pos: states[6] })); process.exit(1)
}
pillTree.props.onPointerUp(pillEvt(250, 105))
if (!pillRelease) { console.error('CLIENT_FAIL: pill drag did not release pointer'); process.exit(1) }
const movedPillPos = states[6]
pillTree = renderOverlay([false, false, null, false, true, { mode: 'standard', fps: 30, externalPath: '', stats: null, fpsChoices: [24, 30, 60, 120, 255], cdpPort: 9222, cdp: null }, movedPillPos])
if (pillTree.props.style.left !== '200px' || pillTree.props.style.top !== '100px' || pillTree.props.style.right !== 'auto') {
  console.error('CLIENT_FAIL: pill custom position not rendered', JSON.stringify(pillTree.props.style)); process.exit(1)
}
pillTree.props.onDoubleClick()
if (states[6] !== null) { console.error('CLIENT_FAIL: pill double-click did not reset'); process.exit(1) }
// Mode toolbar: standard / highfps (24..255 Hz) / external frame source.
const toolbar = tree.props.children[1]
if (!toolbar || toolbar.props['data-dsh-local-desktop'] !== 'toolbar') {
  console.error('CLIENT_FAIL: mode toolbar missing'); process.exit(1)
}
const modeSelect = toolbar.props.children.find((c) => c && c.props && c.props['data-role'] === 'mode')
if (!modeSelect || !modeSelect.props.children.some((o) => o.props.value === 'highfps') || !modeSelect.props.children.some((o) => o.props.value === 'external') || !modeSelect.props.children.some((o) => o.props.value === 'cdp')) {
  console.error('CLIENT_FAIL: mode select options missing'); process.exit(1)
}
sent.length = 0
modeSelect.props.onChange({ target: { value: 'highfps' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.method === 'POST' && x.body && x.body.mode === 'highfps')) {
  console.error('CLIENT_FAIL: mode change not posted', JSON.stringify(sent)); process.exit(1)
}
sent.length = 0
modeSelect.props.onChange({ target: { value: 'cdp' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.mode === 'cdp' && x.body.fps >= 60)) {
  console.error('CLIENT_FAIL: cdp mode should request >= 60Hz', JSON.stringify(sent)); process.exit(1)
}
let fastTree = renderOverlay([true, true, null, false, true, { mode: 'highfps', fps: 60, externalPath: '', stats: { fps: 18.2, width: 1440, height: 810 }, fpsChoices: [24, 30, 60, 120, 255] }])
let fastBar = fastTree.props.children[1]
const fpsSelect = fastBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'fps')
if (!fpsSelect || JSON.stringify(fpsSelect.props.children.map((o) => o.props.value)) !== JSON.stringify(['24', '30', '60', '120', '255']) || fpsSelect.props.value !== '60') {
  console.error('CLIENT_FAIL: fps choices wrong'); process.exit(1)
}
const statFast = fastBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'stat')
if (!statFast || statFast.props.children !== '实测 18.2 fps') {
  console.error('CLIENT_FAIL: fast fps stat wrong'); process.exit(1)
}
sent.length = 0
fpsSelect.props.onChange({ target: { value: '255' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.fps === 255)) {
  console.error('CLIENT_FAIL: fps change not posted', JSON.stringify(sent)); process.exit(1)
}
let extTree = renderOverlay([true, false, null, false, true, { mode: 'external', fps: 30, externalPath: 'G:\\deepseek\\frame.png', stats: null, fpsChoices: [24, 30, 60, 120, 255] }])
let extBar = extTree.props.children[1]
const extInput = extBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'externalPath')
if (!extInput || extInput.props.defaultValue !== 'G:\\deepseek\\frame.png') {
  console.error('CLIENT_FAIL: external path input missing'); process.exit(1)
}
const extBody = extTree.props.children[2]
if (extBody.props.children[1].props.style.pointerEvents !== 'none' || extBody.props.children[2].props.children !== '等待外部帧源…') {
  console.error('CLIENT_FAIL: external mode should be read-only with placeholder'); process.exit(1)
}
sent.length = 0
extInput.props.onBlur({ target: { value: 'G:\\deepseek\\render.png' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.externalPath === 'G:\\deepseek\\render.png')) {
  console.error('CLIENT_FAIL: external path change not posted', JSON.stringify(sent)); process.exit(1)
}
let cdpTree = renderOverlay([true, false, null, false, true, { mode: 'cdp', fps: 60, externalPath: '', stats: { fps: 59.4, width: 1280, height: 613 }, fpsChoices: [24, 30, 60, 120, 255], cdpPort: 9222, cdp: { connected: true, status: 'connected' } }])
let cdpBar = cdpTree.props.children[1]
const cdpPortInput = cdpBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'cdpPort')
if (!cdpPortInput || cdpPortInput.props.defaultValue !== '9222') {
  console.error('CLIENT_FAIL: cdp port input missing'); process.exit(1)
}
const cdpStat = cdpBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'stat')
if (!cdpStat || cdpStat.props.children !== '实测 59.4 fps') {
  console.error('CLIENT_FAIL: cdp fps stat wrong'); process.exit(1)
}
const resSelect = cdpBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'resolution')
if (!resSelect || resSelect.props.value !== '960x540' || !resSelect.props.children.some((o) => o.props.value === '1280x720')) {
  console.error('CLIENT_FAIL: cdp resolution select missing', JSON.stringify(resSelect && resSelect.props)); process.exit(1)
}
sent.length = 0
resSelect.props.onChange({ target: { value: '1280x720' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.cdpWidth === 1280 && x.body.cdpHeight === 720)) {
  console.error('CLIENT_FAIL: cdp resolution change not posted', JSON.stringify(sent)); process.exit(1)
}
const qualitySelect = cdpBar.props.children.find((c) => c && c.props && c.props['data-role'] === 'quality')
if (!qualitySelect || qualitySelect.props.value !== '60') {
  console.error('CLIENT_FAIL: cdp quality select missing'); process.exit(1)
}
sent.length = 0
qualitySelect.props.onChange({ target: { value: '40' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.cdpQuality === 40)) {
  console.error('CLIENT_FAIL: cdp quality change not posted', JSON.stringify(sent)); process.exit(1)
}
const cdpBody = cdpTree.props.children[2]
if (cdpBody.props.children[1].props.style.pointerEvents === 'none') {
  console.error('CLIENT_FAIL: cdp mode should keep interactive overlay'); process.exit(1)
}
sent.length = 0
cdpPortInput.props.onBlur({ target: { value: '9333' } })
await tick()
if (!sent.some((x) => x.url === '/dsh-local-desktop/config' && x.body && x.body.cdpPort === 9333)) {
  console.error('CLIENT_FAIL: cdp port change not posted', JSON.stringify(sent)); process.exit(1)
}
// Restore expanded dark card for drag + input tests.
tree = renderOverlay([true, true, null, false, true])
// refs[1] is cardRef inside the component.
refs[1].current = {
  getBoundingClientRect: () => ({ left: 1000, top: 700, width: 420, height: 280 }),
  offsetWidth: 420,
  offsetHeight: 280,
}
const header = tree.props.children[0]
if (typeof header.props.onPointerDown !== 'function' || typeof header.props.onPointerMove !== 'function' || typeof header.props.onPointerUp !== 'function') {
  console.error('CLIENT_FAIL: drag handlers missing'); process.exit(1)
}
let captured = false
let released = false
const evt = (x, y, onButton = false) => ({
  pointerType: 'mouse',
  button: 0,
  pointerId: 7,
  clientX: x,
  clientY: y,
  target: { closest: (sel) => (onButton && sel === 'button' ? {} : null) },
  currentTarget: { setPointerCapture() { captured = true }, releasePointerCapture() { released = true } },
  preventDefault() {},
})
header.props.onPointerDown(evt(500, 500))
if (!captured) { console.error('CLIENT_FAIL: pointer capture not set'); process.exit(1) }
// Dragging must move the card (1000,700) by pointer delta (-200,-150) => (800,550).
header.props.onPointerMove(evt(300, 350))
tree = renderOverlay([true, true, states[2], false, true])
if (!tree.props.style || tree.props.style.left !== '800px' || tree.props.style.top !== '550px') {
  console.error('CLIENT_FAIL: drag did not move card', JSON.stringify(tree.props.style)); process.exit(1)
}
// Clamp to viewport: pointer far to bottom-right keeps card inside 1400x900.
tree.props.children[0].props.onPointerMove(evt(5000, 5000))
tree = renderOverlay([true, true, states[2], false, true])
if (!tree.props.style || tree.props.style.left !== '980px' || tree.props.style.top !== '620px') {
  console.error('CLIENT_FAIL: drag clamp failed', JSON.stringify(tree.props.style)); process.exit(1)
}
tree.props.children[0].props.onPointerUp(evt(5000, 5000))
if (!released) { console.error('CLIENT_FAIL: pointer capture not released'); process.exit(1) }

// ---- Input forwarding tests ----
// img box 420x200 at (100,100), contain-fit of 1920x1080 => content 355.555x200 at x=132.22,y=100.
refs[0].current = {
  naturalWidth: 1920,
  naturalHeight: 1080,
  getBoundingClientRect: () => ({ left: 100, top: 100, width: 420, height: 200 }),
}
let inputFocused = false
refs[3].current = { focus() { inputFocused = true }, value: '' }
const body = tree.props.children[2]
const textarea = body.props.children[1]
if (!textarea || textarea.type !== 'textarea') { console.error('CLIENT_FAIL: interactive textarea overlay missing'); process.exit(1) }
if (body.props.children[0].props.style.pointerEvents !== 'none') { console.error('CLIENT_FAIL: image should not block overlay'); process.exit(1) }
const ptr = (button, id, x, y) => ({
  pointerType: 'mouse', button, pointerId: id, clientX: x, clientY: y,
  currentTarget: { setPointerCapture() {}, releasePointerCapture() {} },
  preventDefault() {},
})
sent.length = 0
// Center of content box: x=(132.22+177.78)=310, y=200 => (500,500).
textarea.props.onPointerDown(ptr(0, 11, 310, 200))
if (!inputFocused) { console.error('CLIENT_FAIL: clicking preview did not focus input layer'); process.exit(1) }
textarea.props.onPointerUp(ptr(0, 11, 310, 200))
await tick()
if (sent.length !== 1 || sent[0].url !== '/dsh-local-desktop/input') { console.error('CLIENT_FAIL: click not forwarded', JSON.stringify(sent)); process.exit(1) }
if (sent[0].body.action !== 'click' || sent[0].body.x !== 500 || sent[0].body.y !== 500 || sent[0].body.button !== 'left') {
  console.error('CLIENT_FAIL: click coords wrong', JSON.stringify(sent[0].body)); process.exit(1)
}
// Drag > 5px sends drag with normalized start/end.
sent.length = 0
textarea.props.onPointerDown(ptr(0, 12, 200, 150))
textarea.props.onPointerMove(ptr(0, 12, 400, 250))
textarea.props.onPointerUp(ptr(0, 12, 400, 250))
await tick()
if (sent.length !== 1 || !sent[0].body || sent[0].body.action !== 'drag') { console.error('CLIENT_FAIL: drag not forwarded', JSON.stringify(sent)); process.exit(1) }
if (!(sent[0].body.fromX < sent[0].body.toX) || !(sent[0].body.fromY < sent[0].body.toY)) {
  console.error('CLIENT_FAIL: drag coords wrong', JSON.stringify(sent[0].body)); process.exit(1)
}
// Right-click via contextmenu.
sent.length = 0
textarea.props.onContextMenu({ clientX: 310, clientY: 200, preventDefault() {} })
await tick()
if (sent.length !== 1 || sent[0].body.action !== 'click' || sent[0].body.button !== 'right') { console.error('CLIENT_FAIL: right click not forwarded', JSON.stringify(sent)); process.exit(1) }
// Letterbox outside content => ignored.
sent.length = 0
textarea.props.onPointerDown(ptr(0, 13, 105, 105))
textarea.props.onPointerUp(ptr(0, 13, 105, 105))
await tick()
if (sent.length !== 0) { console.error('CLIENT_FAIL: letterbox click should be ignored', JSON.stringify(sent)); process.exit(1) }

// Keyboard: Backspace / Enter / Ctrl+A / Ctrl+C / Ctrl+V; printable chars handled via onChange.
sent.length = 0
const keyEvt = (key, mods = {}) => ({
  key, keyCode: 0, nativeEvent: {},
  ctrlKey: !!mods.ctrl, altKey: !!mods.alt, metaKey: !!mods.meta, shiftKey: !!mods.shift,
  preventDefault() { this.defaultPrevented = true },
})
textarea.props.onKeyDown(keyEvt('Backspace'))
textarea.props.onKeyDown(keyEvt('Enter'))
textarea.props.onKeyDown(keyEvt('a', { ctrl: true }))
textarea.props.onKeyDown(keyEvt('c', { ctrl: true }))
textarea.props.onKeyDown(keyEvt('v', { ctrl: true }))
textarea.props.onKeyDown(keyEvt('Tab', { shift: true }))
await tick()
const keysSent = sent.map((x) => x.body.keys)
if (JSON.stringify(keysSent) !== JSON.stringify(['backspace', 'enter', 'ctrl+a', 'ctrl+c', 'ctrl+v', 'shift+tab'])) {
  console.error('CLIENT_FAIL: key forwarding wrong', JSON.stringify(keysSent)); process.exit(1)
}
sent.length = 0
// Plain printable keydown should let textarea input handle it (no direct key send).
const plainA = keyEvt('a')
textarea.props.onKeyDown(plainA)
if (sent.length !== 0 || plainA.defaultPrevented) { console.error('CLIENT_FAIL: printable keydown should not be intercepted'); process.exit(1) }
// onChange sends type and clears the capture layer.
const te = { target: { value: '你好 v0.5' } }
textarea.props.onChange(te)
await tick()
if (te.target.value !== '' || sent.length !== 1 || sent[0].body.action !== 'type' || sent[0].body.text !== '你好 v0.5') {
  console.error('CLIENT_FAIL: type forwarding wrong', JSON.stringify({ sent, value: te.target.value })); process.exit(1)
}
// Rapid typing while one request is in flight: sequential order + adjacent text merged.
sent.length = 0
defer = {}
textarea.props.onPointerDown(ptr(0, 21, 310, 200))
textarea.props.onPointerUp(ptr(0, 21, 310, 200))
if (sent.length !== 1 || sent[0].body.action !== 'click' || !defer || typeof defer.release !== 'function') {
  console.error('CLIENT_FAIL: deferred in-flight click missing', JSON.stringify(sent)); process.exit(1)
}
const te1 = { target: { value: 'a' } }
const te2 = { target: { value: 'b' } }
textarea.props.onChange(te1)
textarea.props.onChange(te2)
textarea.props.onKeyDown(keyEvt('Enter'))
if (sent.length !== 1) { console.error('CLIENT_FAIL: requests not serialized', JSON.stringify(sent)); process.exit(1) }
defer.release()
await tick()
await tick()
if (sent.length !== 3 || sent[1].body.action !== 'type' || sent[1].body.text !== 'ab' || sent[2].body.action !== 'key' || sent[2].body.keys !== 'enter') {
  console.error('CLIENT_FAIL: merged/serialized input wrong', JSON.stringify(sent)); process.exit(1)
}
// IME composition: intermediate changes are not sent; compositionend sends committed text.
sent.length = 0
textarea.props.onCompositionStart()
const ce = { target: { value: 'zhongwen' } }
textarea.props.onChange(ce)
if (sent.length !== 0 || ce.target.value !== 'zhongwen') { console.error('CLIENT_FAIL: composition intermediate leaked'); process.exit(1) }
const cend = { target: { value: 'zhongwen' }, data: '中文' }
textarea.props.onCompositionEnd(cend)
await tick()
if (cend.target.value !== '' || sent.length !== 1 || sent[0].body.action !== 'type' || sent[0].body.text !== '中文') {
  console.error('CLIENT_FAIL: compositionend forwarding wrong', JSON.stringify(sent)); process.exit(1)
}
// Wheel event uses refs[7] (wheelHandlerRef) set during render; queued 100ms then sent as scroll.
sent.length = 0
const wheelEvt = { deltaY: 100, clientX: 310, clientY: 200, preventDefault() { this.defaultPrevented = true } }
refs[7].current(wheelEvt)
if (!wheelEvt.defaultPrevented) { console.error('CLIENT_FAIL: wheel did not preventDefault'); process.exit(1) }
if (refs[6].current.delta !== -1) { console.error('CLIENT_FAIL: wheel delta wrong', JSON.stringify(refs[6].current)); process.exit(1) }
await new Promise((r) => setTimeout(r, 160))
if (sent.length !== 1 || sent[0].body.action !== 'scroll' || sent[0].body.delta !== -1 || sent[0].body.x !== 500) {
  console.error('CLIENT_FAIL: scroll not forwarded', JSON.stringify(sent)); process.exit(1)
}
console.log('CLIENT_OK', JSON.stringify(regs))
