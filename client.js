/**
 * dsh-local-desktop — client half.
 * 1) settings.section "独立桌面": embeds the host-served status panel.
 * 2) shell.overlay: a small draggable + resizable floating live preview of the
 *    hidden background desktop (PrintWindow frames from /dsh-local-desktop/live.png),
 *    like a picture-in-picture window inside DSH; never goes fullscreen and
 *    never switches the user's desktop.
 *    The preview is also interactive: clicking/dragging/scrolling/typing inside
 *    it forwards normalized background input to the host (/dsh-local-desktop/input)
 *    so the user can operate the hidden desktop directly from the mini window.
 */
window.__ModuleLoader__.load({
  id: 'dsh-local-desktop',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const inject = ['slots']
    const API = '/dsh-local-desktop'

    function DesktopPanel() {
      return h('iframe', {
        src: '/dsh-local-desktop?embed=1',
        title: '本机独立桌面',
        style: {
          width: '100%',
          height: '640px',
          maxHeight: 'calc(100vh - 180px)',
          border: '1px solid rgba(128,128,128,0.28)',
          borderRadius: '8px',
          background: 'transparent',
          display: 'block',
        },
      })
    }

    // Flat solid-color palettes; chosen from the OS color scheme
    // (prefers-color-scheme) and updated live when the system theme changes.
    const DARK_COLORS = {
      bg: '#1b1b1b',
      bar: '#1b1b1b',
      body: '#000000',
      text: '#ececec',
      muted: '#8b8b8b',
      border: '#333333',
      innerLine: '#2a2a2a',
      accent: '#4c8dff',
      close: '#b8b8b8',
      cardShadow: 'rgba(0,0,0,0.35)',
      pillShadow: 'rgba(0,0,0,0.30)',
    }

    const LIGHT_COLORS = {
      bg: '#ffffff',
      bar: '#f5f5f5',
      body: '#ececec',
      text: '#1a1a1a',
      muted: '#6e6e6e',
      border: '#d2d2d2',
      innerLine: '#e2e2e2',
      accent: '#2563eb',
      close: '#555555',
      cardShadow: 'rgba(0,0,0,0.18)',
      pillShadow: 'rgba(0,0,0,0.12)',
    }

    function systemDark() {
      try {
        return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? !!window.matchMedia('(prefers-color-scheme: dark)').matches
          : true
      } catch { return true }
    }

    function buildStyles(C, dark) {
      return {
        pill: {
          position: 'fixed',
          right: '22px',
          bottom: '22px',
          zIndex: 2147483000,
          height: '30px',
          padding: '0 12px',
          borderRadius: '6px',
          border: `1px solid ${C.border}`,
          background: C.bg,
          color: C.text,
          fontSize: '12px',
          lineHeight: '28px',
          display: 'flex',
          alignItems: 'center',
          gap: '7px',
          cursor: 'pointer',
          boxShadow: `0 4px 14px ${C.pillShadow}`,
          userSelect: 'none',
          pointerEvents: 'auto',
          colorScheme: dark ? 'dark' : 'light',
          fontFamily: '"Segoe UI","Microsoft YaHei",system-ui,sans-serif',
        },
        card: {
          position: 'fixed',
          right: '22px',
          bottom: '22px',
          zIndex: 2147483000,
          width: '420px',
          height: '280px',
          minWidth: '260px',
          minHeight: '190px',
          maxWidth: '82vw',
          maxHeight: '82vh',
          resize: 'both',
          overflow: 'hidden',
          borderRadius: '8px',
          border: `1px solid ${C.border}`,
          background: C.bg,
          color: C.text,
          boxShadow: `0 8px 28px ${C.cardShadow}`,
          display: 'flex',
          flexDirection: 'column',
          pointerEvents: 'auto',
          colorScheme: dark ? 'dark' : 'light',
          fontFamily: '"Segoe UI","Microsoft YaHei",system-ui,sans-serif',
        },
        header: {
          flex: '0 0 30px',
          height: '30px',
          padding: '0 6px 0 10px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          background: C.bar,
          borderBottom: `1px solid ${C.innerLine}`,
          cursor: 'move',
          userSelect: 'none',
          touchAction: 'none',
        },
        title: { fontSize: '12px', fontWeight: 500, whiteSpace: 'nowrap', color: C.text },
        hint: {
          fontSize: '10px', color: C.muted, whiteSpace: 'nowrap',
          overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0,
        },
        dot: {
          width: '6px', height: '6px', borderRadius: '50%',
          background: C.accent, flex: '0 0 auto',
        },
        close: {
          border: 'none', background: 'transparent', color: C.close, fontSize: '11px',
          lineHeight: '18px', padding: '2px 5px', borderRadius: '4px', cursor: 'pointer',
          flex: '0 0 auto',
        },
        body: {
          position: 'relative', flex: '1 1 auto', minHeight: 0,
          background: C.body, overflow: 'hidden',
        },
        img: {
          width: '100%', height: '100%', objectFit: 'contain', display: 'block',
          background: C.body, pointerEvents: 'none', userSelect: 'none',
        },
        // Transparent capture layer on top of the frame: keeps keyboard/IME focus
        // and receives pointer/wheel events for the hidden desktop.
        input: {
          position: 'absolute', inset: 0, width: '100%', height: '100%',
          margin: 0, padding: 0, border: 'none', outline: 'none', resize: 'none',
          display: 'block', background: 'transparent', color: 'transparent',
          caretColor: 'transparent', cursor: 'default', userSelect: 'none',
          touchAction: 'none', zIndex: 2, pointerEvents: 'auto',
        },
        placeholder: {
          position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: C.muted, fontSize: '12px', pointerEvents: 'none',
        },
      }
    }

    const SPECIAL_KEYS = {
      Enter: 'enter',
      Backspace: 'backspace',
      Tab: 'tab',
      Escape: 'esc',
      Delete: 'delete',
      ArrowUp: 'up',
      ArrowDown: 'down',
      ArrowLeft: 'left',
      ArrowRight: 'right',
      Home: 'home',
      End: 'end',
      PageUp: 'pageup',
      PageDown: 'pagedown',
      Insert: 'insert',
      ' ': 'space',
    }

    function DesktopPreviewOverlay() {
      const [visible, setVisible] = React.useState(false)
      const [ready, setReady] = React.useState(false)
      const [pos, setPos] = React.useState(null) // null = anchored bottom-right; {left, top} after dragging
      const [focused, setFocused] = React.useState(false)
      const [dark, setDark] = React.useState(systemDark())
      const imgRef = React.useRef(null)
      const cardRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const inputRef = React.useRef(null)
      const pointerRef = React.useRef(null)
      const composingRef = React.useRef(false)
      const wheelRef = React.useRef({ timer: null, delta: 0, pos: null })
      const wheelHandlerRef = React.useRef(null)
      const ioRef = React.useRef({ queue: [], pumping: false })
      const hasPos = pos !== null

      // Keep a dragged card inside the viewport when the DSH window resizes.
      React.useEffect(() => {
        if (!hasPos) return undefined
        const clamp = () => {
          const el = cardRef.current
          const w = el ? el.offsetWidth : 420
          const h = el ? el.offsetHeight : 280
          setPos((p) => {
            if (!p) return p
            const left = Math.min(Math.max(0, p.left), Math.max(0, window.innerWidth - w))
            const top = Math.min(Math.max(0, p.top), Math.max(0, window.innerHeight - h))
            return { left, top }
          })
        }
        window.addEventListener('resize', clamp)
        return () => window.removeEventListener('resize', clamp)
      }, [hasPos])

      // Follow the OS color scheme (light/dark) and react when it changes.
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
        const mq = window.matchMedia('(prefers-color-scheme: dark)')
        const apply = () => setDark(!!mq.matches)
        apply()
        if (typeof mq.addEventListener === 'function') {
          mq.addEventListener('change', apply)
          return () => mq.removeEventListener('change', apply)
        }
        if (typeof mq.addListener === 'function') {
          mq.addListener(apply)
          return () => mq.removeListener(apply)
        }
        return undefined
      }, [])

      const startDrag = (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return
        if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return
        const el = cardRef.current
        if (!el) return
        const r = el.getBoundingClientRect()
        dragRef.current = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height }
        setPos({ left: r.left, top: r.top })
        try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
        e.preventDefault()
      }

      const moveDrag = (e) => {
        const d = dragRef.current
        if (!d) return
        const el = cardRef.current
        const w = el ? el.offsetWidth : d.w
        const h = el ? el.offsetHeight : d.h
        const maxLeft = Math.max(0, window.innerWidth - w)
        const maxTop = Math.max(0, window.innerHeight - h)
        const left = Math.min(maxLeft, Math.max(0, e.clientX - d.dx))
        const top = Math.min(maxTop, Math.max(0, e.clientY - d.dy))
        setPos({ left, top })
      }

      const endDrag = (e) => {
        if (!dragRef.current) return
        dragRef.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
      }

      // Poll light status: show/hide the floating card when the agent activates
      // or hides the background desktop preview.
      React.useEffect(() => {
        let alive = true
        const poll = async () => {
          try {
            const r = await fetch(API + '/status?light=1', { cache: 'no-store' })
            if (!r.ok) return
            const j = await r.json()
            if (!alive || !j) return
            setVisible(!!(j.previewVisible || j.sticky))
          } catch { /* ignore */ }
        }
        poll()
        const timer = setInterval(poll, 1200)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      // Stream live frames as blobs to avoid flicker / blank frames while
      // keeping cache disabled.
      React.useEffect(() => {
        if (!visible) return undefined
        let stopped = false
        let timer = null
        let lastUrl = null
        const tick = async () => {
          try {
            const r = await fetch(API + '/live.png?t=' + Date.now(), { cache: 'no-store' })
            if (r.ok) {
              const blob = await r.blob()
              if (stopped) return
              const url = URL.createObjectURL(blob)
              if (imgRef.current) imgRef.current.src = url
              if (lastUrl) URL.revokeObjectURL(lastUrl)
              lastUrl = url
              setReady(true)
            }
          } catch { /* ignore */ }
          if (!stopped) timer = setTimeout(tick, 450)
        }
        tick()
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
          if (lastUrl) URL.revokeObjectURL(lastUrl)
        }
      }, [visible])

      // Wheel must be a non-passive native listener so preventDefault works and
      // the DSH page behind the preview does not scroll.
      wheelHandlerRef.current = (e) => {
        e.preventDefault()
        const p = normPoint(e.clientX, e.clientY)
        if (!p || !e.deltaY) return
        const w = wheelRef.current
        const step = e.deltaY > 0 ? -1 : 1
        const mult = Math.min(3, Math.max(1, Math.round(Math.abs(e.deltaY) / 100)))
        w.delta = Math.max(-20, Math.min(20, w.delta + step * mult))
        w.pos = p
        if (!w.timer) {
          w.timer = setTimeout(() => {
            w.timer = null
            const delta = w.delta
            const pp = w.pos
            w.delta = 0
            w.pos = null
            if (delta && pp) sendInput({ action: 'scroll', x: pp.x, y: pp.y, delta })
          }, 100)
        }
      }
      React.useEffect(() => {
        if (!visible) return undefined
        const el = inputRef.current
        if (!el || typeof el.addEventListener !== 'function') return undefined
        const fn = (e) => { if (wheelHandlerRef.current) wheelHandlerRef.current(e) }
        el.addEventListener('wheel', fn, { passive: false })
        return () => el.removeEventListener('wheel', fn)
      }, [visible])

      const open = async () => {
        try { await fetch(API + '/open', { method: 'POST' }) } catch { /* ignore */ }
        setVisible(true)
      }
      const hide = async () => {
        try { await fetch(API + '/leave', { method: 'POST' }) } catch { /* ignore */ }
        setVisible(false)
      }

      // Serialize input requests in order and merge adjacent pending text so
      // fast typing does not queue one helper spawn per character.
      function sendInput(payload) {
        if (!payload) return
        const io = ioRef.current
        if (!io) return
        const q = io.queue
        if (payload.action === 'type' && q.length) {
          const last = q[q.length - 1]
          if (last && last.action === 'type' && last.text.length + payload.text.length <= 4000) {
            last.text += payload.text
            return
          }
        }
        q.push(payload)
        if (io.pumping) return
        io.pumping = true
        const step = () => {
          const next = io.queue.shift()
          if (!next) { io.pumping = false; return }
          let p = null
          try {
            if (typeof fetch === 'function') {
              p = fetch(API + '/input', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(next),
                cache: 'no-store',
              }).catch(() => {})
            }
          } catch { p = null }
          if (p && typeof p.then === 'function') p.then(step, step)
          else step()
        }
        step()
      }

      // Map a client point inside the contain-fitted <img> to 0-1000 normalized
      // desktop coordinates; returns null for the letterbox margins (unless
      // clamp=true, used while dragging so releasing outside still maps to an edge).
      function normPoint(clientX, clientY, clamp) {
        const img = imgRef.current
        if (!img || !ready || typeof img.getBoundingClientRect !== 'function') return null
        const r = img.getBoundingClientRect()
        if (!r || r.width <= 0 || r.height <= 0) return null
        const iw = img.naturalWidth || 1920
        const ih = img.naturalHeight || 1080
        const scale = Math.min(r.width / iw, r.height / ih)
        const dw = iw * scale
        const dh = ih * scale
        const ox = r.left + (r.width - dw) / 2
        const oy = r.top + (r.height - dh) / 2
        if (!clamp && (clientX < ox || clientX > ox + dw || clientY < oy || clientY > oy + dh)) return null
        const px = Math.max(ox, Math.min(ox + dw, clientX))
        const py = Math.max(oy, Math.min(oy + dh, clientY))
        const x = Math.max(0, Math.min(1000, Math.round(((px - ox) / dw) * 1000)))
        const y = Math.max(0, Math.min(1000, Math.round(((py - oy) / dh) * 1000)))
        return { x, y }
      }

      function focusInput() {
        const el = inputRef.current
        if (!el) return
        try { el.focus({ preventScroll: true }) } catch { try { el.focus() } catch { /* ignore */ } }
      }

      const onPointerDown = (e) => {
        focusInput()
        if (e.pointerType === 'mouse' && e.button === 2) return
        if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return
        const p = normPoint(e.clientX, e.clientY)
        if (!p) return
        pointerRef.current = {
          id: e.pointerId, sx: e.clientX, sy: e.clientY,
          from: p, moved: false, button: e.button === 1 ? 'middle' : 'left',
        }
        try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
        e.preventDefault()
      }

      const onPointerMove = (e) => {
        const st = pointerRef.current
        if (!st || st.id !== e.pointerId) return
        if (!st.moved && Math.hypot(e.clientX - st.sx, e.clientY - st.sy) > 5) st.moved = true
      }

      const onPointerUp = (e) => {
        const st = pointerRef.current
        if (!st || st.id !== e.pointerId) return
        pointerRef.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
        const to = normPoint(e.clientX, e.clientY, true) || st.from
        const dist = Math.hypot(e.clientX - st.sx, e.clientY - st.sy)
        if (st.button === 'left' && (st.moved || dist > 5)) {
          if (to.x !== st.from.x || to.y !== st.from.y) {
            sendInput({
              action: 'drag', fromX: st.from.x, fromY: st.from.y, toX: to.x, toY: to.y,
              durationMs: Math.min(900, Math.max(150, Math.round(dist * 2))),
            })
          }
        } else {
          sendInput({ action: 'click', x: st.from.x, y: st.from.y, button: st.button })
        }
        e.preventDefault()
      }

      const onPointerCancel = (e) => {
        const st = pointerRef.current
        if (st && st.id === e.pointerId) pointerRef.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
      }

      const onContextMenu = (e) => {
        e.preventDefault()
        focusInput()
        const p = normPoint(e.clientX, e.clientY)
        if (p) sendInput({ action: 'click', x: p.x, y: p.y, button: 'right' })
      }

      const onKeyDown = (e) => {
        const native = e.nativeEvent || e
        if (native.isComposing || e.keyCode === 229) return
        const key = e.key || ''
        const special = SPECIAL_KEYS[key] || (/^F\d{1,24}$/.test(key) ? key.toLowerCase() : '')
        const hasMod = e.ctrlKey || e.altKey || e.metaKey
        if (!hasMod) {
          if (special) {
            e.preventDefault()
            const keys = e.shiftKey && special !== 'space' ? 'shift+' + special : special
            sendInput({ action: 'key', keys })
          }
          return
        }
        e.preventDefault()
        let base = special
        if (!base && key.length === 1) base = key.toLowerCase()
        if (!base) return
        const parts = []
        if (e.ctrlKey || e.metaKey) parts.push('ctrl')
        if (e.altKey) parts.push('alt')
        if (e.shiftKey) parts.push('shift')
        parts.push(base)
        sendInput({ action: 'key', keys: parts.join('+') })
      }

      const onTextChange = (e) => {
        const el = e.target
        if (composingRef.current) return
        const text = el && typeof el.value === 'string' ? el.value : ''
        if (text) {
          sendInput({ action: 'type', text })
          if (el) el.value = ''
        }
      }

      const onCompositionStart = () => { composingRef.current = true }
      const onCompositionEnd = (e) => {
        composingRef.current = false
        const el = e.target
        const text = (e.data != null && e.data !== '') ? e.data : (el && typeof el.value === 'string' ? el.value : '')
        if (text) sendInput({ action: 'type', text })
        if (el) el.value = ''
      }

      const C = dark ? DARK_COLORS : LIGHT_COLORS
      const S = buildStyles(C, dark)

      if (!visible) {
        return h('button', {
          type: 'button',
          title: '打开虚拟桌面小窗（后台运行，不切屏）',
          onClick: open,
          style: S.pill,
          'data-dsh-local-desktop': 'pill',
          'data-theme': dark ? 'dark' : 'light',
        }, h('span', { style: S.dot }), '打开虚拟桌面')
      }

      const cardStyleNow = pos
        ? { ...S.card, right: 'auto', bottom: 'auto', left: `${pos.left}px`, top: `${pos.top}px` }
        : S.card
      const bodyStyleNow = focused
        ? { ...S.body, boxShadow: `inset 0 0 0 1px ${C.accent}` }
        : S.body
      return h('div', {
        ref: cardRef,
        style: cardStyleNow,
        'data-dsh-local-desktop': 'preview',
        'data-theme': dark ? 'dark' : 'light',
      },
        h('div', {
          style: S.header,
          title: '按住标题栏拖动小窗；拖右下角缩放',
          onPointerDown: startDrag,
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
            h('span', { style: S.dot }),
            h('span', { style: S.title }, '虚拟桌面'),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 } },
            h('span', { style: S.hint, title: '点击画面可直接操控虚拟桌面；拖标题栏移动，拖右下角缩放' }, '拖标题移动 · 点击画面操控'),
            h('button', {
              type: 'button', onClick: hide,
              title: '隐藏小窗（可点右下角“打开虚拟桌面”重新打开）',
              style: S.close,
            }, '隐藏'),
          ),
        ),
        h('div', { style: bodyStyleNow },
          h('img', {
            ref: imgRef,
            alt: '虚拟桌面实时预览',
            draggable: false,
            style: { ...S.img, opacity: ready ? 1 : 0 },
          }),
          h('textarea', {
            ref: inputRef,
            'aria-label': '虚拟桌面操控区',
            spellCheck: false,
            autoCapitalize: 'off',
            autoCorrect: 'off',
            autoComplete: 'off',
            tabIndex: 0,
            style: S.input,
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel,
            onContextMenu,
            onKeyDown,
            onChange: onTextChange,
            onCompositionStart,
            onCompositionEnd,
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
          }),
          ready ? null : h('div', { style: S.placeholder }, '正在连接…'),
        ),
      )
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('settings.section', () => slots.register(
        { name: 'settings.section', id: 'dsh-local-desktop', order: 40, label: '独立桌面' },
        () => h(DesktopPanel),
      ))
      slots.inject('shell.overlay', () => slots.register(
        { name: 'shell.overlay', id: 'dsh-local-desktop-preview', order: 900, label: '独立桌面预览' },
        () => h(DesktopPreviewOverlay),
      ))
    }

    exports.apply = apply
    exports.inject = inject
    exports.__test = { DesktopPanel, DesktopPreviewOverlay }
    return module.exports
  },
})