/**
 * dsh-audio-rail-macos — browser half: subscribes to the host's SSE spectrum
 * stream and makes the conversation turn-rail marks (the quick-jump anchors on
 * the right edge of the chat page) pulse with the music, like a spectrum
 * analyzer rotated 90°. Each mark owns one frequency band; bass sits at the
 * bottom.
 *
 * Host DOM contract (dsh-client-ui-chat TurnNavigator): buttons carrying a
 * class token ending in `_mark` live directly inside a container whose class
 * token ends in `_marks`, ordered by their `data-index`. The host draws each
 * anchor as a fixed 20px ::before bar whose STATE length is a scaleX factor
 * (.6 default, .4 unloaded, .9 preview, 1 active) on the transform, so this
 * plugin multiplies that state factor by the audio pulse instead of
 * overriding widths — host states keep their exact look between beats.
 *
 * Pure DOM effect: no slots, no services. Degrades to a no-op when the host
 * route is unreachable, the page has no turn rail, or the user prefers
 * reduced motion.
 *
 * DOM contract verified against dsh-client-ui-chat 0.1.6-alpha.6 (fixed-pitch
 * virtual rail, 20px bar, scaleX state factors). The rail is virtualized, so
 * marks are re-scanned instead of bound once.
 *
 * Client approach adapted from dsh-audio-rail (MIT, © Lingwuxin).
 */
window.__ModuleLoader__.load({
  id: 'dsh-audio-rail-macos',
  factory() {
    const SCALE_VAR = '--dsh-audio-rail-scale'
    const MANAGED_ATTR = 'data-dsh-audio-rail'
    const PRODUCT_CAP = 1.3 // 20px bar × 1.3 = 26px stays inside the 28px frame
    // The host spends 0.4–1.0 of scaleX on STATE (unloaded/default/preview/active),
    // which leaves the active mark only 0.3 of headroom under the 1.3 ceiling — it
    // visibly stops pulsing. So state is compressed into a narrow band and every
    // mark gets the same additive pulse on top; the colour still marks the active
    // turn, and all bars move by the same amount of pixels.
    const BASE_MIN = 0.45
    const BASE_MAX = 0.8
    const PULSE = 0.5
    const ATTACK = 0.5
    const RELEASE = 0.2
    // While no audio is playing the rail must be the host's own rail: exact
    // state lengths (.4/.6/.9/1.0) and the host's transitions. Keep the
    // "boosted" math only while a signal is actually arriving, and fall back
    // after a short silent grace so gaps between beats/tracks do not flicker.
    const SIGNAL_THRESHOLD = 0.01
    const IDLE_GRACE_MS = 600
    // Frames older than this were queued while the page/SSE reader was
    // suspended; their spectrum belongs to audio that has already stopped.
    const FRAME_MAX_AGE_MS = 300
    // Only touch marks we have adopted. A freshly mounted rail (session switch)
    // must keep the host's own state length until the next scan finds it —
    // otherwise every bar is forced to the .6 fallback and the active bar
    // visibly snaps short before flashing back to its real length.
    //
    // Specificity matters: the host's state rules are class + pseudo-element
    // (0,1,1) and DSH 0.3.0 can load its stylesheet after the plugin's, so a
    // plain [attr]::before rule loses the cascade even with the CSS variable
    // set (the inline variable updates but the computed transform stays at
    // the host value — the bars look frozen). button[attr]::before plus
    // !important guarantees the plugin owns transform while boosting.
    const CSS =
      'button[' + MANAGED_ATTR + ']::before{' +
      'transform:translateY(-50%) scaleX(var(--dsh-audio-rail-scale,.8)) !important;' +
      // transform-origin is deliberately not overridden: the host owns the
      // rail's anchoring (older builds anchor right, current builds left).
      // The host eases transform over .14s; at a 33ms frame rate that lag reads
      // as mush, so transform is left instant (rAF already smooths) while the
      // colour transitions the host owns keep running.
      'transition:background-color .14s !important;' +
      '}'

    /**
     * The host's state scaleX for one mark button, read from its classes, then
     * compressed into [BASE_MIN, BASE_MAX] so every state keeps room to pulse.
     */
    function stateBaseOf(className) {
      const tokens = typeof className === 'string' ? className.split(/\s+/) : []
      let state = 0.6
      for (const token of tokens) {
        if (token.endsWith('_markActive')) { state = 1.0; break }
        if (token.endsWith('_markPreview')) state = 0.9
        else if (token.endsWith('_markUnloaded')) state = 0.4
      }
      // Host states live in 0.4 .. 1.0; normalise that onto our narrow band.
      const level = Math.max(0, Math.min(1, (state - 0.4) / 0.6))
      return BASE_MIN + level * (BASE_MAX - BASE_MIN)
    }

    function stateBase(el) {
      return stateBaseOf(el.className)
    }

    /** Band value for the mark at `index` of `count`, bass at the bottom. */
    function bandTarget(count, index, bandList) {
      if (!bandList || bandList.length === 0 || count === 0) return 0
      return bandList[Math.floor(((count - 1 - index) / count) * bandList.length)] || 0
    }

    return {
      apply(ctx) {
        ctx.effect(() => {
          if (typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            return () => {}
          }

          let disposed = false
          const style = document.createElement('style')
          style.dataset.plugin = 'dsh-audio-rail-macos'
          style.textContent = CSS
          document.head.appendChild(style)

          /** @type {{el: HTMLElement, base: number, index: number, count: number, v: number, applied: number, className: string}[]} */
          let marks = []
          /** @type {number[] | null} */
          let bands = null
          let rafId = 0
          let lastSignalAt = 0
          let boosted = false

          const source = new EventSource('/audio-rail/events')
          source.addEventListener('frame', (event) => {
            try {
              const frame = JSON.parse(/** @type {MessageEvent} */(event).data)
              if (!frame || !Array.isArray(frame.bands)) return
              const capturedAt = typeof frame.capturedAt === 'number' ? frame.capturedAt : 0
              if (capturedAt > 0 && Date.now() - capturedAt > FRAME_MAX_AGE_MS) return
              const rms = typeof frame.rms === 'number' ? frame.rms : 0
              const active = rms > SIGNAL_THRESHOLD
              if (active) lastSignalAt = performance.now()
              // RMS is measured from samples since the previous frame. Band
              // values can outlive the audio when the tap stops sending
              // samples, so only a current RMS keeps the rail boosted and
              // stale bands are neutralised instead of driving the rail.
              bands = active ? frame.bands : frame.bands.map(() => 0)
            } catch { /* malformed push */ }
          })

          function refreshMarks() {
            /** @type {{el: HTMLElement, index: number, count: number}[]} */
            const found = []
            document.querySelectorAll('[class*="_marks"]').forEach((container) => {
              /** @type {HTMLElement[]} */
              const rail = []
              container.querySelectorAll('[class*="_mark"]').forEach((el) => {
                if (!(el instanceof HTMLElement)) return
                const tokens = typeof el.className === 'string' ? el.className.split(/\s+/) : []
                if (!tokens.some((name) => name.endsWith('_mark'))) return
                rail.push(el)
              })
              // The rail's own virtual index orders marks top -> bottom.
              rail.sort((a, b) => parseInt(a.dataset.index || '0', 10) - parseInt(b.dataset.index || '0', 10))
              rail.forEach((el, index) => found.push({ el, index, count: rail.length }))
            })
            const previous = new Map(marks.map((m) => [m.el, m]))
            const next = found.map(({ el, index, count }) => {
              const base = stateBase(el)
              const old = previous.get(el)
              if (old) { old.base = base; old.index = index; old.count = count; return old }
              // Adopt a new mark at the pulse it should have right now. Starting
              // at v = 0 made every bar short on a session switch and then snap
              // up over the next few frames.
              const v = boosted ? bandTarget(count, index, bands) : 0
              const record = { el, base, index, count, v, applied: -1, className: el.className }
              if (boosted) {
                const scale = Math.min(base + v * PULSE, PRODUCT_CAP)
                el.style.setProperty(SCALE_VAR, scale.toFixed(3))
                el.setAttribute(MANAGED_ATTR, '')
                record.applied = scale
              }
              return record
            })
            const live = new Set(next.map((m) => m.el))
            for (const m of marks) {
              if (live.has(m.el)) continue
              m.el.style.removeProperty(SCALE_VAR)
              m.el.removeAttribute(MANAGED_ATTR)
            }
            marks = next
            observeRail()
          }

          function setBoosted(active) {
            boosted = active
            for (const m of marks) {
              if (!active) {
                // Hand the bar back to the host: its own scaleX states and
                // transition take over exactly as if this plugin were absent.
                m.el.style.removeProperty(SCALE_VAR)
                m.el.removeAttribute(MANAGED_ATTR)
                m.applied = -1
                m.v = 0
                continue
              }
              const className = typeof m.el.className === 'string' ? m.el.className : ''
              m.className = className
              m.base = stateBaseOf(className)
              m.v = bandTarget(m.count, m.index, bands)
              const scale = Math.min(m.base + m.v * PULSE, PRODUCT_CAP)
              m.el.setAttribute(MANAGED_ATTR, '')
              m.el.style.setProperty(SCALE_VAR, scale.toFixed(3))
              m.applied = scale
            }
          }

          let scanTick = 0
          function tick() {
            if (disposed) return
            rafId = requestAnimationFrame(tick)
            const shouldBoost = lastSignalAt !== 0
              && performance.now() - lastSignalAt < IDLE_GRACE_MS
            if (shouldBoost !== boosted) setBoosted(shouldBoost)
            for (const m of marks) {
              // The host can toggle active/preview/unloaded classes without a
              // structural change; follow them live instead of waiting for the
              // debounced rescan (that lag was the short-then-long flash).
              const className = typeof m.el.className === 'string' ? m.el.className : ''
              if (className !== m.className) {
                m.className = className
                m.base = stateBaseOf(className)
              }
              if (!boosted) continue
              const target = bandTarget(m.count, m.index, bands)
              m.v += (target - m.v) * (target > m.v ? ATTACK : RELEASE)
              const scale = Math.min(m.base + m.v * PULSE, PRODUCT_CAP)
              if (Math.abs(scale - m.applied) > 0.004) {
                m.applied = scale
                m.el.style.setProperty(SCALE_VAR, scale.toFixed(3))
              }
            }
            // Switching sessions replaces the rail container; the observer
            // attached to the old one goes quiet with it. Poll lightly for a
            // replacement so the new rail is adopted quickly.
            if ((++scanTick & 7) === 0) {
              const container = document.querySelector('[class*="_marks"]')
              if (container !== railObserverTarget) refreshMarks()
            }
          }

          let refreshRaf = 0
          function scheduleRefresh() {
            if (disposed || refreshRaf !== 0) return
            refreshRaf = requestAnimationFrame(() => {
              refreshRaf = 0
              if (disposed) return
              refreshMarks()
            })
          }

          // Watch only the rail container, not <body>: streaming answers rewrite
          // the transcript every frame, and observing the whole subtree would
          // queue a callback (and a full re-scan) for every one of those edits.
          /** @type {MutationObserver | undefined} */
          let railObserver
          /** @type {Element | undefined} */
          let railObserverTarget

          function observeRail() {
            const container = document.querySelector('[class*="_marks"]')
            if (container === railObserverTarget) return
            railObserver?.disconnect()
            railObserverTarget = container ?? undefined
            if (container === null) {
              railObserver = undefined
              return
            }
            railObserver = new MutationObserver(scheduleRefresh)
            railObserver.observe(container, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ['class'],
            })
          }

          // A rail can appear after a slow first render; the 2 s backstop below
          // finds it, then observeRail() takes over the fine-grained watching.
          const backstop = window.setInterval(() => { observeRail(); refreshMarks() }, 2000)
          refreshMarks()
          rafId = requestAnimationFrame(tick)

          return () => {
            disposed = true
            cancelAnimationFrame(rafId)
            cancelAnimationFrame(refreshRaf)
            window.clearInterval(backstop)
            railObserver?.disconnect()
            source.close()
            for (const m of marks) {
              m.el.style.removeProperty(SCALE_VAR)
              m.el.removeAttribute(MANAGED_ATTR)
            }
            marks = []
            style.remove()
          }
        }, 'dsh-audio-rail-macos: turn-rail animation')
      },
    }
  },
})
