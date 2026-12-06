/**
 * 把一个超长会话"衔接"成**新会话副本**。
 *
 * 为什么不改原文件：DSH 把会话内容缓存在内存里，改文件后必须重启才生效；
 * 而用户点一下就走开才是正常预期。新会话没有任何缓存，打开即读盘，
 * 所以副本是唯一能做到"点一下就能聊"的形态。
 *
 * 原会话一个字节都不动。
 *
 * @module dsh-chat-continue/link
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { constants, zstdCompressSync } from 'node:zlib'
import { CHARS_PER_TOKEN, CONTEXT_WINDOW, PLACEHOLDER_TEXT, dshHome, encode, encodeDir, readLog } from './session-fix.js'

/** 会话日志文件名。 */
const LOG_NAME = 'session.v4.jsonl.zstd'

/** 估算 token 数。 */
const estimate = (chars) => Math.round(chars / CHARS_PER_TOKEN)

/** 取消息内容里的文本块。 */
function contentOf(event) {
  return Array.isArray(event.data?.content) ? event.data.content
    : Array.isArray(event.data?.message?.content) ? event.data.message.content : []
}

/**
 * 生成副本。
 * @param sourceFile 源会话日志的绝对路径
 * @param options.keepReasoningChars 保留多少字符的近期思维链
 * @returns 新会话的 id、路径与体积信息
 */
export function linkCopy(sourceFile, options = {}) {
  const keepReasoningChars = options.keepReasoningChars ?? 120000
  const source = readLog(sourceFile)
  let events = source.events.map((event) => JSON.parse(JSON.stringify(event)))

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
    if (keep.size > 0 && used + size > keepReasoningChars) break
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

  // 2) 工具结果压成占位（长会话里它们几乎没有回看价值）
  let trimmed = 0
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const holder = Array.isArray(event.data?.content) ? event.data : event.data?.message
    if (!holder || !Array.isArray(holder.content)) continue
    const total = holder.content.reduce((sum, block) => sum + (block.text ?? '').length, 0)
    if (total <= PLACEHOLDER_TEXT.length) continue
    holder.content = [{ type: 'text', text: PLACEHOLDER_TEXT }]
    trimmed += 1
  }

  // 3) 仍然超出预算就截断：只保留最近的整轮。
  //    这是唯一还能缩小体积的手段——思维链早就摘光了，剩下的都是正文。
  let cutTurn = null
  const budgetChars = options.budgetChars ?? 1140000
  let chars = totalChars(events)
  if (chars > budgetChars) {
    const cut = truncateForCopy(events, budgetChars)
    events = cut.events
    cutTurn = cut.cutTurn
    chars = totalChars(events)
  }

  // 4) 新头：新 id、当前时间、非种子、预设 chat
  const newId = randomUUID()
  const header = {
    ...source.header,
    id: newId,
    createdAt: Date.now(),
    isSeeded: false,
    agentPreset: options.preset ?? 'chat',
  }
  delete header.inheritedEventCount
  const headerText = JSON.stringify(header)

  // 标题加上后缀，免得和原会话在侧栏里分不清
  const sourceTitle = source.events.find((e) => e.type === 'session/title')?.data?.title ?? '对话'
  if (!events.some((e) => e.type === 'session/title')) {
    events.push({ type: 'session/title', seq: events.length, time: Date.now(), data: { title: sourceTitle, messageSeqs: [], source: { kind: 'user' } } })
  }
  if (!events.some((e) => e.type === 'session/end-seed')) {
    events.push({ type: 'session/end-seed', seq: events.length, time: Date.now(), data: {} })
  }
  for (const event of events) {
    if (event.type !== 'session/title') continue
    const title = String(event.data?.title ?? '对话')
    if (!title.endsWith('（衔接）')) event.data.title = `${title}（衔接）`
  }

  // 4) 写进同一个工作区目录下
  const workspaceDir = path.dirname(path.dirname(sourceFile))
  const targetDir = path.join(workspaceDir, newId)
  fs.mkdirSync(targetDir, { recursive: true })
  const targetFile = path.join(targetDir, LOG_NAME)
  fs.writeFileSync(targetFile, encode(headerText, events))

  // 5) 在 workspace.json 里登记
  registerInWorkspace(workspaceDir, newId)

  const title = events.find((e) => e.type === 'session/title')?.data?.title ?? '导入的对话'
  return {
    ok: true,
    newId,
    targetFile,
    title,
    stripped,
    trimmed,
    keptReasoning: keep.size,
    chars,
    cutTurn,
    tokens: estimate(chars),
    fit: estimate(chars) + 64000 <= CONTEXT_WINDOW,
  }
}

/** 哪些事件类型参与 surface。 */
function isSurfaceType(type) {
  return ['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'].includes(type)
}

/** 事件内容的总字符数。 */
function totalChars(events) {
  return events.reduce((sum, event) => sum + contentOf(event).reduce((s, b) => s + (b.text ?? '').length, 0), 0)
}

/**
 * 只保留最近的整轮，并重新编号 + 重映射 surfaceOp 引用。
 *
 * 编号必须重排（持久层要求 seq 从 0 连续）；重排后所有指向旧 seq 的
 * `surfaceOp` 都会悬空，所以要么改写指向，要么整条丢掉（退化成 append）。
 */
function truncateForCopy(events, budgetChars) {
  let accumulated = 0
  let cutIndex = 0
  let cutTurn = null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (['user/message', 'assistant/message', 'system/message', 'tool/result'].includes(event.type)) {
      accumulated += contentOf(event).reduce((s, b) => s + (b.text ?? '').length, 0)
    }
    if (event.type === 'turn/start' && accumulated <= budgetChars) { cutIndex = i; cutTurn = event.data.turn }
  }
  if (cutIndex === 0) return { events, cutTurn: null }

  const kept = events
    .slice(cutIndex)
    .filter((event) => !event.type.startsWith('compaction/') && !event.type.startsWith('session-log-deepseek/'))
  const map = new Map()
  kept.forEach((event, index) => map.set(event.seq, index))

  const baseTurn = cutTurn ?? 1
  const surface = []
  const out = []
  kept.forEach((event, index) => {
    const copy = { ...event, seq: index }
    if (event.data && typeof event.data === 'object') {
      copy.data = { ...event.data }
      if (typeof copy.data.turn === 'number') copy.data.turn = copy.data.turn - baseTurn + 1
    }

    // 重映射 surfaceOp，并在构建过程中跟踪 surface：
    // 指向的区间如果已经不在 surface 里（被更早的替换吃掉），就退化成 append，
    // 否则校验器会判"替换指向了不存在的区间"。
    if (copy.surfaceOp && typeof copy.surfaceOp === 'object') {
      const start = map.get(copy.surfaceOp.startSeq)
      const end = map.get(copy.surfaceOp.endSeq)
      const at = start === undefined ? -1 : surface.indexOf(start)
      const to = end === undefined ? -1 : surface.indexOf(end)
      if (at >= 0 && to >= at) {
        surface.splice(at, to - at + 1, index)
        copy.surfaceOp = { ...copy.surfaceOp, startSeq: start, endSeq: end }
      } else {
        delete copy.surfaceOp
        surface.push(index)
      }
    } else if (copy.surfaceOp === undefined && isSurfaceType(event.type)) {
      surface.push(index)
    }

    // 顶层 sourceEventSeqs 必须指向**更早且不重复**的位置（持久层的硬性要求）。
    // 重排 seq 后旧编号全部失效，这里重映射、去重、只保留确实更早的；
    // 一条都不剩就退化成 append，免得留下一个空的"替换"。
    if (Array.isArray(copy.sourceEventSeqs)) {
      const remapped = [...new Set(
        copy.sourceEventSeqs
          .map((seq) => map.get(seq))
          .filter((value) => value !== undefined && value < index),
      )].sort((a, b) => a - b)
      if (remapped.length > 0) {
        copy.sourceEventSeqs = remapped
      } else {
        delete copy.sourceEventSeqs
        delete copy.surfaceOp
        if (!surface.includes(index) && isSurfaceType(event.type)) surface.push(index)
      }
    }
    if (typeof copy.throughSeq === 'number') {
      const mappedThrough = map.get(copy.throughSeq)
      if (mappedThrough !== undefined && mappedThrough < index) copy.throughSeq = mappedThrough
      else delete copy.throughSeq
    }
    out.push(copy)
  })

  // 截断后的片段从某个 turn/start 开始，本来就没有系统头。
  // 但**必须有**：没有身份锚点的那几轮，语气会飘（实测出现过口头禅循环）。
  // 位置必须在已打开的 turn/step 里，所以插在第一个 step/start 之后。
  const OFFICIAL = '该助手为DeepSeek，由深度求索公司创造。'
  const stepIndex = out.findIndex((event) => event.type === 'step/start')
  if (stepIndex >= 0) {
    const step = out[stepIndex].data ?? {}
    const at = stepIndex + 1
    out.splice(at, 0, {
      type: 'system/message',
      seq: at,
      time: Date.now(),
      surfaceOp: 'append',
      data: {
        turn: typeof step.turn === 'number' ? step.turn : 1,
        step: typeof step.step === 'number' ? step.step : 1,
        message: {
          id: `sys-${Date.now()}`,
          role: 'system',
          content: [{ type: 'text', text: OFFICIAL }],
          source: { kind: 'system-prompt' },
        },
      },
    })
    out.forEach((event, index) => { event.seq = index })
    // 插入点之后的所有引用都要跟着平移一位
    const shift = (value) => (typeof value === 'number' && value >= at ? value + 1 : value)
    for (const event of out) {
      if (event.surfaceOp && typeof event.surfaceOp === 'object') {
        event.surfaceOp.startSeq = shift(event.surfaceOp.startSeq)
        event.surfaceOp.endSeq = shift(event.surfaceOp.endSeq)
      }
      if (Array.isArray(event.sourceEventSeqs)) event.sourceEventSeqs = event.sourceEventSeqs.map(shift)
      if (typeof event.throughSeq === 'number') event.throughSeq = shift(event.throughSeq)
    }
  }

  return { events: out, cutTurn }
}

/** 把新会话 id 追加进工作区的 sessionIds。**先备份再改**。 */
function registerInWorkspace(workspaceDir, newId) {
  const storage = path.join(dshHome(), 'storages', 'workspace.json')
  if (!fs.existsSync(storage)) return
  const state = JSON.parse(fs.readFileSync(storage, 'utf8'))
  const workspaces = state?.tables?.workspaces ?? {}
  const entry = Object.entries(workspaces).find(([, value]) => {
    try { return encodeDir(value.path ?? '') === path.basename(workspaceDir) } catch { return false }
  })
  if (!entry) return
  const [workspaceId, value] = entry
  const ids = Array.isArray(value.sessionIds) ? value.sessionIds : []
  if (ids.includes(newId)) return
  fs.copyFileSync(storage, `${storage}.before-link-${Date.now()}.bak`)
  value.sessionIds = [newId, ...ids]
  value.updatedAt = new Date().toISOString()
  state.tables.workspaces[workspaceId] = value
  fs.writeFileSync(storage, JSON.stringify(state, null, 2))
}
