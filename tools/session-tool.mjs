#!/usr/bin/env node
/**
 * dsh-chat-preset session tool
 *
 * 三个子命令，都是"改前先备份、改后复验"：
 *
 *   validate <会话>           用 DSH 自己的格式校验器验一遍
 *   migrate  <会话>           把会话预设改成 chat（陪聊模式），并清掉投影缓存
 *   fix      <会话>           抢救超长/被污染的导入会话：
 *                               · 摘掉历史思维链（正文不动）
 *                               · 把过长的工具结果压成占位
 *                               · 删掉指向别的会话的投递标记
 *                               · 预设改成 chat
 *
 * <会话> 可以是会话 id（如 session-abcd… / a443142c-…），也可以是会话目录路径。
 *
 * 用法：
 *   node tools/session-tool.mjs migrate a443142c-2d12-4af7-a025-647efa71e8a6
 *   node tools/session-tool.mjs fix a443142c-2d12-4af7-a025-647efa71e8a6
 *   node tools/session-tool.mjs validate a443142c-2d12-4af7-a025-647efa71e8a6
 *
 * 所有操作都要求 DSH 已关闭（或至少那个会话没打开），否则宿主内存里的序号
 * 会和改过的文件对不上。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const SESSIONS_ROOT = path.join(DSH_HOME, 'sessions')
const CACHE_ROOT = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')
const presetIdx = process.argv.indexOf('--preset')
const DEFAULT_PRESET = presetIdx >= 0 ? process.argv[presetIdx + 1] : 'chat'
const PLACEHOLDER = '（此处原有较长的工具输出，已省略以节省上下文。）'
const TOOL_CHAR_BUDGET = 8192

// ---------------------------------------------------------------- 基础

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

/** 在一个会话 id 或目录路径里定位会话日志与 id。 */
function locate(target) {
  if (fs.existsSync(path.join(target, 'session.v4.jsonl.zstd'))) {
    return { dir: target, id: path.basename(target), file: path.join(target, 'session.v4.jsonl.zstd') }
  }
  const direct = path.join(SESSIONS_ROOT, target)
  if (fs.existsSync(direct)) {
    const file = path.join(direct, 'session.v4.jsonl.zstd')
    if (fs.existsSync(file)) return { dir: direct, id: target, file }
  }
  for (const workspace of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    const candidate = path.join(SESSIONS_ROOT, workspace.name, target)
    const file = path.join(candidate, 'session.v4.jsonl.zstd')
    if (fs.existsSync(file)) return { dir: candidate, id: target, file }
  }
  return fail(`找不到会话 ${target}（在 ${SESSIONS_ROOT} 下按 id 搜索不到）`)
}

function readLog(file) {
  const buffer = fs.readFileSync(file)
  const starts = []
  let index = buffer.indexOf(MAGIC)
  while (index >= 0) { starts.push(index); index = buffer.indexOf(MAGIC, index + 1) }
  if (starts.length === 0) fail('不是 zstd 会话日志')
  const frames = starts.map((start, i) =>
    zstdDecompressSync(buffer.subarray(start, i + 1 < starts.length ? starts[i + 1] : buffer.length)).toString('utf8'))
  const lines = frames.join('').split('\n').filter(Boolean)
  return {
    headerText: lines[0],
    header: JSON.parse(lines[0]),
    events: lines.slice(1).map((line) => JSON.parse(line)),
  }
}

function encode(headerText, events) {
  const options = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
  return Buffer.concat([
    zstdCompressSync(Buffer.from(`${headerText}\n`), options),
    zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`), options),
  ])
}

function backup(session, tag) {
  const dir = path.join(session.dir, '.backups')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const destination = path.join(dir, `${session.id}.${stamp}.${tag}.jsonl.zstd`)
  fs.copyFileSync(session.file, destination)
  return destination
}

function write(session, headerText, events) {
  const temporary = `${session.file}.fixing`
  fs.writeFileSync(temporary, encode(headerText, events))
  fs.renameSync(temporary, session.file)
}

/** 用 DSH 自己的格式校验器验一遍（拿不到该包时跳过，不算失败）。 */
async function validate(file) {
  let catalog
  try {
    ({ sessionFormatCatalog: catalog } = await import('@deepseek-ai/dsh-session-format-catalog'))
  } catch {
    try {
      const profileDir = process.env.DSH_PROFILE_DIR
      if (profileDir) {
        ({ sessionFormatCatalog: catalog } = await import(path.join(profileDir, 'node_modules', '@deepseek-ai', 'dsh-session-format-catalog', 'lib', 'index.js')))
      }
    } catch { /* 降级：只做结构自检 */ }
  }

  const { headerText, header, events } = readLog(file)
  if (catalog && typeof catalog.createRestore === 'function') {
    for (const validation of ['transformed', 'current']) {
      try {
        const restore = catalog.createRestore(JSON.parse(headerText), { recovery: 'strict', validation })
        for (const event of events) restore.decodeRow(event)
        restore.finish()
        console.log(`  ✅ ${validation} 校验通过`)
      } catch (error) {
        console.log(`  ❌ ${validation} 校验失败：${error.message}`)
        return false
      }
    }
    return true
  }

  const dense = events.every((event, index) => event.seq === index)
  console.log(`  ℹ️ 找不到 DSH 校验器，只做结构自检：seq 连续 = ${dense}，事件 ${events.length}`)
  return dense
}

/** 改写会话头部里的预设。 */
function withPreset(session, preset) {
  if (session.header.agentPreset === preset) return session.headerText
  return /"agentPreset":"[^"]*"/.test(session.headerText)
    ? session.headerText.replace(/"agentPreset":"[^"]*"/, `"agentPreset":"${preset}"`)
    : session.headerText.replace(/\}\s*$/, `,"agentPreset":"${preset}"}`)
}

function dropProjectionCache(id) {
  const file = path.join(CACHE_ROOT, `${id}.json`)
  if (fs.existsSync(file)) { fs.rmSync(file); return true }
  return false
}

// ---------------------------------------------------------------- 三个子命令

function commandMigrate(target) {
  const session = locate(target)
  console.log(`会话 ${session.id}｜当前预设 ${JSON.stringify(session.header.agentPreset)}`)
  if (session.header.agentPreset === DEFAULT_PRESET) {
    console.log(`已经是 ${DEFAULT_PRESET}，跳过。`)
    return
  }
  backup(session, 'before-migrate')
  const headerText = withPreset(session, DEFAULT_PRESET)
  write(session, headerText, session.events)
  console.log(`已改为 ${DEFAULT_PRESET}${dropProjectionCache(session.id) ? '，投影缓存已删除' : ''}`)
}

function commandFix(target) {
  const session = locate(target)
  const log = readLog(session.file)
  const { events } = log
  session.header = log.header
  console.log(`会话 ${session.id}｜事件 ${events.length}｜预设 ${JSON.stringify(session.header.agentPreset)}`)
  backup(session, 'before-fix')

  // 1) 摘掉历史思维链，但保留最近 N 条
  //    为什么保留：模型会模仿历史里的思维链语言。全摘光，它会退回默认的英文思考；
  //    留几条中文先例，衔接过来的对话才会接着用中文思考（这是实测出来的）。
  // 预算优先：从最近往前保留，能放多少放多少；但**至少保留最后一条**（哪怕超预算），
  // 因为语言先例只要一条就够模型"接着用中文思考"，而更早的思维链价值递减。
  const reasoningBudget = Number(process.env.FIX_REASONING_BUDGET ?? 120000)
  const assistantIndexes = []
  events.forEach((event, index) => { if (event.type === 'assistant/message') assistantIndexes.push(index) })
  const keepSet = new Set()
  let used = 0
  for (let i = assistantIndexes.length - 1; i >= 0; i -= 1) {
    const index = assistantIndexes[i]
    const content = events[index].data?.message?.content
    if (!Array.isArray(content)) continue
    const size = content.filter((b) => b.type === 'reasoning').reduce((sum, b) => sum + (b.text ?? '').length, 0)
    if (size === 0) continue
    if (keepSet.size > 0 && used + size > reasoningBudget) break
    keepSet.add(index)
    used += size
  }
  let reasoningMessages = 0
  let reasoningKept = 0
  events.forEach((event, index) => {
    if (event.type !== 'assistant/message') return
    const content = event.data?.message?.content
    if (!Array.isArray(content)) return
    const hasReasoning = content.some((block) => block.type === 'reasoning')
    if (!hasReasoning) return
    if (keepSet.has(index)) { reasoningKept += 1; return }
    event.data.message.content = content.filter((block) => block.type !== 'reasoning')
    // 原生回放元数据按块下标对齐，摘块后必须一起丢掉
    if (event.data.message.source && 'replayState' in event.data.message.source) delete event.data.message.source.replayState
    reasoningMessages += 1
  })
  console.log(`  摘除思维链：${reasoningMessages} 条消息（保留最近 ${reasoningKept} 条，共 ${used.toLocaleString()} 字符，作为语言先例）`)

  // 2) 压缩过长的工具结果
  let trimmed = 0
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const holder = Array.isArray(event.data?.content) ? event.data : event.data?.message
    if (!holder || !Array.isArray(holder.content)) continue
    const total = holder.content.reduce((sum, block) => sum + (block.text ?? '').length, 0)
    if (total <= TOOL_CHAR_BUDGET) continue
    holder.content = [{ type: 'text', text: PLACEHOLDER }]
    trimmed += 1
  }
  console.log(`  压缩工具结果：${trimmed} 条`)

  // 3) 删掉指向别的会话的投递标记（复制会话会留下），并重算 seq 引用
  const foreign = new Set(events
    .filter((event) => event.type === 'session-log-deepseek/delivery-accepted'
      && event.data && event.data.sessionId && event.data.sessionId !== session.header.id)
    .map((event) => event.seq))
  let kept = events
  if (foreign.size > 0) {
    const remap = (seq) => { let next = seq; for (const dropped of [...foreign].sort((a, b) => a - b)) if (seq > dropped) next -= 1; return next }
    const walk = (value) => {
      if (!value || typeof value !== 'object') return
      for (const [key, entry] of Object.entries(value)) {
        if (Array.isArray(entry) && (key === 'messageSeqs' || key === 'sourceEventSeqs')) {
          value[key] = entry.filter((seq) => !foreign.has(seq)).map(remap)
        } else if (typeof entry === 'number' && ['throughSeq', 'startSeq', 'endSeq', 'headerSeq'].includes(key)) {
          if (!foreign.has(entry)) value[key] = remap(entry)
        } else walk(entry)
      }
    }
    kept = events.filter((event) => !foreign.has(event.seq))
    kept.forEach((event, index) => { event.seq = index; walk(event) })
    console.log(`  删除外来投递标记：${foreign.size} 条（并重算 seq 引用）`)
  }

  const headerText = withPreset({ header: log.header, headerText: log.headerText }, DEFAULT_PRESET)
  write(session, headerText, kept)
  dropProjectionCache(session.id)
  console.log(`  预设 → ${DEFAULT_PRESET}；已写入 ${path.basename(session.dir)}`)
}

/**
 * 截断：只保留最近的一段原文，让超长导入的会话能打开。
 *
 * 副作用：更早的历史会丢失（不是摘要，是真的没有）。所以只有在 fix 之后
 * 仍然超出窗口时才用。
 */
function commandTruncate(target, chars) {
  const session = locate(target)
  const log = readLog(session.file)
  const events = log.events

  const surfaceChars = new Map()
  const contentOf = (event) => {
    const content = Array.isArray(event.data?.content) ? event.data.content
      : Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    return content.reduce((sum, block) => sum + (block.text ?? '').length, 0)
  }

  // 从末尾往前累计字符，找最近的 turn/start 作为切点
  let accumulated = 0
  let cut = null
  let baseTurn = null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (['user/message', 'assistant/message', 'system/message'].includes(event.type)) accumulated += contentOf(event)
    if (event.type === 'turn/start' && accumulated <= chars) {
      cut = { index, turn: event.data.turn }
      baseTurn = event.data.turn
    }
  }
  if (!cut) fail('没有合适的切点：目标太小了')

  const kept = events.slice(cut.index).filter((event) => !event.type.startsWith('compaction/')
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
        message: { id: `sys-${Date.now()}`, role: 'system', content: [], source: { kind: 'system-prompt' } },
      }, { surfaceOp: 'append' })
      headDone = true
    }
  }
  push('session/title', {
    title: log.events.find((event) => event.type === 'session/title')?.data?.title ?? '导入的对话',
    messageSeqs: [], source: { kind: 'user' },
  })
  push('session/end-seed', {})

  // 重写后的日志没有 inherited 标记，因此必须把 isSeeded 置为 false，
  // 否则校验器会报 "seeded Session lacks an inherited end-seed marker"。
  const header = { ...log.header, isSeeded: false }
  delete header.inheritedEventCount
  if (header.agentPreset === undefined) header.agentPreset = DEFAULT_PRESET
  const headerText = JSON.stringify(header)
  backup(session, 'before-truncate')
  write(session, headerText, out)
  dropProjectionCache(session.id)
  console.log(`  截断：保留第 ${cut.turn} 轮起共 ${out.length} 个事件（原 ${events.length}）`)
  console.log(`  提示：更早的历史已丢失，只剩原文，没有摘要。`)
}

// ---------------------------------------------------------------- 入口

const [command, target, ...rest] = process.argv.slice(2)
if (!command || !target) {
  console.error('用法：node tools/session-tool.mjs <migrate|fix|validate|truncate> <会话 id 或目录> [--chars 1140000]')
  process.exit(1)
}

if (command === 'validate') {
  const session = locate(target)
  console.log(`会话 ${session.id}`)
  const ok = await validate(session.file)
  process.exit(ok ? 0 : 1)
}

if (command === 'migrate') {
  commandMigrate(target)
  const session = locate(target)
  await validate(session.file)
  console.log('\n完成。重启 DSH 后生效。')
  process.exit(0)
}

if (command === 'fix') {
  commandFix(target)
  const session = locate(target)
  await validate(session.file)
  console.log('\n完成。重启 DSH 后生效。')
  process.exit(0)
}

if (command === 'truncate') {
  const charsIndex = process.argv.indexOf('--chars')
  const chars = charsIndex >= 0 ? Number(process.argv[charsIndex + 1]) : 1140000
  commandTruncate(target, chars)
  const session = locate(target)
  await validate(session.file)
  console.log('\n完成。重启 DSH 后生效。')
  process.exit(0)
}

if (command === 'help' || command === '--help') {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0])
  process.exit(0)
}

fail(`未知子命令 ${command}`)
void rest
