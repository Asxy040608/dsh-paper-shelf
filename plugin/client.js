/**
 * Client half of the paper-reader bundle.
 *
 * 1. `conversation.composer.dock`  -> 论文库按钮 + 桥接 inputActions（引用到草稿）
 * 2. `shell.overlay`               -> 论文库弹窗 + 划词浮层
 */
window.__ModuleLoader__.load({
  id: '@local/paper-reader',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React
    const h = React.createElement

    const MIN_LEN = 4
    const PANEL_W = 400
    const MAX_HEIGHT = 360
    const BRIDGE_KEY = '__dshPaperReaderBridge'
    const SERVICES_KEY = '__dshPaperReaderServices'
    const LAST_SESSION_KEY = '__dshPaperReaderLastSession'
    const OPEN_EVENT = 'dsh-paper-reader:open-library'
    const KEYFRAMES = '@keyframes dsw-pr-spin { to { transform: rotate(360deg) } }'

    const css = {
      root: { position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 2147483000, fontFamily: 'inherit' },
      chip: {
        position: 'fixed', pointerEvents: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8,
        padding: '5px 8px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-overlay, #ffffff)', color: 'var(--dsw-alias-label-primary, #1a1a1a)',
        boxShadow: '0 4px 16px rgba(0,0,0,.14)', fontSize: 12, lineHeight: '18px',
        userSelect: 'none',
      },
      chipBtn: {
        pointerEvents: 'auto', background: 'transparent', border: 'none', padding: '1px 4px',
        color: 'inherit', fontSize: 12, cursor: 'pointer', lineHeight: '18px',
      },
      sep: { width: 1, height: 12, background: 'var(--dsw-alias-border-l1)' },
      panel: {
        position: 'fixed', pointerEvents: 'auto', width: PANEL_W, maxWidth: 'calc(100vw - 24px)',
        borderRadius: 10, border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-overlay, #ffffff)', color: 'var(--dsw-alias-label-primary, #1a1a1a)',
        boxShadow: '0 10px 32px rgba(0,0,0,.18)', fontSize: 13, lineHeight: '20px',
        overflow: 'hidden', display: 'flex', flexDirection: 'column',
      },
      head: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)', fontSize: 12,
        color: 'var(--dsw-alias-label-secondary, #666)',
      },
      body: { padding: '10px 12px', overflowY: 'auto', maxHeight: MAX_HEIGHT, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      foot: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderTop: '1px solid var(--dsw-alias-border-l1)' },
      btn: {
        pointerEvents: 'auto', padding: '3px 9px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary, #1a1a1a)', fontSize: 12, cursor: 'pointer',
      },
      btnPrimary: {
        pointerEvents: 'auto', padding: '3px 9px', borderRadius: 6, border: '1px solid transparent',
        background: 'var(--dsw-alias-brand-primary, #247bbf)', color: '#fff', fontSize: 12, cursor: 'pointer',
      },
      err: { color: 'var(--dsw-alias-state-error-primary, #d33)' },
      muted: { color: 'var(--dsw-alias-label-secondary, #666)' },
      spinner: {
        display: 'inline-block', width: 10, height: 10,
        border: '2px solid var(--dsw-alias-border-l2)', borderTopColor: 'var(--dsw-alias-brand-primary, #247bbf)',
        borderRadius: '50%', animation: 'dsw-pr-spin 0.7s linear infinite',
      },
    }

    function clampX(left, width) {
      const max = Math.max(8, window.innerWidth - width - 8)
      return Math.min(Math.max(left, 8), max)
    }

    function pageOf(range) {
      try {
        let el = range.startContainer
        if (el && el.nodeType !== 1) el = el.parentElement
        const pageEl = el && el.closest && el.closest('[data-page-number], [data-page], .pdf-page')
        if (!pageEl) return null
        const raw = pageEl.getAttribute('data-page-number') || pageEl.getAttribute('data-page')
        const n = parseInt(raw, 10)
        return Number.isFinite(n) ? n : null
      } catch {
        return null
      }
    }

    function selectedText() {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
      const text = String(sel).replace(/\s+/g, ' ').trim()
      if (text.length < MIN_LEN) return null
      const node = sel.anchorNode
      const el = node && node.nodeType === 1 ? node : node && node.parentElement
      if (el && el.closest && el.closest('input, textarea, [contenteditable="true"]')) return null
      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) return null
      return { text, rect: { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width }, page: pageOf(range) }
    }

    function placeBelow(rect) {
      const below = rect.bottom + 8
      const above = rect.top - 8
      const useAbove = below + 80 > window.innerHeight && above > 80
      return {
        mode: useAbove ? 'above' : 'below',
        top: useAbove ? undefined : below,
        bottom: useAbove ? window.innerHeight - above : undefined,
      }
    }

    /**
     * `dsh-resource://file/session/<sid>/<path>`.
     *
     * The Host resolves a Session-scoped path against that Session's workspace
     * root, so a file INSIDE the workspace must travel as a relative path —
     * passing the absolute form makes the Host join it a second time.
     */
    function fileAddress(sessionId, cwd, path) {
      const enc = (s) => encodeURIComponent(s).replace(/%3A/gi, ':')
      let normalized = String(path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
      const root = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '')
      if (root) {
        const lowerRoot = root.toLowerCase()
        const lowerPath = normalized.toLowerCase()
        if (lowerPath === lowerRoot) {
          normalized = ''
        } else if (lowerPath.indexOf(lowerRoot + '/') === 0) {
          normalized = normalized.slice(root.length + 1)
        }
      }
      return 'dsh-resource://file/session/' + enc(sessionId) + '/'
        + normalized.split('/').map(enc).join('/')
    }

    /** Currently selected main panel id, when the layout controller exposes it. */
    function activePanelId() {
      const services = window[SERVICES_KEY] || {}
      try {
        const info = services.layout && services.layout.panelInfo
        if (info && typeof info.getSnapshot === 'function') {
          return info.getSnapshot().activePanelId || ''
        }
      } catch { /* ignore */ }
      return ''
    }

    /**
     * The session currently mounted on screen, read from the sidebar-right
     * observable. `undefined` means no Conversation occupies the centre column
     * (or its store has not been created yet) — the exact precondition
     * `openResource` needs.
     */
    function mountedSession() {
      const services = window[SERVICES_KEY] || {}
      const sidebarRight = services.sidebarRight
      if (!sidebarRight || !sidebarRight.mounted) return ''
      try {
        const m = sidebarRight.mounted
        const value = (typeof m.getSnapshot === 'function') ? m.getSnapshot() : m
        if (!value) return ''
        if (typeof value === 'string') return value
        if (typeof value === 'object') return value.sessionId || ''
        return ''
      } catch {
        return ''
      }
    }

    /** Workspace root of one Session, read from the Client sessions store. */
    function sessionCwd(sessionId) {
      const services = window[SERVICES_KEY] || {}
      const sessions = services.sessions
      if (!sessions || !sessionId) return ''
      try {
        const snapshot = sessions.list.getSnapshot()
        const info = snapshot && snapshot.byId ? snapshot.byId[sessionId] : null
        return (info && info.cwd) || ''
      } catch {
        return ''
      }
    }

    function formatSize(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n <= 0) return ''
      const mb = n / (1024 * 1024)
      return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'
    }

    function formatTime(ms) {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return ''
      const d = new Date(n)
      const pad = (v) => (v < 10 ? '0' + v : String(v))
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    /** Last known session survives panels unmounting (the composer bridge removes itself). */
    function rememberSession(sessionId) {
      if (sessionId) window[LAST_SESSION_KEY] = sessionId
    }
    function lastSession() {
      return (window[BRIDGE_KEY] || {}).sessionId || window[LAST_SESSION_KEY] || ''
    }

    // ---------------------------------------------------------------
    // Shared library data + open logic
    // ---------------------------------------------------------------
    function useLibrary() {
      const [phase, setPhase] = useState('loading')
      const [papers, setPapers] = useState([])
      const [groups, setGroups] = useState([])
      const [activeGroup, setActiveGroup] = useState('')
      const [creating, setCreating] = useState(false)
      const [newGroupName, setNewGroupName] = useState('')
      const [dir, setDir] = useState('')
      const [failure, setFailure] = useState(null)
      const [query, setQuery] = useState('')
      const [hovered, setHovered] = useState('')
      const [note, setNote] = useState(null)
      const [lastAddress, setLastAddress] = useState('')

      const load = useCallback(() => {
        setPhase('loading')
        setFailure(null)
        fetch('/paper-reader/library')
          .then((resp) => resp.json())
          .then((data) => {
            setPapers(data && Array.isArray(data.papers) ? data.papers : [])
            setGroups(data && Array.isArray(data.groups) ? data.groups : [])
            setDir((data && data.dir) || '')
            setFailure((data && data.error) || null)
            setPhase('ready')
          })
          .catch((e) => {
            setFailure(e && e.message ? e.message : String(e))
            setPhase('ready')
          })
      }, [])

      useEffect(() => { load() }, [load])

      const flash = useCallback((text, ms) => {
        setNote(text)
        // ms === 0 表示常驻（等结果回来再替换），其余按给定时长自动消失
        if (ms !== 0) window.setTimeout(() => setNote(null), ms || 2600)
      }, [])

      /** Ensure a session exists, reusing the last one instead of always creating. */
      const ensureSession = useCallback(async () => {
        const live = lastSession()
        if (live) return live
        const services = window[SERVICES_KEY] || {}
        if (!services.uiWorkspace || typeof services.uiWorkspace.startSession !== 'function') return ''
        services.uiWorkspace.startSession()
        for (let i = 0; i < 40; i += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 100))
          const id = lastSession()
          if (id) return id
        }
        return ''
      }, [])

      const open = useCallback(async (paper) => {
        const services = window[SERVICES_KEY] || {}
        const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))
        // 记住当前打开的论文，供划词引用时标注来源
        try {
          window.__dshPaperReaderCurrentPaper = {
            file: paper.file || '',
            group: paper.group || '',
            title: paper.title || '',
            author: paper.author || '',
            journal: paper.journal || '',
            year: paper.year || 0,
          }
        } catch { /* ignore */ }
        try {
          flash('正在打开…')
          const sidebarRight = services.sidebarRight
          if (!sidebarRight) { flash('预览服务尚未就绪，请再点一次'); return false }

          // The right column mounts its session seat lazily and `binding` only
          // exists while that seat is mounted, so:
          //   1. give the centre column back to the Conversation,
          //   2. expand the right column so its seat mounts,
          //   3. retry placing the resource until the seat is there.
          try {
            const panel = activePanelId()
            if (panel && panel !== 'conversation'
              && services.layout && typeof services.layout.selectPanel === 'function') {
              services.layout.selectPanel('conversation')
            }
          } catch { /* ignore */ }
          await wait(400)

          const expand = () => {
            try {
              if (services.layout && typeof services.layout.openRightbar === 'function') {
                services.layout.openRightbar(true, false)
              }
            } catch { /* ignore */ }
          }
          expand()
          await wait(300)

          const target = await ensureSession()
          if (!target) { flash('没能创建会话'); return false }

          // Wait until the framework reports this exact session mounted on
          // screen; only then does the right column have a store to write into.
          let mounted = mountedSession()
          for (let i = 0; i < 24 && mounted !== target; i += 1) {
            await wait(150)
            mounted = mountedSession()
          }

          const address = fileAddress(target, sessionCwd(target), paper.path)
          setLastAddress(address + '  ｜ mounted=' + (mounted || 'none'))
          let lastError = null
          for (let attempt = 0; attempt < 10; attempt += 1) {
            try {
              sidebarRight.openResource(address)
              return true
            } catch (e) {
              lastError = e
              const message = String((e && e.message) || e)
              if (message.indexOf('no session surface') < 0) throw e
              expand()
              await wait(300)
            }
          }
          throw lastError || new Error('无法打开预览')
        } catch (e) {
          flash('无法打开：' + (e && e.message ? e.message : e))
          return false
        }
      }, [ensureSession, flash])

      /** 把一篇论文移动到分组目录（'' 或 '__root__' 表示移回未分组） */
      const move = useCallback(async (paper, group) => {
        const target = group === '__root__' ? '' : group
        try {
          const resp = await fetch('/paper-reader/move', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ file: paper.file, group: target }),
          })
          const data = await resp.json().catch(() => ({}))
          if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status))
          flash(target ? ('已移到「' + target + '」') : '已移回未分组')
          load()
        } catch (e) {
          flash('移动失败：' + (e && e.message ? e.message : e))
        }
      }, [flash, load])

      /** 新建一个分组目录 */
      const createGroup = useCallback(async (name) => {
        const clean = String(name || '').trim()
        if (!clean) return
        try {
          const resp = await fetch('/paper-reader/create-group', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: clean }),
          })
          const data = await resp.json().catch(() => ({}))
          if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status))
          flash('已创建分组「' + data.group + '」')
          setNewGroupName('')
          setCreating(false)
          load()
        } catch (e) {
          flash('创建失败：' + (e && e.message ? e.message : e))
        }
      }, [flash, load])

      /** 手动触发一次「识别 + 改名 + 去重 + 自动归类」 */
      const organize = useCallback(async () => {
        try {
          flash('正在整理论文库…', 0)
          const resp = await fetch('/paper-reader/organize', { method: 'POST' })
          const data = await resp.json().catch(() => ({}))
          if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status))
          const parts = []
          const applied = data.applied || {}
          const summary = String(applied.summary || '').replace(/^完成：/, '').trim()
          if (summary) parts.push(summary)
          if (data.deduped) parts.push('移出重复 ' + data.deduped + ' 篇')
          const moved = data.groupResult && data.groupResult.moved
          if (moved) parts.push('归组 ' + moved + ' 篇')
          if (data.groupError) parts.push('归类出错：' + data.groupError)
          flash(parts.length ? ('✓ ' + parts.join('，')) : '✓ 没有需要整理的内容', 6000)
          load()
        } catch (e) {
          flash('✗ 整理失败：' + (e && e.message ? e.message : e), 8000)
        }
      }, [flash, load])

      const startChat = useCallback(() => {
        const services = window[SERVICES_KEY] || {}
        if (!services.uiWorkspace || typeof services.uiWorkspace.startSession !== 'function') {
          flash('无法开新会话')
          return
        }
        try { services.uiWorkspace.startSession() } catch (e) { flash('失败：' + (e && e.message ? e.message : e)) }
      }, [flash])

      const visible = []
      const needle = query.trim().toLowerCase()
      for (let i = 0; i < papers.length; i += 1) {
        const p = papers[i]
        // 分组筛选：'' 全部 / '__ungrouped__' 未分组 / 其他为目录名
        if (activeGroup) {
          if (activeGroup === '__ungrouped__') {
            if (p.group) continue
          } else if (p.group !== activeGroup) {
            continue
          }
        }
        if (needle) {
          const hay = (String(p.title || '') + ' ' + String(p.author || '') + ' '
            + String(p.journal || '') + ' ' + String(p.file || '')).toLowerCase()
          if (hay.indexOf(needle) < 0) continue
        }
        visible.push(p)
      }

      return {
        phase, papers, groups, activeGroup, setActiveGroup, visible, dir, failure,
        query, setQuery, hovered, setHovered,
        creating, setCreating, newGroupName, setNewGroupName, createGroup, organize,
        note, flash, load, open, startChat, move, lastAddress,
      }
    }

    // ---------------------------------------------------------------
    // Journal tier badges: T1 < T2 < T3 < preprint < other
    // ---------------------------------------------------------------
    const TIER_COLORS = {
      t1: '#c92a2a', // Nature / Science 正刊
      t2: '#7048e8', // Nature 顶尖子刊（Mater/Energy/Nanotechnol/Chem/Rev. 系列）
      t3: '#e8590c', // 旗舰：JACS / Angew / Adv. Mater / Nat. Commun / Sci. Adv
      t4: '#1c7ed6', // 领域强刊：PNAS / EES / ACS Energy Lett / Adv.*Mater / Small...
    }

    /** Lowercase, strip dots and spaces: "Nat. Mater" -> "natmater". */
    function normJournal(value) {
      return String(value || '').toLowerCase().replace(/[.\s\u00a0]/g, '')
    }

    // 归一化后的精确白名单，避免 "Nat. Chem" 误吞 "Nat. Chem. Eng" 这类前缀问题
    const TIER2 = new Set([
      'natmater', 'natenergy', 'natnanotechnol', 'natchem', 'natcatal', 'natsynth',
      'natwater', 'natsustain', 'natsustainability', 'natchemeng', 'natmachintell',
      'natcommun', 'natrevmater', 'natrevchem', 'natrevphys', 'natrevcleantechnol',
    ])
    const TIER3 = new Set([
      'jacs', 'angewcheminted', 'angewchem', 'advmater', 'sciadv',
      'matter', 'joule', 'chem', 'chemrev', 'chemsocrev',
    ])
    const TIER4 = new Set([
      'pnas', 'procnatlacadsciusa', 'ees', 'energyenvironsci',
      'acsenergylett', 'acsnano', 'nanolett', 'advenergymater', 'advfunctmater',
      'advsci', 'small', 'chemengj', 'energystoragemater', 'greenchem',
      'nanomicrolett', 'jmaterchema', 'acsapplmaterinterfaces', 'chemcommun',
      'electrochimacta', 'jpowersources', 'angewcheminted', 'chemsuschem',
    ])

    /** Classify a journal abbreviation into a display tier. */
    function journalTier(journal) {
      const raw = String(journal || '').trim()
      if (!raw) return 'none'
      if (/^(chemrxiv|arxiv|biorxiv|medrxiv|ssrn|research\s*square)/i.test(raw)) return 'preprint'
      const j = normJournal(raw)
      if (j === 'nature' || j === 'science') return 't1'
      if (TIER2.has(j)) return 't2'
      if (TIER3.has(j)) return 't3'
      if (TIER4.has(j)) return 't4'
      return 't5'
    }

    const TIER_LABEL = {
      t1: '正刊', t2: '顶尖子刊', t3: '旗舰', t4: '领域强刊', t5: '其他',
      preprint: '预印本', none: '未识别',
    }

    /** Badge colors for one tier; T5 and preprints stay quiet. */
    function tierBadgeStyle(tier) {
      if (tier === 't1' || tier === 't2' || tier === 't3' || tier === 't4') {
        return { background: TIER_COLORS[tier], color: '#fff', border: '1px solid transparent' }
      }
      if (tier === 'preprint') {
        return {
          background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
          border: '1px dashed var(--dsw-alias-border-l2)',
        }
      }
      return {
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)',
      }
    }

    /** Badge colors for one tier; T4 and preprints stay quiet. */
    function tierBadgeStyle(tier) {
      if (tier === 't1' || tier === 't2' || tier === 't3') {
        return { background: TIER_COLORS[tier], color: '#fff', border: '1px solid transparent' }
      }
      if (tier === 'preprint') {
        return {
          background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
          border: '1px dashed var(--dsw-alias-border-l2)',
        }
      }
      return {
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)',
      }
    }

    const libStyle = {
      bar: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 },
      title: { fontSize: 15, fontWeight: 600 },
      count: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '6px 9px', marginBottom: 12,
        borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        fontSize: 13, outline: 'none',
      },
      group: { fontSize: 12, fontWeight: 600, margin: '12px 0 6px', color: 'var(--dsw-alias-label-secondary)' },
      item: {
        padding: '8px 10px', marginBottom: 6, borderRadius: 6, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
      },
      itemHead: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 3 },
      journalBadge: {
        display: 'inline-block', padding: '1px 6px', borderRadius: 4,
        fontSize: 11.5, fontWeight: 700, lineHeight: '16px', whiteSpace: 'nowrap',
      },
      yearText: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      authorText: { fontSize: 12.5, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      timeText: {
        fontSize: 11.5, fontWeight: 500, whiteSpace: 'nowrap', marginLeft: 'auto',
        color: 'var(--dsw-alias-label-secondary)',
      },
      itemRow2: { display: 'flex', alignItems: 'center', gap: 8 },
      itemTitle: {
        flex: '1 1 auto', minWidth: 0,
        fontSize: 11.5, lineHeight: '17px', wordBreak: 'break-word',
        color: 'var(--dsw-alias-label-secondary)',
      },
      moveSelect: {
        flex: 'none', maxWidth: 112, fontSize: 10.5, padding: '0 2px',
        borderRadius: 4, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        opacity: 0.8,
      },
      tabs: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 },
      tab: {
        padding: '2px 9px', borderRadius: 12, fontSize: 11.5, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
      },
      tabActive: {
        background: 'var(--dsw-alias-brand-primary)', color: '#fff', borderColor: 'transparent',
      },
      newGroupInput: {
        width: 150, padding: '2px 9px', borderRadius: 12, fontSize: 11.5,
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', outline: 'none',
      },
      siBadge: {
        display: 'inline-block', marginLeft: 6, padding: '0 5px', borderRadius: 4,
        fontSize: 10, fontWeight: 600, lineHeight: '15px', verticalAlign: 'middle',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-base)',
        cursor: 'pointer',
      },
      warnBadge: {
        display: 'inline-block', marginLeft: 6, padding: '0 5px', borderRadius: 4,
        fontSize: 10, lineHeight: '15px', verticalAlign: 'middle',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-state-warn-primary)', background: 'var(--dsw-alias-bg-base)',
      },
      itemMeta: { fontSize: 11, marginTop: 2, color: 'var(--dsw-alias-label-secondary)' },
      btn: {
        padding: '3px 9px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
      },
      hint: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)', padding: '18px 0' },
      error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)', marginBottom: 8 },
      note: {
        marginBottom: 8, padding: '6px 9px', borderRadius: 6, fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-state-warn-primary)', background: 'var(--dsw-alias-bg-layer-1)',
      },
      noteOk: {
        color: 'var(--dsw-alias-state-success-primary)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 45%, transparent)',
      },
      noteErr: {
        color: 'var(--dsw-alias-state-error-primary)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)',
      },
    }

    /** Flat, keyed child array shared by the modal and the full panel. */
    function buildLibraryChildren(lib, opts) {
      const children = []
      children.push(h('div', { key: 'bar', style: libStyle.bar },
        h('span', { key: 't', style: libStyle.title }, '论文库'),
        h('span', { key: 'c', style: libStyle.count }, lib.phase === 'loading' ? '读取中…' : lib.papers.length + ' 篇'),
        h('span', { key: 'sp', style: { flex: 1 } }),
        h('button', { key: 'r', style: libStyle.btn, onClick: lib.load }, '刷新'),
        h('button', { key: 'n', style: libStyle.btn, onClick: lib.startChat }, '新对话'),
        opts.onClose ? h('button', { key: 'x', style: libStyle.btn, onClick: opts.onClose }, '关闭') : null,
      ))

      // 提示条放在顶部：原来挂在列表末尾，65 篇之后根本看不到
      if (lib.note) {
        const isOk = String(lib.note).startsWith('✓')
        const isErr = String(lib.note).startsWith('✗')
        children.push(h('div', {
          key: 'note',
          style: Object.assign({}, libStyle.note, isOk ? libStyle.noteOk : null, isErr ? libStyle.noteErr : null),
        }, String(lib.note)))
      }

      children.push(h('input', {
        key: 'q',
        style: libStyle.input,
        placeholder: '搜索标题 / 作者 / 期刊…',
        value: lib.query,
        onChange: (e) => lib.setQuery(e.target.value),
      }))

      const tabs = [{ key: '', label: '全部' }]
      // 只有根目录里真的还有未分组论文时才显示这个标签
      if (lib.papers && lib.papers.some((p) => !p.group)) {
        tabs.push({ key: '__ungrouped__', label: '未分组' })
      }
      for (const g of (lib.groups || [])) tabs.push({ key: g, label: g })
      children.push(h('div', { key: 'tabs', style: libStyle.tabs },
        tabs.map((t) => h('button', {
          key: 'tab-' + (t.key || 'all'),
          style: lib.activeGroup === t.key
            ? Object.assign({}, libStyle.tab, libStyle.tabActive)
            : libStyle.tab,
          onClick: () => lib.setActiveGroup(t.key),
        }, t.label)),
        lib.creating
          ? h('input', {
            key: 'new-group',
            style: libStyle.newGroupInput,
            placeholder: '分组名，回车确认',
            autoFocus: true,
            value: lib.newGroupName,
            onChange: (e) => lib.setNewGroupName(e.target.value),
            onKeyDown: (e) => {
              if (e.key === 'Enter') lib.createGroup(lib.newGroupName)
              else if (e.key === 'Escape') { lib.setCreating(false); lib.setNewGroupName('') }
            },
          })
          : h('button', {
            key: 'add-group',
            style: libStyle.tab,
            onClick: () => lib.setCreating(true),
          }, '+ 新建分组'),
        h('button', {
          key: 'organize',
          style: Object.assign({}, libStyle.tab, { marginLeft: 'auto' }),
          title: '立即识别根目录里未整理的 PDF，并自动归类',
          onClick: () => lib.organize(),
        }, '整理'),
      ))

      if (lib.failure) children.push(h('div', { key: 'err', style: libStyle.error }, String(lib.failure)))

      if (lib.phase === 'loading') {
        children.push(h('div', { key: 'loading', style: libStyle.hint }, '正在读取论文库…'))
      } else if (lib.visible.length === 0) {
        children.push(h('div', { key: 'empty', style: libStyle.hint },
          lib.papers.length === 0
            ? '论文库是空的。把 PDF 放进 ' + (lib.dir || 'papers 目录') + ' 后点「刷新」。'
            : '没有匹配的论文。'))
      } else {
        let lastYear = null
        for (let i = 0; i < lib.visible.length; i += 1) {
          const p = lib.visible[i]
          const year = p.year ? String(p.year) : '未识别年份'
          if (year !== lastYear) {
            lastYear = year
            children.push(h('div', { key: 'y-' + year, style: libStyle.group }, year))
          }
          const isHover = lib.hovered === p.file
          const supplements = Array.isArray(p.supplements) ? p.supplements : []
          children.push(h('div', {
            key: 'p-' + p.file,
            style: isHover
              ? Object.assign({}, libStyle.item, { borderColor: 'var(--dsw-alias-border-l2)' })
              : libStyle.item,
            onMouseEnter: () => lib.setHovered(p.file),
            onMouseLeave: () => lib.setHovered(''),
            onClick: () => { opts.onPick(p) },
            title: '点击在右侧预览',
          },
            h('div', { key: 'hd', style: libStyle.itemHead },
              h('span', {
                key: 'j',
                style: Object.assign({}, libStyle.journalBadge, tierBadgeStyle(journalTier(p.journal))),
                title: '期刊等级：' + (TIER_LABEL[journalTier(p.journal)] || ''),
              }, p.journal || '未识别期刊'),
              p.year ? h('span', { key: 'y', style: libStyle.yearText }, String(p.year)) : null,
              p.author ? h('span', { key: 'a', style: libStyle.authorText }, p.author) : null,
              h('span', { key: 't', style: libStyle.timeText }, formatTime(p.mtime)),
              supplements.length
                ? h('span', {
                  key: 'si',
                  style: libStyle.siBadge,
                  title: '支持信息（Supporting Information）— 点击单独打开',
                  onClick: (e) => { e.stopPropagation(); opts.onPick(supplements[0]) },
                }, 'SI')
                : null,
              p.orphanSupplement ? h('span', { key: 'orph', style: libStyle.warnBadge }, '无主文') : null,
            ),
            h('div', { key: 'row2', style: libStyle.itemRow2 },
              h('span', { key: 'ti', style: libStyle.itemTitle }, String(p.title || p.file || '')),
              lib.groups && lib.groups.length
                ? h('select', {
                  key: 'mv',
                  style: libStyle.moveSelect,
                  value: '',
                  title: '移动到分组',
                  onClick: (e) => e.stopPropagation(),
                  onChange: (e) => {
                    e.stopPropagation()
                    const value = e.target.value
                    e.target.value = ''
                    if (value) opts.onMove(p, value)
                  },
                },
                  h('option', { value: '', key: 'o0' }, '分组…'),
                  lib.groups.map((g) => h('option', { value: g, key: 'g-' + g }, g)),
                  p.group ? h('option', { value: '__root__', key: 'root' }, '移出分组') : null,
                )
                : null,
            ),
          ))
        }
      }

      return children
    }

    // ---------------------------------------------------------------
    // Composer bridge + library launcher button
    // ---------------------------------------------------------------
    function ComposerBridge({ inputActions, useInput, sessionId }) {
      const draft = useInput((s) => s.draft)
      const draftRef = useRef(draft)
      draftRef.current = draft

      useEffect(() => { rememberSession(sessionId) }, [sessionId])

      useEffect(() => {
        if (!inputActions || typeof inputActions.setDraft !== 'function') return undefined
        const bridge = {
          sessionId,
          appendQuote(block) {
            const current = draftRef.current || ''
            const sep = current.trim().length ? (current.endsWith('\n\n') ? '' : '\n\n') : ''
            inputActions.setDraft(current + sep + block)
          },
          getDraft: () => draftRef.current || '',
        }
        window[BRIDGE_KEY] = bridge
        return () => {
          if (window[BRIDGE_KEY] === bridge) delete window[BRIDGE_KEY]
        }
      }, [inputActions, sessionId])

      return h('button', {
        type: 'button',
        title: '论文库（不离开当前对话）',
        style: {
          pointerEvents: 'auto', display: 'inline-flex', alignItems: 'center',
          padding: '2px 5px', margin: '0 1px', borderRadius: 6,
          border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
          color: 'var(--dsw-alias-label-secondary)', fontSize: 12, cursor: 'pointer',
          lineHeight: '18px',
        },
        onClick: () => window.dispatchEvent(new CustomEvent(OPEN_EVENT)),
      }, '📄')
    }

    // ---------------------------------------------------------------
    // Library modal (overlay) — the primary way in
    // ---------------------------------------------------------------
    function LibraryModal() {
      const [open, setOpen] = useState(false)
      const lib = useLibrary()

      useEffect(() => {
        const onOpen = () => setOpen(true)
        window.addEventListener(OPEN_EVENT, onOpen)
        return () => window.removeEventListener(OPEN_EVENT, onOpen)
      }, [])

      useEffect(() => {
        if (!open) return undefined
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      if (!open) return null

      const close = () => setOpen(false)
      const pick = async (paper) => {
        const ok = await lib.open(paper)
        if (ok) setOpen(false)
      }

      const children = buildLibraryChildren(lib, {
        onPick: pick,
        onClose: close,
        onMove: (paper, group) => { lib.move(paper, group) },
      })

      return h('div', {
        key: 'backdrop',
        style: {
          position: 'fixed', inset: 0, pointerEvents: 'auto', zIndex: 2147482900,
          background: 'rgba(0,0,0,.32)', display: 'flex', alignItems: 'center', justifyContent: 'center',
        },
        onMouseDown: (e) => { if (e.target === e.currentTarget) close() },
      },
        h('div', {
          key: 'modal',
          style: {
            width: 640, maxWidth: 'calc(100vw - 48px)', maxHeight: '76vh',
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
            borderRadius: 12, border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-overlay)', color: 'var(--dsw-alias-label-primary)',
            boxShadow: '0 24px 64px rgba(0,0,0,.32)', padding: '16px 18px',
            boxSizing: 'border-box', fontFamily: 'inherit', fontSize: 13, lineHeight: '20px',
          },
        },
          h('div', {
            key: 'scroll',
            style: { overflowY: 'auto', minHeight: 0 },
          }, children),
        ),
      )
    }


    // ---------------------------------------------------------------
    // Streaming fetch against the Host SSE routes.
    // ---------------------------------------------------------------
    async function streamAsk(mode, text, handlers) {
      let resp
      try {
        resp = await fetch('/paper-reader/' + mode, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        })
      } catch (e) {
        handlers.onError('无法连接本地服务：' + (e && e.message ? e.message : e))
        return
      }
      if (!resp.ok || !resp.body) {
        const data = await resp.json().catch(() => ({}))
        handlers.onError(data.error || ('HTTP ' + resp.status))
        return
      }
      const reader = resp.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx)
            buf = buf.slice(idx + 2)
            for (const line of frame.split('\n')) {
              if (line.indexOf('data: ') !== 0) continue
              let payload
              try {
                payload = JSON.parse(line.slice(6))
              } catch {
                continue
              }
              if (payload.error) {
                handlers.onError(payload.error)
                return
              }
              if (payload.meta && handlers.onMeta) handlers.onMeta(payload)
              if (payload.delta) handlers.onDelta(payload.delta)
              if (payload.done) {
                handlers.onDone(payload)
                return
              }
            }
          }
        }
        handlers.onDone({})
      } catch (e) {
        handlers.onError(e && e.message ? e.message : String(e))
      }
    }

    // ---------------------------------------------------------------
    // Selection floating layer.
    // ---------------------------------------------------------------
    function Translator() {
      const [anchor, setAnchor] = useState(null)
      const [locked, setLocked] = useState(null)
      const [mode, setMode] = useState('translate')
      const [state, setState] = useState('idle')
      const [result, setResult] = useState('')
      const [error, setError] = useState(null)
      const [info, setInfo] = useState(null)
      const [copied, setCopied] = useState(false)
      const [notice, setNotice] = useState(null)
      const [dragPos, setDragPos] = useState(null)
      const dragRef = useRef(null)
      const rootRef = useRef(null)
      const bodyRef = useRef(null)

      useEffect(() => {
        let timer
        const read = () => {
          if (locked) return
          setAnchor(selectedText())
        }
        const onChange = () => {
          clearTimeout(timer)
          timer = setTimeout(read, 220)
        }
        document.addEventListener('selectionchange', onChange)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('selectionchange', onChange)
        }
      }, [locked])

      const close = useCallback(() => {
        setAnchor(null)
        setLocked(null)
        setState('idle')
        setResult('')
        setError(null)
        setInfo(null)
        setCopied(false)
        const sel = window.getSelection()
        if (sel && !sel.isCollapsed) sel.removeAllRanges()
      }, [])

      useEffect(() => {
        if (!anchor && !locked) return undefined
        const onDown = (e) => {
          if (rootRef.current && rootRef.current.contains(e.target)) return
          close()
        }
        const onKey = (e) => {
          if (e.key === 'Escape') close()
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [anchor, locked, close])

      const autoScroll = useCallback(() => {
        const el = bodyRef.current
        if (el) el.scrollTop = el.scrollHeight
      }, [])

      const run = useCallback((which) => {
        if (!anchor) return
        const picked = anchor
        setLocked(picked)
        setAnchor(null)
        setMode(which)
        setState('loading')
        setResult('')
        setError(null)
        setInfo(null)
        setNotice(null)
        streamAsk(which, picked.text, {
          onMeta: (m) => setInfo(m),
          onDelta: (d) => {
            setState('done')
            setResult((prev) => prev + d)
            autoScroll()
          },
          onDone: (d) => {
            setState('done')
            if (d && (d.provider || d.elapsedMs != null)) setInfo(d)
          },
          onError: (msg) => {
            setError(msg)
            setState('error')
          },
        })
      }, [anchor, autoScroll])

      const copy = useCallback(async () => {
        if (!result) return
        try {
          await navigator.clipboard.writeText(result)
          setCopied(true)
          setTimeout(() => setCopied(false), 1400)
        } catch { /* clipboard blocked */ }
      }, [result])

      /** 按住标题栏拖动面板，避免底部被视口裁掉 */
      const startDrag = useCallback((e) => {
        if (e.button !== 0) return
        const panel = e.currentTarget.closest('[data-paper-panel]')
        if (!panel) return
        const rect = panel.getBoundingClientRect()
        dragRef.current = { sx: e.clientX, sy: e.clientY, left: rect.left, top: rect.top }
        setDragPos({ x: rect.left, y: rect.top })
        e.preventDefault()
      }, [])

      useEffect(() => {
        const move = (e) => {
          const d = dragRef.current
          if (!d) return
          const x = Math.max(4, Math.min(window.innerWidth - 120, d.left + (e.clientX - d.sx)))
          const y = Math.max(4, Math.min(window.innerHeight - 60, d.top + (e.clientY - d.sy)))
          setDragPos({ x, y })
        }
        const up = () => { dragRef.current = null }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        return () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
      }, [])

      const quote = useCallback(() => {
        const target = locked || anchor
        if (!target) return
        const bridge = window[BRIDGE_KEY]
        if (!bridge || typeof bridge.appendQuote !== 'function') {
          setNotice('当前没有打开中的会话输入框，无法引用')
          setTimeout(() => setNotice(null), 2600)
          return
        }
        const cur = window.__dshPaperReaderCurrentPaper
        const rel = (cur && cur.file)
          ? ('papers/' + (cur.group ? cur.group + '/' : '') + cur.file)
          : ''
        const head = rel
          ? ('\u3010' + rel + '\u3011')
          : ('\u3010\u8bba\u6587\u9009\u4e2d' + (target.page ? '\u00b7p.' + target.page : '') + '\u3011')
        bridge.appendQuote(head + '\n' + target.text + '\n\n')
        close()
      }, [anchor, locked, close])

      const style = h('style', { key: 'kf' }, KEYFRAMES)
      const target = locked || anchor
      if (!target) return null

      if (!locked) {
        const fitsBelow = target.rect.bottom + 40 <= window.innerHeight
        const chipTop = fitsBelow
          ? Math.min(target.rect.bottom + 6, window.innerHeight - 42)
          : Math.max(8, target.rect.top - 38)
        return h('div', { ref: rootRef, style: css.root },
          style,
          h('div', {
            key: 'chip',
            style: Object.assign({}, css.chip, { left: clampX(target.rect.left, 210), top: chipTop }),
            onMouseDown: (e) => e.preventDefault(),
          },
            h('button', { key: 'tr', style: css.chipBtn, onClick: () => run('translate'), title: '学术翻译（中文）' }, '译'),
            h('span', { key: 's1', style: css.sep }),
            h('button', { key: 'ex', style: css.chipBtn, onClick: () => run('explain'), title: '讲清这段在说什么' }, '解释'),
            h('span', { key: 's2', style: css.sep }),
            h('button', { key: 'qu', style: css.chipBtn, onClick: quote, title: '把这段放进对话框，接着追问' }, '引用'),
          ),
          notice ? h('div', {
            key: 'notice',
            style: {
              position: 'fixed', left: clampX(target.rect.left, 240), top: chipTop + 34,
              pointerEvents: 'none', padding: '4px 8px', borderRadius: 6,
              background: 'var(--dsw-alias-bg-overlay, #fff)', border: '1px solid var(--dsw-alias-border-l1)',
              color: 'var(--dsw-alias-state-warn-primary, #b8860b)', fontSize: 11,
            },
          }, notice) : null,
        )
      }

      const placement = placeBelow(target.rect)
      const title = mode === 'explain' ? '讲解' : '学术译文'
      const meta = info ? [info.provider, info.model].filter(Boolean).join(' / ') : ''
      return h('div', { ref: rootRef, style: css.root },
        style,
        h('div', {
          key: 'panel',
          'data-paper-panel': '1',
          style: dragPos
            ? Object.assign({}, css.panel, {
              left: dragPos.x, top: dragPos.y, bottom: 'auto', maxHeight: 'calc(100vh - 24px)',
            })
            : Object.assign(
              {},
              css.panel,
              { left: clampX(target.rect.left, PANEL_W) },
              placement.mode === 'below' ? { top: placement.top } : { bottom: placement.bottom },
            ),
        },
          h('div', {
            key: 'h',
            style: Object.assign({}, css.head, { cursor: 'move', userSelect: 'none' }),
            onPointerDown: startDrag,
            title: '拖动可移动位置',
          },
            h('span', { key: 't' }, title),
            state === 'loading' ? h('span', { key: 'sp', style: css.spinner }) : null,
            meta ? h('span', { key: 'm' }, meta) : null,
            info && info.cached ? h('span', { key: 'ca' }, '缓存') : null,
            h('span', { key: 'f', style: { flex: 1 } }),
            h('button', { key: 'x', style: Object.assign({}, css.btn, { padding: '1px 6px', border: 'none' }), onClick: close }, '×'),
          ),
          h('div', { key: 'b', ref: bodyRef, style: css.body },
            state === 'error'
              ? h('span', { key: 'e', style: css.err }, error)
              : state === 'loading'
                ? h('span', { key: 'l', style: css.muted }, mode === 'explain' ? '讲解中…' : '翻译中…')
                : h('span', { key: 'r' }, result),
          ),
          state === 'done' && result
            ? h('div', { key: 'fo', style: css.foot },
              h('button', { key: 'c', style: css.btnPrimary, onClick: copy }, copied ? '已复制' : '复制'),
              h('button', { key: 'q', style: css.btn, onClick: quote }, '引用到对话'),
              h('span', { key: 'f2', style: { flex: 1 } }),
              info && info.elapsedMs
                ? h('span', { key: 'el', style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, (info.elapsedMs / 1000).toFixed(1) + 's')
                : null,
            )
            : null,
        ),
      )
    }

    /** Overlay occupant: the library modal must not be inside the floating layer. */
    function OverlayRoot() {
      return h(React.Fragment, null,
        h(LibraryModal, { key: 'lib' }),
        h(Translator, { key: 'tr' }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const services = { sidebarRight: undefined, uiWorkspace: undefined, layout: undefined, sessions: undefined }
        window[SERVICES_KEY] = services
        ctx.effect(() => () => {
          if (window[SERVICES_KEY] === services) delete window[SERVICES_KEY]
        })

        try { services.sidebarRight = ctx.get('sidebarRight') } catch { /* not yet */ }
        try { services.uiWorkspace = ctx.get('uiWorkspace') } catch { /* not yet */ }
        try { services.layout = ctx.get('layout') } catch { /* not yet */ }
        try { services.sessions = ctx.get('sessions') } catch { /* not yet */ }

        ctx.inject(['sidebarRight'], (scoped) => {
          services.sidebarRight = scoped.sidebarRight
          return () => { services.sidebarRight = undefined }
        })
        ctx.inject(['uiWorkspace'], (scoped) => {
          services.uiWorkspace = scoped.uiWorkspace
          return () => { services.uiWorkspace = undefined }
        })
        ctx.inject(['layout'], (scoped) => {
          services.layout = scoped.layout
          return () => { services.layout = undefined }
        })
        ctx.inject(['sessions'], (scoped) => {
          services.sessions = scoped.sessions
          return () => { services.sessions = undefined }
        })


        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'paper-reader-bridge',
          order: 60,
        }, ComposerBridge))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'paper-reader',
          order: 90,
        }, OverlayRoot))
      },
    }
  },
})
