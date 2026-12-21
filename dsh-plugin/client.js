/**
 * Runs in the pages of DeepSeek Harness: the entry in the left sidebar, its page, and the settings on
 * the plugin's own page. What they show is dist/ui/studio.js of web-image-bridge, loaded on first use.
 */
window.__ModuleLoader__.load({
  id: 'dsh-web-image-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL = 'web-image-bridge'

    let ui = null
    const loadUi = () => (ui ??= fetchUi().catch((error) => {
      ui = null
      throw error
    }))
    /** Fetched before it is imported: a failure then comes with a reason. */
    async function fetchUi() {
      const res = await fetch('/web-image-bridge/ui/studio.js')
      if (!res.ok) {
        const { error } = await res.json().catch(() => ({}))
        throw new Error([error?.reason ?? `HTTP ${res.status}`, ...(error?.recovery ?? [])].join('\n'))
      }
      const url = URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' }))
      return import(url).finally(() => URL.revokeObjectURL(url))
    }

    function Mount({ show, style }) {
      const box = React.useRef(null)
      const [problem, setProblem] = React.useState('')
      const [attempt, setAttempt] = React.useState(0)
      React.useEffect(() => {
        let gone = false
        let close
        loadUi().then((m) => {
          if (!gone) close = show(m, box.current)
        }, (error) => !gone && setProblem(error.message))
        return () => {
          gone = true
          close?.()
        }
      }, [attempt])
      return h('div', { style },
        problem && h('div', { role: 'alert', style: { maxWidth: 520, margin: '15vh auto 0', padding: 24, whiteSpace: 'pre-line', lineHeight: 1.7, color: 'var(--dsw-alias-label-primary)' } },
          problem,
          h('div', { style: { marginTop: 16 } }, h('button', {
            type: 'button',
            style: { font: 'inherit', color: 'inherit', padding: '6px 14px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l4)', background: 'none', cursor: 'pointer' },
            onClick() {
              setProblem('')
              setAttempt(attempt + 1)
            },
          }, '重试'))),
        h('div', { ref: box, hidden: !!problem, style: { height: '100%' } }))
    }

    function StudioIcon({ size = 20 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M20.5 12.5V17a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3H12' }),
        h('path', { d: 'm4 16.5 4.2-4.2a1.6 1.6 0 0 1 2.2 0l6.6 7' }),
        h('path', { d: 'M18 2.5l1.1 2.9L22 6.5l-2.9 1.1L18 10.5l-1.1-2.9L14 6.5l2.9-1.1z' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const { slots } = ctx
        const Studio = () => h(Mount, { style: { height: '100%', overflow: 'hidden' }, show: (m, el) => m.mountStudio(el) })
        const Config = ({ view }) => view === 'summary' ? null : h(Mount, { show: (m, el) => m.mountSettings(el, () => ctx.get('layout')?.selectPanel(PANEL)) })
        slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL, order: 25, label: () => '生图工作室' }, StudioIcon))
        slots.inject('main', () => slots.register({ name: 'main', key: PANEL }, Studio))
        slots.inject('plugins.bundle.config', () => slots.register({ name: 'plugins.bundle.config', key: 'dsh-web-image-bridge' }, Config))
      },
    }
  },
})
