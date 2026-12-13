/**
 * Host half of the paper-reader bundle.
 *
 * Owns local HTTP routes under /paper-reader that translate or explain an
 * academic fragment through the profile's current model route. Responses
 * stream as Server-Sent Events. The API key never leaves the Host: the browser
 * only sends text and receives deltas.
 */
import { readFile } from 'node:fs/promises'
import { mkdir, readdir, rename, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

export const inject = ['webServer', 'llm']

const HERE = dirname(fileURLToPath(import.meta.url))

/** 用户配置：~/.dsh/paper-reader.json（也可以全用环境变量） */
function loadUserConfig() {
  const file = join(homedir(), '.dsh', 'paper-reader.json')
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

const USER_CONFIG = loadUserConfig()

const MAX_TEXT = 6000
const CACHE_LIMIT = 300
const CACHE_TTL_MS = 6 * 60 * 60 * 1000

/** 论文库目录：配置文件 > 环境变量 > 家目录默认值 */
const PAPERS_DIR = USER_CONFIG.papersDir
  || process.env.DSH_PAPER_DIR
  || join(homedir(), 'dsh-paper-reader', 'papers')
/** Python 解释器：配置文件 > PATH 里的 python */
const PYTHON = USER_CONFIG.pythonPath || 'python'
const PYTHON_FALLBACK = process.platform === 'win32' ? ['py', 'python3'] : ['python3']
/** 识别工具随插件包分发，无需另装 */
const PAPERLIB = join(HERE, 'tools', 'paperlib.py')
/** 术语表默认放在论文库的上一级 */
const TERMS_FILE = USER_CONFIG.termsFile || join(PAPERS_DIR, '..', 'terms.json')
const WATCH_DEBOUNCE_MS = 6000

/** 调 paperlib.py 的子命令，返回 { ok, code, out, err } */
function spawnPython(args) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(PYTHON, [PAPERLIB, ...args], { windowsHide: true })
    } catch (error) {
      resolve({ ok: false, error: String((error && error.message) || error) })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const settle = (payload) => {
      if (settled) return
      settled = true
      resolve(payload)
    }
    child.stdout?.on('data', (b) => { out += b.toString('utf8') })
    child.stderr?.on('data', (b) => { err += b.toString('utf8') })
    child.on('error', (error) => {
      settle({ ok: false, error: String((error && error.message) || error) })
    })
    child.on('close', (code) => {
      settle({ ok: code === 0, code, out, err })
    })
  })
}

/**
 * 自动整理：论文库里出现未规范的 PDF 时识别改名，再按规则归类。
 *
 * 用定时轮询而不是 fs.watch —— 实测部分环境（Windows Desktop 的 Host 进程）
 * 收不到 watch 事件，轮询开销可忽略但可靠得多。
 */
function createAutoOrganizer(ctx) {
  /** 正在运行的 child，用于防并发 */
  let running = null

  /** 跑一次 paperlib apply，返回可诊断的结果 */
  const runApply = () => new Promise((resolve) => {
    if (running) {
      resolve({ ok: false, busy: true })
      return
    }
    const args = [PAPERLIB, 'apply', PAPERS_DIR]
    let child
    try {
      child = spawn(PYTHON, args, { windowsHide: true })
    } catch (error) {
      resolve({ ok: false, stage: 'spawn', error: String((error && error.message) || error) })
      return
    }
    running = child
    let out = ''
    let err = ''
    let settled = false
    const settle = (payload) => {
      if (settled) return
      settled = true
      running = null
      resolve(payload)
    }
    child.stdout?.on('data', (b) => { out += b.toString('utf8') })
    child.stderr?.on('data', (b) => { err += b.toString('utf8') })
    child.on('error', (error) => {
      settle({ ok: false, stage: 'spawn', error: String((error && error.message) || error) })
    })
    child.on('close', (code) => {
      const summary = out.trim().split('\n').filter(Boolean).pop() || ''
      settle({ ok: code === 0, code, summary, stderr: err.trim().slice(-300), python: PYTHON })
    })
  })

  /** 完整整理一次：改名 + 模型归类 */
  const organizeOnce = async () => {
    const applied = await runApply()
    if (!applied || applied.ok !== true) {
      return { applied, deduped: 0, groupResult: null, groupError: '' }
    }
    // 去重：内容完全相同的移到 _duplicates/（可恢复，不是真删）
    let deduped = 0
    try {
      const result = await spawnPython(['dedupe', PAPERS_DIR])
      const m = /移出重复 (\d+) 篇/.exec(String(result.out || ''))
      if (m) deduped = Number(m[1])
    } catch { /* 去重失败不影响归类 */ }
    let groupResult = null
    let groupError = ''
    try {
      groupResult = await autoGroupNewPapers(ctx)
    } catch (error) {
      groupError = String((error && error.message) || error)
    }
    return { applied, deduped, groupResult, groupError }
  }

  /** 根目录有 PDF、或文件名还没规范 → 需要整理 */
  const needsWork = async () => {
    try {
      const files = await collectPaperFiles()
      return files.some((f) => !f.group || !/^\d{4} - /.test(f.file))
    } catch {
      return false
    }
  }

  const tick = async () => {
    if (running) return
    if (await needsWork()) await organizeOnce()
  }

  ctx.effect(() => {
    const startup = setTimeout(() => { tick() }, 8000)
    const poll = setInterval(() => { tick() }, 15000)
    return () => {
      clearTimeout(startup)
      clearInterval(poll)
    }
  })

  return { organizeOnce, tick }
}

/** Parse `年 - 作者 - 标题 - 期刊.pdf`; fall back to the bare stem. */
function parsePaperName(name) {
  const base = name.replace(/\.pdf$/i, '')
  const parts = base.split(' - ')
  if (parts.length >= 4 && /^\d{4}$/.test(parts[0].trim())) {
    return {
      year: Number(parts[0].trim()),
      author: parts[1].trim(),
      title: parts.slice(2, parts.length - 1).join(' - ').trim(),
      journal: parts[parts.length - 1].trim(),
      parsed: true,
    }
  }
  return { year: null, author: '', title: base, journal: '', parsed: false }
}

/** `X.pdf` + `X - SI.pdf` / `X_si_001.pdf` belong to one library row. */
const SI_SUFFIX = /^(.*?)(?:[_\-\s]+)(?:si|supp|suppl|supplement|supplementary|supporting|esi|补充信息|补充材料)(?:[_\-\s]+\d+)?$/i

function splitSupplement(name) {
  const base = name.replace(/\.pdf$/i, '')
  const m = base.match(SI_SUFFIX)
  if (m && m[1] && m[1].trim()) return { isSupplement: true, key: m[1].trim() }
  return { isSupplement: false, key: base }
}

/**
 * 扫描论文库：根目录 + **一层**子目录（子目录名 = 分组，不嵌套）。
 * `_` / `.` 开头的目录被跳过（`_duplicates` 等临时目录）。
 */
async function collectPaperFiles() {
  const files = []
  const scan = async (dir, group) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.pdf$/i.test(entry.name)) continue
      const full = join(dir, entry.name)
      let info
      try {
        info = await stat(full)
      } catch {
        continue
      }
      const split = splitSupplement(entry.name)
      files.push({
        file: entry.name,
        path: full,
        dir,
        group,
        size: info.size,
        mtime: info.mtimeMs,
        key: split.key,
        isSupplement: split.isSupplement,
        ...parsePaperName(entry.name),
      })
    }
  }

  await scan(PAPERS_DIR, '')
  let top = []
  try {
    top = await readdir(PAPERS_DIR, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of top) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue
    await scan(join(PAPERS_DIR, entry.name), entry.name)
  }
  return files
}

/** 现有分组名（= papers 下的一层目录） */
async function listGroups() {
  try {
    const entries = await readdir(PAPERS_DIR, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'zh'))
  } catch {
    return []
  }
}

/** 把一篇论文（连同它的 SI）移动到分组目录；group 为空表示移回根目录 */
async function movePaper(file, group) {
  if (!file || !/\.pdf$/i.test(file)) throw new Error('文件名无效')
  if (group && (group.includes('..') || group.includes('/') || group.includes('\\'))) {
    throw new Error('非法的分组名')
  }
  const targetDir = group ? join(PAPERS_DIR, group) : PAPERS_DIR
  const all = await collectPaperFiles()
  const base = splitSupplement(file).key.toLowerCase()
  const moving = all.filter((item) => (
    item.file === file
    || (item.isSupplement && item.key.toLowerCase() === base)
  ))
  if (!moving.length) throw new Error('找不到该文件')

  if (group) await mkdir(targetDir, { recursive: true })
  const moved = []
  for (const item of moving) {
    const dest = join(targetDir, item.file)
    if (dest === item.path) continue
    if (existsSync(dest)) throw new Error('目标位置已有同名文件：' + item.file)
    await rename(item.path, dest)
    moved.push(item.file)
  }
  return moved
}

/** 新建一个分组（= papers 下的一层目录） */
async function createGroup(name) {
  const clean = String(name || '').trim()
  if (!clean) throw new Error('分组名不能为空')
  if (clean.length > 40) throw new Error('分组名过长（最多 40 字）')
  if (/[\\/:*?"<>|]/.test(clean)) throw new Error('分组名不能包含 \\ / : * ? " < > |')
  if (clean.startsWith('.') || clean.startsWith('_')) throw new Error('分组名不能以 . 或 _ 开头')
  const dir = join(PAPERS_DIR, clean)
  if (existsSync(dir)) throw new Error('同名分组已存在')
  await mkdir(dir, { recursive: true })
  return clean
}

async function listPapers() {
  const files = await collectPaperFiles()

  // 同一分组内配对主文与 SI；不同目录下的同名文件互不影响
  const groups = new Map()
  for (const file of files) {
    const groupKey = (file.group || '') + '\u0000' + file.key.toLowerCase()
    if (!groups.has(groupKey)) groups.set(groupKey, { main: null, supplements: [], extras: [] })
    const group = groups.get(groupKey)
    if (file.isSupplement) group.supplements.push(file)
    else if (!group.main) group.main = file
    else group.extras.push(file)
  }

  const papers = []
  const slim = (f) => ({ file: f.file, path: f.path, size: f.size, mtime: f.mtime })
  for (const group of groups.values()) {
    if (group.main) {
      papers.push(Object.assign({}, group.main, {
        supplements: group.supplements.map(slim),
      }))
    } else {
      // 只有 SI、没有主文：单独显示，并标记出来
      for (const supplement of group.supplements) {
        papers.push(Object.assign({}, supplement, { supplements: [], orphanSupplement: true }))
      }
    }
    for (const extra of group.extras) {
      papers.push(Object.assign({}, extra, { supplements: [] }))
    }
  }

  papers.sort((a, b) => (b.year || 0) - (a.year || 0) || b.mtime - a.mtime)
  return papers
}

const TRANSLATE_PROMPT = `你是学术文献翻译专家。把用户给出的学术文本翻译成简体中文。

硬性要求：
1. 术语按领域惯例统一：如 polymer electrolyte→聚合物电解质、anion affinity→阴离子亲和性、
   density functional theory→密度泛函理论、solid electrolyte interphase→固态电解质界面膜。
2. 保持科技文献文体：不用口语化表达，不用"咱们""挺""其实"这类词。
3. 公式、单位、数字、文献引用标记（如 [12]、(图 3)）原样保留，不改动。
4. 被动语态按中文科技写作习惯处理，可用"经…""…被…"或转为主动。
5. 长难句可以拆分，但不许增删逻辑、连接关系或信息。
6. 原文缩写在首次出现时写成"中文全称（英文缩写）"格式。
7. 只输出译文。不要加解释、不要写"这句话的意思是"、不要任何前缀。

直接输出译文。`

const EXPLAIN_PROMPT = `你是学术论文导师。用户会给你一段论文原文（通常是英文）。请用中文讲清楚：

1. 这段话在说什么 —— 用直白的话复述核心意思，不要逐字翻译
2. 为什么这么做 / 有什么用 —— 作者为什么做这件事、这个结论说明什么、有什么实际意义
3. 关键概念 —— 出现的专业术语或方法，简要解释

要求：
- 像导师给学生讲那样，讲清楚而不是翻译
- 保持准确；原文没说的不要猜，可写"原文未提及"
- 控制在 400 字以内，不要长篇大论`

/** mode -> { at, text, provider, model } */
const cache = new Map()

function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  return hit
}

function cachePut(key, value) {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { ...value, at: Date.now() })
}

/** Optional user-maintained glossary: { "Anionphilic": "阴离子亲和" }. */
let termTable = null
let termTableReadAt = 0

async function glossaryBlock() {
  const now = Date.now()
  if (termTable && now - termTableReadAt < 60_000) return termTable
  try {
    const raw = await readFile(TERMS_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    const pairs = Object.entries(parsed)
      .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && k.trim() && v.trim())
      .slice(0, 400)
    termTable = pairs.length
      ? '\n\n术语对照（必须严格采用，优先于你自己的译法）：\n'
        + pairs.map(([k, v]) => `- ${k} → ${v}`).join('\n')
      : ''
    termTableReadAt = now
  } catch {
    termTable = ''
    termTableReadAt = now
  }
  return termTable
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readJson(req, limitBytes = 512 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limitBytes) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function pickRoute(ctx) {
  const selector = ctx.get('agentDefaultModel')
  const current = selector?.currentSelection?.()
  if (current?.provider && current?.model) return current

  const providers = ctx.llm.listProviders()
  if (!providers.length) throw new Error('当前 profile 没有可用的模型提供方')
  const first = providers[0]
  const models = await ctx.llm.listModels(first.id)
  if (!models.length) throw new Error(`提供方 ${first.id} 没有可用模型`)
  return { provider: first.id, model: models[0].id }
}

function startSse(res) {
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream; charset=utf-8')
  res.setHeader('cache-control', 'no-store, no-transform')
  res.setHeader('connection', 'keep-alive')
  res.setHeader('x-accel-buffering', 'no')
  res.flushHeaders?.()
}

/**
 * 让模型从现有分组里为一篇论文选一个（判不准返回空串）。
 * 只输出分组名，temperature 0，避免自由发挥。
 */
/** 调 paperlib 的 classify 子命令判定分组（确定性，不走模型） */
async function classifyPaper(paper, groups) {
  if (!groups.length) return { group: '', answer: '' }
  const result = await spawnPython(['classify', paper.path])
  const answer = String(result.out || '').trim()
  let matched = ''
  if (answer) {
    for (const group of groups) {
      if (answer === group) { matched = group; break }
    }
    if (!matched) {
      for (const group of groups) {
        if (answer.includes(group)) { matched = group; break }
      }
    }
  }
  return { group: matched, answer, error: result.ok ? '' : String(result.error || '') }
}


/** 把根目录里未归组的论文按规则归类；判不准的保持原样 */
async function autoGroupNewPapers(ctx) {
  const files = await collectPaperFiles()
  // 主文优先；孤儿 SI（找不到主文的补充材料）也一并归类，避免一直堆在根目录
  const ungrouped = files.filter((f) => !f.group)
  const groups = await listGroups()
  const attempts = []
  if (!ungrouped.length) return { moved: 0, attempts, note: '根目录没有未分组论文', groups }
  if (groups.length < 2) return { moved: 0, attempts, note: '分组少于 2 个', groups }

  let moved = 0
  for (const file of ungrouped) {
    try {
      const result = await classifyPaper(file, groups)
      attempts.push({ file: file.file.slice(0, 60), answer: result.answer, group: result.group })
      if (result.group) {
        await movePaper(file.file, result.group)
        moved += 1
      }
    } catch (error) {
      attempts.push({ file: file.file.slice(0, 60), error: String((error && error.message) || error) })
      break
    }
  }
  return { moved, attempts, groups }
}

function writeSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

/**
 * Stream one model call into `res` as SSE.
 * Sends `{delta}` chunks, then `{done:true, provider, model, elapsedMs, cached}`.
 */
async function streamAnswer(ctx, res, { system, text, cacheKey, cached }) {
  const started = Date.now()

  if (cached) {
    startSse(res)
    writeSse(res, { delta: cached.text })
    writeSse(res, {
      done: true, provider: cached.provider, model: cached.model,
      elapsedMs: Date.now() - started, cached: true,
    })
    res.end()
    return
  }

  const route = await pickRoute(ctx)
  startSse(res)
  writeSse(res, { meta: true, provider: route.provider, model: route.model })

  // DeepSeek 偶发返回空字串：空返回时重试一次，避免把空结果丢给用户。
  // 重试安全：只有没写过任何 delta 时才走这里。
  let lastError = ''
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let out = ''
    let failure
    const stream = ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      temperature: 0.2,
      maxTokens: 2048,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') {
        out += chunk.text
        writeSse(res, { delta: chunk.text })
      } else if (chunk.type === 'finish') {
        if (chunk.reason?.kind === 'error') failure = chunk.reason.failure
        else if (chunk.reason?.kind === 'aborted') failure = { message: '请求被取消' }
      }
    }
    if (failure) { lastError = failure.message || '模型调用失败'; break }
    const trimmed = out.trim()
    if (trimmed) {
      if (cacheKey) cachePut(cacheKey, { text: trimmed, provider: route.provider, model: route.model })
      writeSse(res, {
        done: true, provider: route.provider, model: route.model,
        elapsedMs: Date.now() - started, cached: false,
      })
      res.end()
      return
    }
    ctx.logger?.warn?.('paper-reader: empty model answer, retrying (attempt %d)', attempt)
  }
  writeSse(res, { error: lastError || '模型没有返回内容（已自动重试一次）' })
  res.end()
}

function sameOrigin(ctx, req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).origin === ctx.webServer.getOrigin()
  } catch {
    return false
  }
}

export function apply(ctx) {
  const organizer = createAutoOrganizer(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/paper-reader',
    handler: async (req, res) => {
      const url = new URL(req.url, 'http://localhost')
      const route = url.pathname.replace(/^\/paper-reader/, '') || '/'

      if (route === '/library') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: 'origin rejected' })
        try {
          return sendJson(res, 200, {
            ok: true,
            dir: PAPERS_DIR,
            papers: await listPapers(),
            groups: await listGroups(),
          })
        } catch (error) {
          return sendJson(res, 200, {
            ok: true, dir: PAPERS_DIR, papers: [], groups: [],
            error: error?.code === 'ENOENT' ? '论文库目录不存在' : (error?.message ?? String(error)),
          })
        }
      }

      if (route === '/organize') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: 'origin rejected' })
        try {
          const result = await organizer.organizeOnce()
          return sendJson(res, 200, Object.assign({ ok: true }, result))
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      }

      if (route === '/create-group') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: 'origin rejected' })
        try {
          const body = await readJson(req)
          const group = await createGroup(body.name)
          return sendJson(res, 200, { ok: true, group })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
        }
      }

      if (route === '/move') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: 'origin rejected' })
        try {
          const body = await readJson(req)
          const moved = await movePaper(body.file, typeof body.group === 'string' ? body.group : '')
          return sendJson(res, 200, { ok: true, moved })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
        }
      }

      if (route !== '/translate' && route !== '/explain') {
        return sendJson(res, 404, { ok: false, error: 'not found' })
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
      if (!sameOrigin(ctx, req)) return sendJson(res, 403, { ok: false, error: 'origin rejected' })

      try {
        const body = await readJson(req)
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text) return sendJson(res, 400, { ok: false, error: '缺少 text' })
        if (text.length > MAX_TEXT) {
          return sendJson(res, 413, {
            ok: false,
            error: `选中文本过长（${text.length} 字符，上限 ${MAX_TEXT}），请分段处理`,
          })
        }

        const mode = route === '/explain' ? 'explain' : 'translate'
        const cacheKey = `${mode}:${text}`
        const cached = cacheGet(cacheKey)
        const glossary = await glossaryBlock()
        const system = (mode === 'explain' ? EXPLAIN_PROMPT : TRANSLATE_PROMPT) + glossary
        await streamAnswer(ctx, res, { system, text, cacheKey, cached })
      } catch (error) {
        ctx.logger?.warn?.('paper-reader failed: %s', error?.message ?? error)
        if (res.headersSent) {
          try {
            writeSse(res, { error: error?.message ?? String(error) })
            res.end()
          } catch { /* socket already gone */ }
        } else {
          sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        }
      }
    },
  }))

}
