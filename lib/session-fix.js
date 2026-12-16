/**
 * 会话修复的核心逻辑，供 `/chat-fix` 命令使用。
 *
 * 三条安全约定：
 *   1. 只读写 `~/.dsh/sessions/` 下的会话日志，绝不碰 workspace.json / cordis.patch.yml；
 *   2. 任何写入前，先备份到该会话目录下的 `.backups/`；
 *   3. 写完后做结构自检（seq 连续、受保护的头、轮次连续、引用不悬空），不通过就报错。
 *
 * 与 `tools/session-tool.mjs` 的关系：规则相同（预算式保留思维链、工具结果占位、
 * 预设改 chat、超预算截断）。CLI 保留独立实现是为了不冒险改动已验证的工具；
 * 若将来统一，以本文件为准。
 *
 * @module dsh-chat-continue/session-fix
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
export const PLACEHOLDER_TEXT = '（此处原有联网搜索/工具输出，已省略以节省上下文。）'
const PLACEHOLDER = PLACEHOLDER_TEXT

/** 上下文窗口（deepseek-flash）。命令里只用来估算占用百分比。 */
export const CONTEXT_WINDOW = 1048576
/** 中文约 1.27 字符/token（实测：估算 947K vs API 报 989,717）。 */
export const CHARS_PER_TOKEN = 1.278
/** 修完后希望停留的字符预算（约 900K tokens）。 */
export const DEFAULT_BUDGET_CHARS = 1_140_000
/** 保留多少字符的近期思维链作为语言先例。 */
export const DEFAULT_REASONING_BUDGET = 120_000
/** 体积超过这个值的会话才列为候选。 */
const CANDIDATE_MIN_BYTES = 900 * 1024

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** 工作区路径 → 会话目录名。 */
export function encodeDir(p) {
  let out = ''
  for (const ch of p) {
    if (ch === ':') continue
    if (ch === '\\' || ch === '/') { out += '-'; continue }
    if (/[A-Za-z0-9._-]/.test(ch)) { out += ch; continue }
    out += '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
  }
  return '--' + out + '--'
}

export function readLog(file) {
  const buf = fs.readFileSync(file)
  const starts = []
  let i = buf.indexOf(MAGIC)
  while (i >= 0) { starts.push(i); i = buf.indexOf(MAGIC, i + 1) }
  if (starts.length === 0) throw new Error('不是 zstd 会话日志')
  const frames = starts.map((s, k) => zstdDecompressSync(buf.subarray(s, k + 1 < starts.length ? starts[k + 1] : buf.length)).toString('utf8'))
  const lines = frames.join('').split('\n').filter(Boolean)
  return { headerText: lines[0], header: JSON.parse(lines[0]), events: lines.slice(1).map((l) => JSON.parse(l)) }
}

export function encode(headerText, events) {
  const options = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${headerText}\n`), options),
    zstdCompressSync(Buffer.from(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`), options),
  ])
}

function contentChars(event) {
  const content = Array.isArray(event.data?.content) ? event.data.content
    : Array.isArray(event.data?.message?.content) ? event.data.message.content : []
  return content.reduce((sum, block) => sum + (block.text ?? '').length, 0)
}

/** 重建 surface（按 surfaceOp 折叠），返回当前可见事件的 seq 列表。 */
export function surfaceSeqs(events) {
  const surface = []
  for (const event of events) {
    if (!SURFACE.has(event.type)) continue
    const op = event.surfaceOp
    if (!op || op === 'append' || op.op === 'append') { surface.push(event.seq); continue }
    const from = surface.indexOf(op.startSeq)
    const to = surface.indexOf(op.endSeq)
    if (from < 0 || to < from) continue
    surface.splice(from, to - from + 1, event.seq)
  }
  return surface
}

/** surface 的字符总量与思维链占比。 */
export function measure(events) {
  const bySeq = new Map(events.map((e) => [e.seq, e]))
  let chars = 0
  let reasoning = 0
  let tool = 0
  for (const seq of surfaceSeqs(events)) {
    const event = bySeq.get(seq)
    if (!event) continue
    const content = Array.isArray(event.data?.content) ? event.data.content
      : Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    for (const block of content) {
      const length = (block.text ?? '').length
      chars += length
      if (block.type === 'reasoning') reasoning += length
      if (event.type === 'tool/result') tool += length
    }
  }
  return { chars, reasoning, tool, tokens: Math.round(chars / CHARS_PER_TOKEN) }
}

/** 结构自检：seq 连续、受保护的头、轮次连续、surface 引用不悬空。 */
export function checkStructure(events, header) {
  const problems = []
  let expectedTurn = 1
  const surface = []
  let head
  events.forEach((event, index) => {
    if (event.seq !== index) problems.push(`seq 不连续（第 ${index} 条是 ${event.seq}）`)
    if (event.type === 'turn/start') {
      if (event.data.turn !== expectedTurn) problems.push(`轮次不连续（第 ${event.seq} 条应为 ${expectedTurn}）`)
      expectedTurn += 1
    }
    if (!SURFACE.has(event.type)) return
    const op = event.surfaceOp
    if (!op || op === 'append' || op.op === 'append') {
      if (event.type === 'system/message' && surface.length === 0) head = event.seq
      surface.push(event.seq)
      return
    }
    const from = surface.indexOf(op.startSeq)
    const to = surface.indexOf(op.endSeq)
    if (from < 0 || to < from) problems.push(`surface 替换指向了不存在的区间（第 ${event.seq} 条）`)
    else surface.splice(from, to - from + 1, event.seq)
  })
  // 只要有 system/message，第一条 surface 就必须是它——持久层称之为"受保护的头"。
  // 实测：副本首条 surface 是 user/message 时，DSH 加载报
  // "system/message requires a protected first surface head"。
  const hasSystemMessage = events.some((event) => event.type === 'system/message')
  const firstSurface = events.find((event) => event.seq === surface[0])
  if (hasSystemMessage && (!firstSurface || firstSurface.type !== 'system/message')) {
    problems.push('受保护的系统头必须是第一条 surface 事件')
  }
  // sourceEventSeqs 必须指向更早且不重复的位置（持久层的硬性要求）。
  events.forEach((event, index) => {
    if (!Array.isArray(event.sourceEventSeqs)) return
    if (new Set(event.sourceEventSeqs).size !== event.sourceEventSeqs.length) {
      problems.push(`第 ${index} 条的 sourceEventSeqs 有重复`)
    }
    for (const seq of event.sourceEventSeqs) {
      if (typeof seq !== 'number' || seq >= index) {
        problems.push(`第 ${index} 条的 sourceEventSeqs 指向了不更早的位置`)
        break
      }
    }
  })
  if (header.isSeeded === true) {
    const inherited = events.some((e) => e.type === 'session/end-seed' && e.data && e.data.inherited === true)
    if (!inherited) problems.push('种子会话缺少 inherited 标记')
  }
  return problems
}

/**
 * 读运行时的真实上下文大小（投影缓存里的 contextPressure）。
 *
 * 为什么优先用它：我们自己按字符估算会**明显偏高**（实测某会话估算 1.38M，
 * 运行时记录 586K，差 2.4 倍）。缓存不存在或过期时返回 undefined，调用方退回估算。
 */
export function readContextPressure(id, root = dshHome()) {
  const file = path.join(root, 'storages', 'session_projcache', 'sessions', `${id}.json`)
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    const rows = state?.record?.rows ?? {}

    // 最准：上一次请求的真实用量（API 报回来的 input + cacheRead）
    const usage = rows.tokenMeasurement?.val?.anchor?.usage
    if (usage && (typeof usage.inputTokens === 'number' || typeof usage.cacheReadTokens === 'number')) {
      const total = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
      if (total > 0) return { tokens: total, contextWindow: rows.contextPressure?.val?.contextWindow ?? CONTEXT_WINDOW, source: '实测(用量)' }
    }

    // 次之：运行时估算的压力值
    const pressure = rows.contextPressure?.val
    if (pressure && typeof pressure.pressureTokens === 'number' && pressure.pressureTokens > 0) {
      return { tokens: pressure.pressureTokens, contextWindow: pressure.contextWindow ?? CONTEXT_WINDOW, source: '实测(压力)' }
    }
    return undefined
  } catch { return undefined }
}

/** 列出体积偏大的会话（只读 header，不解压全部帧的正文）。 */
export function listCandidates(root = dshHome()) {
  const sessionsRoot = path.join(root, 'sessions')
  const found = []
  if (!fs.existsSync(sessionsRoot)) return found
  for (const workspace of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    const workspacePath = path.join(sessionsRoot, workspace.name)
    for (const session of fs.readdirSync(workspacePath, { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      const file = path.join(workspacePath, session.name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      const bytes = fs.statSync(file).size
      if (bytes < CANDIDATE_MIN_BYTES) continue
      let title = ''
      let preset = ''
      try {
        const log = readLog(file)
        title = log.events.find((e) => e.type === 'session/title')?.data?.title ?? ''
        preset = log.header.agentPreset ?? '(默认)'
      } catch { title = '（无法读取）' }
      found.push({ id: session.name, title, preset, bytes, file })
    }
  }
  return found.sort((a, b) => b.bytes - a.bytes)
}

/** 只读体检：报告体积、可摘的思维链、可压的工具输出。 */
export function inspect(file) {
  const log = readLog(file)
  const before = measure(log.events)
  const reasoningBlocks = log.events.filter((e) => e.type === 'assistant/message'
    && (e.data?.message?.content ?? []).some((b) => b.type === 'reasoning'))
  return { before, reasoningMessages: reasoningBlocks.length, preset: log.header.agentPreset ?? '(默认)' }
}

/**
 * 执行修复：摘思维链（按预算保留近期）→ 压工具结果 → 预设改 chat → 必要时截断。
 * 调用前必须确认目标会话没有被 DSH 打开（命令侧会拦截当前会话）。
 * @returns 动作记录与修后体积。
 */
export function applyFix(file, options = {}) {
  const preset = options.preset ?? 'chat'
  const reasoningBudget = options.reasoningBudget ?? DEFAULT_REASONING_BUDGET
  const budgetChars = options.budgetChars ?? DEFAULT_BUDGET_CHARS
  const log = readLog(file)
  const events = log.events
  const actions = []

  // 1) 思维链：从最近往前按预算保留
  const assistant = []
  events.forEach((event, index) => { if (event.type === 'assistant/message') assistant.push(index) })
  const keep = new Set()
  let used = 0
  for (let i = assistant.length - 1; i >= 0; i -= 1) {
    const content = events[assistant[i]].data?.message?.content
    if (!Array.isArray(content)) continue
    const size = content.filter((b) => b.type === 'reasoning').reduce((s, b) => s + (b.text ?? '').length, 0)
    if (size === 0) continue
    if (keep.size > 0 && used + size > reasoningBudget) break
    keep.add(assistant[i])
    used += size
  }
  let stripped = 0
  events.forEach((event, index) => {
    if (event.type !== 'assistant/message') return
    const content = event.data?.message?.content
    if (!Array.isArray(content)) return
    if (!content.some((b) => b.type === 'reasoning')) return
    if (keep.has(index)) return
    event.data.message.content = content.filter((b) => b.type !== 'reasoning')
    if (event.data.message.source && 'replayState' in event.data.message.source) delete event.data.message.source.replayState
    stripped += 1
  })
  if (stripped > 0) actions.push(`摘除思维链 ${stripped} 条（保留最近 ${keep.size} 条，共 ${used.toLocaleString()} 字符）`)

  // 2) 工具结果压成占位
  let trimmed = 0
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const holder = Array.isArray(event.data?.content) ? event.data : event.data?.message
    if (!holder || !Array.isArray(holder.content)) continue
    const total = holder.content.reduce((s, b) => s + (b.text ?? '').length, 0)
    if (total <= PLACEHOLDER.length) continue
    holder.content = [{ type: 'text', text: PLACEHOLDER }]
    trimmed += 1
  }
  if (trimmed > 0) actions.push(`压缩工具输出 ${trimmed} 条`)

  // 3) 预设
  let headerText = log.headerText
  const header = { ...log.header }
  if (header.agentPreset !== preset) {
    header.agentPreset = preset
    headerText = /"agentPreset"\s*:/.test(headerText)
      ? headerText.replace(/"agentPreset"\s*:\s*(?:"[^"]*"|null)/, `"agentPreset":${JSON.stringify(preset)}`)
      : headerText.replace(/\}\s*$/, `,"agentPreset":${JSON.stringify(preset)}}`)
    actions.push(`预设 → ${preset}`)
  }

  // 4) 仍然超预算就截断（只保留最近原文）
  let finalEvents = events
  let finalHeader = header
  let finalHeaderText = headerText
  const afterMeasure = measure(events)
  // 如果运行时报告过真实用量、且远低于窗口，就不要按字符估算去截断——
  // 字符估算在混有英文/代码的会话里会偏高 1.7~2.4 倍，按它截断等于白扔历史。
  const runtimeTokens = options.runtimeTokens
  const safeByRuntime = typeof runtimeTokens === 'number' && runtimeTokens > 0
    && runtimeTokens < CONTEXT_WINDOW * 0.9
  if (!safeByRuntime && afterMeasure.chars > budgetChars) {
    const cut = truncateTo(events, budgetChars, header)
    finalEvents = cut.events
    finalHeader = cut.header
    finalHeaderText = cut.headerText
    actions.push(`截断：保留第 ${cut.fromTurn} 轮起共 ${cut.events.length} 个事件（更早的历史丢失）`)
  }

  const problems = checkStructure(finalEvents, finalHeader)
  if (problems.length > 0) {
    return { ok: false, actions, problems }
  }

  // 备份 + 写入
  const dir = path.dirname(file)
  const backupDir = path.join(dir, '.backups')
  fs.mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = path.join(backupDir, `session.v4.jsonl.zstd.${stamp}.before-chatfix`)
  fs.copyFileSync(file, backup)

  const tmp = `${file}.chatfix`
  fs.writeFileSync(tmp, encode(finalHeaderText, finalEvents))
  fs.renameSync(tmp, file)

  // 关键：投影缓存里存着旧内容，DSH 启动时会按"检查点 + 回放"恢复它，
  // 因此改了日志却不删缓存，等于白改（seq 没变，回放看不出内容差异）。
  const sessionId = path.basename(dir)
  const cacheFile = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  let cacheDropped = false
  try {
    if (fs.existsSync(cacheFile)) { fs.rmSync(cacheFile); cacheDropped = true }
  } catch { cacheDropped = false }
  if (cacheDropped) actions.push('已清除投影缓存（否则 DSH 会继续用旧内容）')

  const after = measure(finalEvents)
  return { ok: true, actions, backup, cacheDropped, before: afterMeasure, after }
}

/**
 * 截断到字符预算：保留最近若干整轮，重排轮次、清 isSeeded、补标题与 end-seed。
 * 重建后的日志没有 inherited 标记，所以必须把 isSeeded 置 false，否则持久层会拒收。
 */
function truncateTo(events, budgetChars, sourceHeader) {
  let accumulated = 0
  let cutIndex = 0
  let fromTurn = 1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (['user/message', 'assistant/message', 'system/message'].includes(event.type)) accumulated += contentChars(event)
    if (event.type === 'turn/start' && accumulated <= budgetChars) { cutIndex = i; fromTurn = event.data.turn }
  }
  const baseTurn = fromTurn
  const kept = events.slice(cutIndex).filter((event) => !event.type.startsWith('compaction/')
    && !event.type.startsWith('session-log-deepseek/')
    && event.type !== 'session/title' && event.type !== 'session/end-seed'
    && !(event.type === 'user/message' && event.surfaceOp && event.surfaceOp.op === 'replace'))

  const out = []
  let seq = 0
  let headDone = false
  const now = Date.now()
  const push = (type, data, extra = {}) => out.push({ type, data, seq: seq++, time: now, ...extra })
  for (const event of kept) {
    const data = { ...(event.data ?? {}) }
    if (typeof data.turn === 'number') data.turn = data.turn - baseTurn + 1
    const extra = {}
    if (event.surfaceOp !== undefined) extra.surfaceOp = event.surfaceOp
    push(event.type, data, extra)
    if (!headDone && event.type === 'step/start') {
      push('system/message', {
        turn: 1, step: 1,
        message: { id: `sys-${now}`, role: 'system', content: [], source: { kind: 'system-prompt' } },
      }, { surfaceOp: 'append' })
      headDone = true
    }
  }
  const title = events.find((e) => e.type === 'session/title')?.data?.title ?? '导入的对话'
  push('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  push('session/end-seed', {})

  const header = { ...sourceHeader, isSeeded: false }
  delete header.inheritedEventCount
  return { events: out, fromTurn, header, headerText: JSON.stringify(header) }
}
