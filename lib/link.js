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
  const events = source.events.map((event) => JSON.parse(JSON.stringify(event)))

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

  // 3) 新头：新 id、当前时间、非种子、预设 chat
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

  const chars = events.reduce((sum, event) => sum + contentOf(event).reduce((s, b) => s + (b.text ?? '').length, 0), 0)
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
    tokens: estimate(chars),
    fit: estimate(chars) + 64000 <= CONTEXT_WINDOW,
  }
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
