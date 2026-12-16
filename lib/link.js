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
import { CHARS_PER_TOKEN, CONTEXT_WINDOW, PLACEHOLDER_TEXT, checkStructure, dshHome, encode, encodeDir, readLog } from './session-fix.js'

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
  // 预算 = (窗口 − 输出预算 − 后续余量) × 字符/token。
  // 默认留给后续对话约 32K tokens 的空间，否则第一条消息就顶到天花板。
  // 1,048_576 − 64_000 − 32_000 = 952_576 tokens ≈ 1,217_000 字符。
  const budgetChars = options.budgetChars ?? 1_217_000
  let chars = totalChars(events)
  // 无论超没超预算，都走一遍重建：清掉会话间的投递标记、重排 seq、补/校验系统头。
  // 只在超预算时才真正丢弃中间那段（buildCopyWindow 自己判断）。
  {
    const cut = truncateForCopy(events, budgetChars, options.headShare ?? 0.18, options.headText)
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
    agentPreset: options.preset ?? 'conversation',
  }
  delete header.inheritedEventCount
  // rc.3 持久层规则：非种子会话不能带 inherited 的 end-seed 标记
  //（released v2 unseeded Session contains an inherited end-seed marker）。
  // 源会话若是"分叉/继承"出来的（isSeeded:true），副本置非种子后必须把 inherited 去掉。
  for (const event of events) {
    if (event.type === 'session/end-seed' && event.data && 'inherited' in event.data) delete event.data.inherited
  }
  const headerText = JSON.stringify(header)

  // 标题加上后缀，免得和原会话在侧栏里分不清
  const sourceTitle = source.events.find((e) => e.type === 'session/title')?.data?.title ?? '对话'
  if (!events.some((e) => e.type === 'session/title')) {
    events.push({ type: 'session/title', seq: events.length, time: Date.now(), data: { title: sourceTitle, messageSeqs: [], source: { kind: 'user' } } })
  }
  if (!events.some((e) => e.type === 'session/end-seed')) {
    events.push({ type: 'session/end-seed', seq: events.length, time: Date.now(), data: {} })
  }
  // 标题：先剥掉已有的「（衔接 …）」再重新加唯一标记，避免"（衔接）（衔接）"。
  // 精确到秒，且与同工作区已有的标题比对，撞了就加序号——反复衔接也不会重名。
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  const tag = options.titleTag ?? '衔接'
  const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  const workspaceForTitle = path.dirname(path.dirname(sourceFile))
  const existingTitles = collectTitles(workspaceForTitle)
  for (const event of events) {
    if (event.type !== 'session/title') continue
    const title = String(event.data?.title ?? '对话')
    const base = title.replace(/（(衔接|衔接·标准)[^）]*）/g, '').trim() || '对话'
    let candidate = `${base}（${tag} ${stamp}）`
    let counter = 2
    while (existingTitles.has(candidate)) {
      candidate = `${base}（${tag} ${stamp} #${counter}）`
      counter += 1
    }
    event.data.title = candidate
  }

  // 4) 写之前先自检：宁可报错，也不要在用户的侧栏里放一个打不开的副本。
  const problems = checkStructure(events, header)
  if (problems.length > 0) {
    throw new Error(`生成的副本没有通过自检，未写入：${problems.slice(0, 3).join('；')}`)
  }

  // 5) 写进同一个工作区目录下
  const workspaceDir = path.dirname(path.dirname(sourceFile))
  const targetDir = path.join(workspaceDir, newId)
  fs.mkdirSync(targetDir, { recursive: true })
  const targetFile = path.join(targetDir, LOG_NAME)
  fs.writeFileSync(targetFile, encode(headerText, events))

  // 6) 在 workspace.json 里登记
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

/** 收集某个工作区里已有会话的标题（用于防重名）。读不到就跳过。 */
function collectTitles(workspaceDir) {
  const titles = new Set()
  try {
    for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = path.join(workspaceDir, entry.name, LOG_NAME)
      if (!fs.existsSync(file)) continue
      try {
        const log = readLog(file)
        for (const event of log.events) {
          if (event.type === 'session/title' && event.data?.title) titles.add(String(event.data.title))
        }
      } catch { /* 读不动的会话跳过 */ }
    }
  } catch { /* 目录不存在 */ }
  return titles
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
 * 构造"能装进窗口"的事件序列：**开头留一段**（关系与语气在此定型）+ **最近留一段**。
 *
 * 只保留尾部会让模型失去"她是谁、我们是什么关系"的锚点——实测会漂成
 * 谈论自己是不是 AI 的元讨论。开头那几十轮恰好是最有效的锚。
 */
function buildCopyWindow(events, budgetChars, headShare = 0.18) {
  const turnStarts = []
  events.forEach((event, index) => { if (event.type === 'turn/start') turnStarts.push(index) })
  if (turnStarts.length === 0) return { events, cutTurn: null, headTurns: 0 }

  const charsBetween = (from, to) => {
    let sum = 0
    for (let i = from; i < to; i += 1) {
      sum += contentOf(events[i]).reduce((s, b) => s + (b.text ?? '').length, 0)
    }
    return sum
  }

  // 1) 头部：从头开始取整轮，直到占满 headShare 的预算
  const headBudget = Math.floor(budgetChars * headShare)
  let headTurns = 0
  let headChars = 0
  for (let k = 0; k < turnStarts.length; k += 1) {
    const start = turnStarts[k]
    const end = k + 1 < turnStarts.length ? turnStarts[k + 1] : events.length
    const size = charsBetween(start, end)
    if (headChars + size > headBudget) break
    headChars += size
    headTurns += 1
  }

  // 2) 尾部：从最后往前取整轮，直到用完剩余预算
  const tailBudget = budgetChars - headChars
  let tailFrom = null
  let tailChars = 0
  for (let k = turnStarts.length - 1; k >= headTurns; k -= 1) {
    const start = turnStarts[k]
    const end = k + 1 < turnStarts.length ? turnStarts[k + 1] : events.length
    const size = charsBetween(start, end)
    if (tailChars + size > tailBudget) break
    tailChars += size
    tailFrom = start
  }
  if (tailFrom === null) return { events, cutTurn: null, headTurns: 0 }

  const headEnd = headTurns < turnStarts.length ? turnStarts[headTurns] : 0
  const kept = [...events.slice(0, headEnd), ...events.slice(tailFrom)]
    .filter((event) => !event.type.startsWith('compaction/') && !event.type.startsWith('session-log-deepseek/'))

  return {
    events: kept,
    cutTurn: events[tailFrom]?.data?.turn ?? null,
    headTurns,
  }
}

function truncateForCopy(events, budgetChars, headShare = 0.18, headText) {
  const windowed = buildCopyWindow(events, budgetChars, headShare)

  // 不管截不截断，都要清掉"投递标记"这类会话间引用：
  // 副本的 id 变了，而标记里写的是原会话——持久层会报
  // "current-generation delivery marker names the wrong Session"。
  const kept = windowed.events.filter((event) => !event.type.startsWith('session-log-deepseek/'))
  const map = new Map()
  kept.forEach((event, index) => map.set(event.seq, index))

  // 头 + 尾拼接后原始轮次编号会跳，必须从 1 重新连续编号。
  let turn = 0
  const surface = []
  const out = []
  kept.forEach((event, index) => {
    const copy = { ...event, seq: index }
    if (event.data && typeof event.data === 'object') copy.data = { ...event.data }
    if (copy.type === 'turn/start') {
      turn += 1
      if (copy.data) copy.data.turn = turn
    } else if (copy.data && typeof copy.data.turn === 'number') {
      copy.data.turn = turn
    }

    if (copy.surfaceOp && typeof copy.surfaceOp === 'object') {
      const start = map.get(copy.surfaceOp.startSeq)
      const end = map.get(copy.surfaceOp.endSeq)
      const at = start === undefined ? -1 : surface.indexOf(start)
      const to = end === undefined ? -1 : surface.indexOf(end)
      if (at >= 0 && to >= at) {
        surface.splice(at, to - at + 1, index)
        copy.surfaceOp = { ...copy.surfaceOp, startSeq: start, endSeq: end }
        // rc.3 校验：tool/result 的 replace 只允许改 content。
        // 被替换节点的 turn/step 随重建重编号了，替换事件要跟它对齐。
        // （system/message 的 replace 则必须用当前 turn/step，不能照抄目标。）
        const target = out[start]
        if (copy.type === 'tool/result' && copy.data && target?.data) {
          if (typeof copy.data.turn === 'number' && typeof target.data.turn === 'number') copy.data.turn = target.data.turn
          if (typeof copy.data.step === 'number' && typeof target.data.step === 'number') copy.data.step = target.data.step
        }
      } else {
        // surface 事件不能没有 surfaceOp：window 后原替换目标没了，就当普通 append。
        copy.surfaceOp = 'append'
        surface.push(index)
      }
    } else if ((copy.surfaceOp === undefined || copy.surfaceOp === 'append' || copy.surfaceOp?.op === 'append') && isSurfaceType(event.type)) {
      // 字符串形式的 append 同样要进 surface 栈——否则后面指向它的 replace 会找不到目标。
      surface.push(index)
    }

    if (Array.isArray(copy.sourceEventSeqs)) {
      const remapped = [...new Set(
        copy.sourceEventSeqs
          .map((seq) => map.get(seq))
          .filter((value) => value !== undefined && value < index),
      )].sort((a, b) => a - b)
      if (remapped.length > 0) copy.sourceEventSeqs = remapped
      else {
        delete copy.sourceEventSeqs
        delete copy.surfaceOp
        if (!surface.includes(index) && isSurfaceType(event.type)) {
          copy.surfaceOp = 'append'
          surface.push(index)
        }
      }
    }
    if (typeof copy.throughSeq === 'number') {
      const mappedThrough = map.get(copy.throughSeq)
      if (mappedThrough !== undefined && mappedThrough < index) copy.throughSeq = mappedThrough
      else delete copy.throughSeq
    }

    out.push(copy)
  })

  // 系统提示词：必须在已打开的 turn/step 里，插在第一个 step/start 之后。
  // 陪聊模式：塞官方那一句；标准模式等对照场景传空串，让 DSH 自己注入它的系统提示词。
  const headContent = headText === undefined ? '该助手为DeepSeek，由深度求索公司创造。' : headText
  const hasSystem = out.some((event) => event.type === 'system/message')
  const stepIndex = hasSystem ? -1 : out.findIndex((event) => event.type === 'step/start')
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
          content: headContent ? [{ type: 'text', text: headContent }] : [],
          source: { kind: 'system-prompt' },
        },
      },
    })
    out.forEach((event, index) => { event.seq = index })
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

  return { events: out, cutTurn: windowed.cutTurn, headTurns: windowed.headTurns }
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
