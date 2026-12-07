/**
 * dsh-ask-aside — host half.
 *
 * 这个插件的工作几乎全在客户端（划词浮层 + 右侧栏「问答」tab，见 lib/client.js）。
 * 宿主侧只做两件事：
 *   1. 让 client 半随 profile 一起下发（dsh.client 声明 + 本文件被 patch 引入）；
 *   2. 把「主对话 → 侧线会话」的映射落盘，这样重启之后仍能认回同一条侧线，
 *      不会每问一次就在左栏堆一条新会话。
 *
 * 路由（全部 loopback，无需鉴权）：
 *   GET  /dsh-ask-aside/api/status        插件状态
 *   GET  /dsh-ask-aside/api/map           读取映射
 *   POST /dsh-ask-aside/api/map           写入一条映射 { parent, side, strategy, retired? }
 *   GET  /dsh-ask-aside/api/progress?session=<id>
 *                                         读 $DSH_HOME/dsh-progress.json（agent 上报的任务进度），
 *                                         按会话过滤并丢掉过期数据。面板顶部的进度条带用它；
 *                                         装了 dsh-progress-widget 时客户端优先读那个插件的
 *                                         /dsh-progress/status（字段更全，含自动阶段），这条只是兜底。
 *   POST /dsh-ask-aside/api/side          旁支护栏 { sessionId, action: 'harden' | 'detach' | 'retire' | 'trace' | 'remember' }
 *                                         harden：只读沙箱 + 暂停继承来的 goal；
 *                                         detach：把它移出工作区分组（客户端目前不自动调，留给需要时用）；
 *                                         retire：归档（任何唤醒都进不来）+ 移出分组 + 清映射。见 hardenSide/retireSide。
 *                                         trace：客户端写一行事件流诊断（~/.dsh/dsh-ask-aside-trace.jsonl）；
 *                                         remember：把最近一次问答落成 Markdown（~/.dsh/dsh-ask-aside-last-answer.md）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-ask-aside'
export const inject = ['webServer']

const HERE = dirname(fileURLToPath(import.meta.url))
const ROUTE = '/dsh-ask-aside/api'
const MAX_BODY = 64 * 1024
/**
 * 会话 id 的形状：字母数字开头，其余只许 `-_ . :`（DSH 的 uuid 与 `session-<uuid>` 都满足）。
 * 这条正则同时是「写进映射文件的字符白名单」——客户端会把 id 拼进 CSS 选择器，
 * 放过引号/大括号就等于让对方往我们的界面里注入样式。
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/
/** 映射表上限：超了按 at 淘汰最旧的，避免跨站请求把文件撑爆。 */
const MAX_ENTRIES = 512
/** 一条映射里最多记多少条退休 id。 */
const MAX_RETIRED = 32

function version() {
  try {
    return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version
  } catch {
    return 'unknown'
  }
}

function stateDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return home
}

function mapFile() {
  return join(stateDir(), 'dsh-ask-aside-map.json')
}

function isSessionId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

function readMap() {
  try {
    const parsed = JSON.parse(readFileSync(mapFile(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map = {}
    for (const [parent, value] of Object.entries(parsed)) {
      if (!isSessionId(parent)) continue
      if (value === null || typeof value !== 'object') continue
      const side = isSessionId(value.side) ? value.side : ''
      if (side === '') continue
      const retired = Array.isArray(value.retired)
        ? value.retired.filter((id) => isSessionId(id)).slice(-MAX_RETIRED)
        : []
      map[parent] = {
        side,
        strategy: value.strategy === 'quote' ? 'quote' : 'inherit',
        at: typeof value.at === 'number' ? value.at : 0,
        ...(retired.length > 0 ? { retired } : {})
      }
    }
    return map
  } catch {
    return {}
  }
}

/** 超出上限时淘汰 at 最小的几条（新写入的 at 最大，不会被自己挤掉）。 */
function pruneMap(map) {
  const entries = Object.entries(map)
  if (entries.length <= MAX_ENTRIES) return map
  entries.sort((left, right) => (Number(left[1].at) || 0) - (Number(right[1].at) || 0))
  const kept = {}
  for (const [parent, value] of entries.slice(entries.length - MAX_ENTRIES)) kept[parent] = value
  return kept
}

function writeMap(map) {
  const file = mapFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(map, null, 2), 'utf8')
  renameSync(temp, file)
}

/* ------------------------------------------------------------------ */
/* 侧线诊断（客户端把事件流的开/快照/出错写一行到宿主，便于事后定位）  */
/* ------------------------------------------------------------------ */

const TRACE_MAX_BYTES = 256 * 1024
const TRACE_MAX_FIELD = 400

function traceFile() {
  return join(stateDir(), 'dsh-ask-aside-trace.jsonl')
}

/** 只收标量/短字符串：诊断文件不该成为任意内容的落盘通道。 */
function traceField(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return value.length > TRACE_MAX_FIELD ? `${value.slice(0, TRACE_MAX_FIELD)}…` : value
  return null
}

function appendTrace(sessionId, kind, detail) {
  const file = traceFile()
  try {
    mkdirSync(dirname(file), { recursive: true })
    try {
      if (readFileSync(file).length > TRACE_MAX_BYTES) renameSync(file, `${file}.1`)
    } catch {
      // 文件还不存在：第一次写。
    }
    const fields = {}
    if (detail !== null && typeof detail === 'object' && !Array.isArray(detail)) {
      for (const [key, value] of Object.entries(detail).slice(0, 12)) {
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(key)) continue
        fields[key] = traceField(value)
      }
    }
    const line = JSON.stringify({ at: new Date().toISOString(), session: sessionId, kind, ...fields })
    writeFileSync(file, `${line}\n`, { encoding: 'utf8', flag: 'a' })
  } catch (error) {
    console.warn('[dsh-ask-aside] 写诊断失败：', error)
  }
}

/* ------------------------------------------------------------------ */
/* 侧栏对话记录（面板被宿主卸掉也不丢：重新挂载时从宿主回填）           */
/* ------------------------------------------------------------------ */

const TRANSCRIPT_MAX_PARENTS = 32
const TRANSCRIPT_MAX_ROWS = 120
const TRANSCRIPT_MAX_TEXT = 8000

function transcriptFile() {
  return join(stateDir(), 'dsh-ask-aside-transcript.json')
}

function isRow(value) {
  return value !== null && typeof value === 'object' &&
    (value.role === 'user' || value.role === 'assistant') &&
    typeof value.text === 'string'
}

function readTranscript() {
  try {
    const parsed = JSON.parse(readFileSync(transcriptFile(), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map = {}
    for (const [parent, value] of Object.entries(parsed)) {
      if (!isSessionId(parent)) continue
      if (value === null || typeof value !== 'object' || !Array.isArray(value.rows)) continue
      const rows = value.rows.filter(isRow).slice(-TRANSCRIPT_MAX_ROWS).map((row) => ({
        role: row.role,
        text: row.text.slice(0, TRANSCRIPT_MAX_TEXT)
      }))
      if (rows.length === 0) continue
      map[parent] = { at: typeof value.at === 'number' ? value.at : 0, rows }
    }
    return map
  } catch {
    return {}
  }
}

function writeTranscript(map) {
  const file = transcriptFile()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(map, null, 2), 'utf8')
  renameSync(temp, file)
}

/**
 * 记住某个主会话的侧栏问答。面板被宿主卸载/重挂时，客户端用它把内容原样回填——
 * 「答案出来一闪就没了」至少不会再丢内容。
 */
function rememberTranscript(parentId, rows) {
  const map = readTranscript()
  const cleaned = rows.filter(isRow).slice(-TRANSCRIPT_MAX_ROWS).map((row) => ({
    role: row.role,
    text: row.text.slice(0, TRANSCRIPT_MAX_TEXT)
  }))
  if (cleaned.length === 0) return
  map[parentId] = { at: Date.now(), rows: cleaned }
  const kept = Object.entries(map)
    .sort((left, right) => (right[1].at || 0) - (left[1].at || 0))
    .slice(0, TRANSCRIPT_MAX_PARENTS)
  writeTranscript(Object.fromEntries(kept))
}

/* ------------------------------------------------------------------ */
/* 任务进度（agent 上报协议，见 dsh-progress-widget 的 dsh-progress.json） */
/* ------------------------------------------------------------------ */

/** running 的任务超过这么久没更新就不显示了（别把上次会话的残留当成正在跑）。 */
const PROGRESS_STALE_MS = 10 * 60 * 1000
/** 已结束的任务在面板上留多久。 */
const PROGRESS_DONE_MS = 2 * 60 * 1000

function progressFile() {
  return join(stateDir(), 'dsh-progress.json')
}

/** 与 dsh-progress-tab 插件共用的多任务文件：写一次，tab 和这里的顶部进度带都能看到。 */
function progressTabFile() {
  return join(stateDir(), 'dsh-progress-tab.json')
}

function textOf(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function intOf(value, min, max) {
  const number = Math.round(Number(value))
  if (!Number.isFinite(number)) return min
  return Math.max(min, Math.min(max, number))
}

/** 把一份上报（不管来自哪个文件）规范化成面板能直接用的形状；过期/结束太久返回 null。 */
function normalizeProgressTask(parsed, source) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  const status = typeof parsed.status === 'string' ? parsed.status : 'running'
  const now = Date.now()
  const startedAt = Number(parsed.startedAt) || 0
  const updatedAt = Number(parsed.updatedAt) || startedAt
  const endedAt = Number(parsed.endedAt) || 0
  const finished = status === 'done' || status === 'failed' || status === 'cancelled'
  if (finished) {
    if (endedAt > 0 && now - endedAt > PROGRESS_DONE_MS) return null
  } else if (updatedAt > 0 && now - updatedAt > PROGRESS_STALE_MS) {
    return null
  }

  const stages = Array.isArray(parsed.stages)
    ? parsed.stages.filter((stage) => typeof stage === 'string' && stage.trim() !== '').slice(0, 8).map((stage) => textOf(stage, 40))
    : []
  return {
    id: typeof parsed.id === 'string' ? parsed.id : '',
    source,
    task: textOf(parsed.task, 60),
    project: textOf(parsed.project, 40),
    session: typeof parsed.session === 'string' ? parsed.session : '',
    stages,
    current: intOf(parsed.current, 0, Math.max(0, stages.length - 1)),
    pct: intOf(parsed.pct, 0, 100),
    action: textOf(parsed.action, 120),
    issue: textOf(parsed.issue !== undefined ? parsed.issue : parsed.cause, 120),
    etaMin: intOf(parsed.etaMin, 0, 600),
    status,
    steps: intOf(parsed.steps, 0, 9999),
    startedAt,
    updatedAt,
    endedAt
  }
}

/** `<DSH_HOME>/dsh-progress.json`：进度插件/agent 的单条上报格式。 */
function readProgress() {
  try {
    return normalizeProgressTask(JSON.parse(readFileSync(progressFile(), 'utf8')), 'report')
  } catch {
    return null
  }
}

/**
 * `<DSH_HOME>/dsh-progress-tab.json`：dsh-progress-tab 插件用的多任务格式，
 * `{ tasks: [...] }` 或裸数组。用同一个文件，写一次两处（tab 和这里的顶部进度带）都看得到。
 */
function readProgressTabTasks() {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(progressTabFile(), 'utf8'))
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.tasks) ? parsed.tasks : [])
  const tasks = []
  for (const item of list) {
    const task = normalizeProgressTask(item, 'tab')
    if (task !== null) tasks.push(task)
  }
  return tasks
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('body-too-large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * 这些路由没有鉴权（宿主的 handler 路由本身也不带鉴权，见 dsh-host-webserver），
 * 所以至少挡住「不是本页面发来的请求」：
 *   - `Sec-Fetch-Site` 只能是 same-origin / none（直接开地址栏时是 none）；
 *   - 带了 `Origin` 就必须和 `Host` 一致（同源 POST 会带 Origin，跨站简单请求也带，但不同源）。
 * 浏览器不给这些头（老浏览器 / 非浏览器客户端）时放行——本机进程本来就能直接读文件。
 */
function isTrustedRequest(req) {
  const headers = req.headers || {}
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') return false
  const origin = headers.origin
  if (typeof origin === 'string' && origin !== '') {
    const host = headers.host
    if (typeof host !== 'string' || host === '') return false
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

/** 写请求只收 JSON：`text/plain` 正是跨站「简单请求」免预检的挡箭牌。 */
function isJsonRequest(req) {
  const type = req.headers && req.headers['content-type']
  return typeof type === 'string' && type.split(';')[0].trim().toLowerCase() === 'application/json'
}

/** 取一个可选服务：宿主没装/还没起时返回 undefined，不抛。 */
function service(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ */
/* 旁支护栏：只读 + 停目标 + 不出现在分组里 + 关掉就归档               */
/* ------------------------------------------------------------------ */

/** 把会话从它所在的工作区分组里摘掉（不改目录、不删日志，只是不再列在这一组里）。 */
async function detachFromWorkspaces(ctx, sessionId) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') return false
  let detached = false
  let workspaces
  try {
    workspaces = registry.list()
  } catch (error) {
    console.warn('[dsh-ask-aside] 读取工作区列表失败：', error)
    return false
  }
  for (const workspace of workspaces) {
    try {
      if (workspace === null || workspace === undefined) continue
      if (!Array.isArray(workspace.sessionIds) || workspace.sessionIds.indexOf(sessionId) === -1) continue
      if (typeof workspace.detachSession === 'function') {
        await workspace.detachSession(sessionId)
        detached = true
      }
    } catch (error) {
      console.warn('[dsh-ask-aside] 把旁支移出工作区分组失败：', error)
    }
  }
  return detached
}

/**
 * 把一个 fork 出来的旁支钉成「只读旁支」。
 *
 * 这里不靠提示词，靠宿主自己的三条硬机制：
 *   1. `permissionPresets` 的 `read-only` 预设 → 往会话写 `sandbox/mode: read-only`
 *      与 `approval: ask`；执行器（bash/pwsh/fs）在**每次调用时**按会话解析该模式，
 *      所以写操作会被沙箱直接拒绝，跟模型想不想干无关。
 *   2. 继承来的 goal 一律 `pause`：goal 的自动续轮由此停掉（fork 时本来就被 disarm，
 *      这里把持久 phase 也钉死，防止模型自己 `update_goal resume`）。
 *   3. 从 workspace 分组里摘掉：**不在 harden 里做**。2026-12-05 18:12 那次，
 *      答完 0.25 秒后把它摘出分组，紧接着面板就在 18:13:31 被一轮销毁波及（见下方 retire），
 *      按「动了会话所处环境」这条嫌疑，摘分组与答完后的列表抖动都不再自动发生。
 *      现在只在 retire（关面板销毁）时摘。
 * 任何一步拿不到就如实回报，调用方据此决定要不要退化成「只看引文」。
 */
async function hardenSide(ctx, sessionId) {
  const result = { live: false, readOnly: false, goal: 'none', detached: false }
  const sessions = service(ctx, 'sessions')
  const session = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (session === undefined) return result
  result.live = true

  const presets = service(ctx, 'permissionPresets')
  if (presets !== undefined && typeof presets.set === 'function' && Array.isArray(presets.names) && presets.names.indexOf('read-only') >= 0) {
    try {
      presets.set(session, 'read-only')
      result.readOnly = true
    } catch (error) {
      console.warn('[dsh-ask-aside] 切换只读预设失败，试直接写 sandbox/mode：', error)
    }
  }
  if (!result.readOnly && typeof session.append === 'function') {
    // 与 permissionPresets 内部同一条写路径：`sandbox/mode` 事件本身就是开关。
    try {
      session.append('sandbox/mode', { mode: 'read-only' })
      result.readOnly = true
    } catch (error) {
      console.warn('[dsh-ask-aside] 写 sandbox/mode 失败（旁支可能仍有写权限）：', error)
    }
  }

  const agents = service(ctx, 'agents')
  const goals = service(ctx, 'goals')
  const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  if (agent !== undefined && goals !== undefined && typeof goals.get === 'function' && typeof goals.pause === 'function') {
    try {
      const goal = goals.get(agent)
      if (goal === undefined || goal === null) result.goal = 'none'
      else if (goal.phase === 'active') {
        goals.pause(agent, { id: goal.id, revision: goal.revision })
        result.goal = 'paused'
      } else result.goal = String(goal.phase)
    } catch (error) {
      result.goal = 'error'
      console.warn('[dsh-ask-aside] 暂停旁支继承的目标失败：', error)
    }
  }

  return result
}

/**
 * 销毁一个旁支：归档（归档集是所有分组界面的唯一可见性来源，且 agent 的
 * `agent/pre-step` 闸门会读它——归档之后任何唤醒都进不来，等于彻底停摆），
 * 顺手把映射里指向它的条目一起清掉。
 */
async function retireSide(ctx, sessionId) {
  const result = { archived: false, detached: false, mapCleared: false }
  result.detached = await detachFromWorkspaces(ctx, sessionId)
  const registry = service(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.archiveSession === 'function') {
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
      result.archived = true
    } catch (error) {
      console.warn('[dsh-ask-aside] 归档旁支失败：', error)
    }
  }

  try {
    const map = readMap()
    let changed = false
    for (const [parent, entry] of Object.entries(map)) {
      if (entry.side === sessionId) {
        delete map[parent]
        changed = true
        continue
      }
      if (Array.isArray(entry.retired) && entry.retired.indexOf(sessionId) !== -1) {
        entry.retired = entry.retired.filter((id) => id !== sessionId)
        if (entry.retired.length === 0) delete entry.retired
        changed = true
      }
    }
    if (changed) {
      writeMap(map)
      result.mapCleared = true
    }
  } catch (error) {
    console.warn('[dsh-ask-aside] 清理旁支映射失败：', error)
  }
  return result
}

/**
 * 把最近一次问答落一份 Markdown：面板万一被宿主整块卸掉，至少文字还能捞回来
 * （2026-12-05/06 连续几次「答案一闪而过」，用户根本没看清）。
 */
function rememberAnswer(sessionId, question, answer) {
  const file = join(stateDir(), 'dsh-ask-aside-last-answer.md')
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  const body = [
    '# 侧栏最近一次问答',
    '',
    `- 会话：\`${sessionId}\``,
    `- 时间：${stamp}`,
    '',
    '## 问',
    '',
    question === '' ? '（未记录）' : question,
    '',
    '## 答',
    '',
    answer,
    ''
  ].join('\n')
  try {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, body.slice(0, 64 * 1024), 'utf8')
    renameSync(temp, file)
  } catch (error) {
    console.warn('[dsh-ask-aside] 记录最近一次问答失败：', error)
  }
}

function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  })
  res.end(JSON.stringify(body))
}

export function apply(ctx) {
  const startedAt = new Date().toISOString()
  const pluginVersion = version()

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const method = (req.method ?? 'GET').toUpperCase()
        if (!isTrustedRequest(req)) {
          send(res, 403, { ok: false, error: 'cross-origin-forbidden' })
          return
        }

        if (url.pathname === `${ROUTE}/status`) {
          send(res, 200, { ok: true, name, version: pluginVersion, startedAt, route: ROUTE })
          return
        }

        if (url.pathname === `${ROUTE}/map` && method === 'GET') {
          send(res, 200, { ok: true, map: readMap() })
          return
        }

        if (url.pathname === `${ROUTE}/progress` && method === 'GET') {
          const wanted = url.searchParams.get('session') ?? ''
          // 三个来源合并：单条上报文件 + 与 dsh-progress-tab 共用的多任务文件。
          const tasks = []
          const reported = readProgress()
          if (reported !== null) tasks.push(reported)
          for (const task of readProgressTabTasks()) tasks.push(task)
          // 带了会话 id 的只认那条会话：别的窗口在跑，不该出现在这个面板上。
          const own = wanted === ''
            ? tasks
            : tasks.filter((task) => task.session === '' || task.session === wanted)
          send(res, 200, { ok: true, tasks: own })
          return
        }

        if (url.pathname === `${ROUTE}/transcript` && method === 'GET') {
          const parent = url.searchParams.get('parent') ?? ''
          if (!isSessionId(parent)) {
            send(res, 400, { ok: false, error: 'invalid-session-id' })
            return
          }
          const entry = readTranscript()[parent]
          send(res, 200, { ok: true, rows: entry === undefined ? [] : entry.rows })
          return
        }

        if (url.pathname === `${ROUTE}/map` && method === 'POST') {
          if (!isJsonRequest(req)) {
            send(res, 415, { ok: false, error: 'json-required' })
            return
          }
          const raw = await readBody(req)
          let payload
          try {
            payload = JSON.parse(raw === '' ? '{}' : raw)
          } catch {
            send(res, 400, { ok: false, error: 'bad-json' })
            return
          }
          const parent = payload && payload.parent
          const side = payload && payload.side
          if (!isSessionId(parent) || !isSessionId(side)) {
            send(res, 400, { ok: false, error: 'invalid-session-id' })
            return
          }
          const map = pruneMap(readMap())
          const previous = map[parent]
          const retired = new Set(previous && Array.isArray(previous.retired) ? previous.retired : [])
          if (previous && previous.side !== side) retired.add(previous.side)
          retired.delete(side)
          map[parent] = {
            side,
            strategy: payload.strategy === 'quote' ? 'quote' : 'inherit',
            at: Date.now(),
            ...(retired.size > 0 ? { retired: Array.from(retired).slice(-MAX_RETIRED) } : {})
          }
          writeMap(pruneMap(map))
          send(res, 200, { ok: true, entry: map[parent] })
          return
        }

        if (url.pathname === `${ROUTE}/side` && method === 'POST') {
          if (!isJsonRequest(req)) {
            send(res, 415, { ok: false, error: 'json-required' })
            return
          }
          const raw = await readBody(req)
          let payload
          try {
            payload = JSON.parse(raw === '' ? '{}' : raw)
          } catch {
            send(res, 400, { ok: false, error: 'bad-json' })
            return
          }
          const sessionId = payload && payload.sessionId
          if (!isSessionId(sessionId)) {
            send(res, 400, { ok: false, error: 'invalid-session-id' })
            return
          }
          if (payload.action === 'harden') {
            send(res, 200, { ok: true, ...await hardenSide(ctx, sessionId) })
            return
          }
          if (payload.action === 'detach') {
            // 第一轮答完之后才摘分组：答的过程里让它保持一个普通会话的身份。
            send(res, 200, { ok: true, detached: await detachFromWorkspaces(ctx, sessionId) })
            return
          }
          if (payload.action === 'retire') {
            send(res, 200, { ok: true, ...await retireSide(ctx, sessionId) })
            return
          }
          if (payload.action === 'remember') {
            const answer = typeof payload.answer === 'string' ? payload.answer.slice(0, 32 * 1024) : ''
            const rows = Array.isArray(payload.rows) ? payload.rows.filter(isRow) : []
            if (rows.length === 0 && answer.trim() === '') {
              send(res, 400, { ok: false, error: 'empty-answer' })
              return
            }
            const parent = isSessionId(payload.parentSessionId) ? payload.parentSessionId : sessionId
            if (rows.length > 0) rememberTranscript(parent, rows)
            if (answer.trim() !== '') {
              const question = typeof payload.question === 'string' ? payload.question.slice(0, 4 * 1024) : ''
              rememberAnswer(sessionId, question, answer)
            }
            send(res, 200, { ok: true, rows: rows.length })
            return
          }
          if (payload.action === 'trace') {
            const kind = typeof payload.kind === 'string' && /^[a-z][a-z0-9:-]{0,47}$/.test(payload.kind) ? payload.kind : ''
            if (kind === '') {
              send(res, 400, { ok: false, error: 'invalid-kind' })
              return
            }
            appendTrace(sessionId, kind, payload.detail)
            send(res, 200, { ok: true })
            return
          }
          send(res, 400, { ok: false, error: 'unknown-action' })
          return
        }

        send(res, 404, { ok: false, error: 'not-found' })
      } catch (error) {
        const message = String(error && error.message ? error.message : error)
        if (message === 'body-too-large') {
          send(res, 413, { ok: false, error: 'body-too-large' })
          return
        }
        send(res, 500, { ok: false, error: message })
      }
    }
  }), 'dsh-ask-aside: /dsh-ask-aside/api/{status,map}')
}