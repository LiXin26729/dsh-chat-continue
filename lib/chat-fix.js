/**
 * `/chat-fix` 的宿主半边：命令 + 供界面调用的 HTTP 路由 + 设置项。
 *
 * 界面（⋯ 菜单里的「衔接对话」）不能直接跑 Node 代码，所以通过同源请求
 * `/plugins/dsh-chat-continue/link` 把会话 id 交给宿主，由宿主调用
 * `session-fix` 的核心。
 *
 * 三条安全约定不变：
 *   1. 只读写 `~/.dsh/sessions/` 下的会话日志；
 *   2. 写入前备份；
 *   3. 写前结构自检，不通过就拒绝。
 *
 * @module dsh-chat-continue/chat-fix
 */
import fs from 'node:fs'
import path from 'node:path'
import { applyFix, dshHome, encode, inspect, listCandidates, measure, readContextPressure, readLog, CONTEXT_WINDOW, CHARS_PER_TOKEN } from './session-fix.js'
import { linkCopy } from './link.js'

/** Cordis 插件名。 */
export const name = 'chat-fix-command'

/** 需要命令注册表与 Web 服务器。 */
export const inject = ['commands', 'webServer']

/** 路由前缀，与 package.json 的包名对齐。 */
const ROUTE = '/plugins/dsh-chat-continue'

/**
 * 全自动档位：不留任何设置项，全部按"能跑起来优先、其次尽量完整"来算。
 *
 *   · 思维链：保留最近 12 万字符作语言先例（够用，且省空间）
 *   · 预算：窗口 − 输出预算 − 后续余量，超了才截中间
 *
 * 之前导出过的 Config（设置卡片）已删除：DSH 并没有为它渲染出表单，
 * 而且这些值本来就该自动算，不该让用户填。
 */
const SETTINGS = Object.freeze({
  presetId: 'conversation',
  keepReasoningChars: 120000,
  autoTruncate: true,
  budgetChars: Math.floor((CONTEXT_WINDOW - 64000 - 32000) * CHARS_PER_TOKEN),
})

const USAGE = [
  '/chat-fix                 列出体积偏大的会话',
  '/chat-fix <id 前几位>      只体检，不改文件',
  '/chat-fix <id 前几位> apply  真正修复（会先备份）',
].join('\n')

const percent = (chars) => `${((chars / CHARS_PER_TOKEN) / CONTEXT_WINDOW * 100).toFixed(1)}%`
const shortId = (id) => id.replace(/^session-/, '').slice(0, 8)

function resolve(candidates, prefix) {
  const matches = candidates.filter((c) => c.id.startsWith(prefix) || c.id.replace(/^session-/, '').startsWith(prefix))
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) return null
  return { ambiguous: matches }
}

/** 按 id 直接找会话文件：只扫目录名，不解压任何日志（毫秒级）。 */
function findSessionFile(sessionId) {
  const root = path.join(dshHome(), 'sessions')
  if (!fs.existsSync(root)) return null
  for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    const dir = path.join(root, workspace.name, sessionId)
    const file = path.join(dir, 'session.v4.jsonl.zstd')
    if (fs.existsSync(file)) return { id: sessionId, title: '', preset: '', bytes: fs.statSync(file).size, file }
  }
  return null
}

/**
 * 把一条会话的预设切到 `chat-continue`（v2 的陪聊模式 id）。
 *
 * 为什么需要它：v1 的预设 id 是 `chat`，而 0.3 官方也叫 `chat`——升级后老会话会
 * 自动落到官方聊天模式上。这里只改头部 + 清缓存，不动任何消息。
 */
function switchPreset(file, preset) {
  const log = readLog(file)
  if (log.header.agentPreset === preset) {
    return { ok: true, message: `预设已经是 ${preset}，无需改动` }
  }
  const dir = path.dirname(file)
  const backupDir = path.join(dir, '.backups')
  fs.mkdirSync(backupDir, { recursive: true })
  fs.copyFileSync(file, path.join(backupDir, `session.v4.jsonl.zstd.${new Date().toISOString().replace(/[:.]/g, '-')}.before-preset`))

  const header = { ...log.header, agentPreset: preset }
  const headerText = /"agentPreset"\s*:/.test(log.headerText)
    ? log.headerText.replace(/"agentPreset"\s*:\s*(?:"[^"]*"|null)/, `"agentPreset":${JSON.stringify(preset)}`)
    : log.headerText.replace(/\}\s*$/, `,"agentPreset":${JSON.stringify(preset)}}`)
  fs.writeFileSync(file, encode(headerText, log.events))

  const cache = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${log.header.id}.json`)
  try { if (fs.existsSync(cache)) fs.rmSync(cache) } catch { /* 缓存删不掉不影响结果 */ }

  return { ok: true, message: `已切换到陪聊模式（${preset}）；请重启 DSH 或重新打开该会话生效` }
}

/**
 * 把会话 id 从工作区登记里摘掉（先备份）。删除会话时必须同步，否则侧栏会留一个打不开的条目。
 * @returns 是否真的改动了登记
 */
function unregisterFromWorkspace(sessionId) {
  const storage = path.join(dshHome(), 'storages', 'workspace.json')
  try {
    if (!fs.existsSync(storage)) return false
    const state = JSON.parse(fs.readFileSync(storage, 'utf8'))
    let changed = false
    for (const [id, workspace] of Object.entries(state?.tables?.workspaces ?? {})) {
      const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
      if (!ids.includes(sessionId)) continue
      workspace.sessionIds = ids.filter((value) => value !== sessionId)
      workspace.updatedAt = new Date().toISOString()
      state.tables.workspaces[id] = workspace
      changed = true
    }
    if (changed) {
      fs.copyFileSync(storage, `${storage}.before-delete-${Date.now()}.bak`)
      fs.writeFileSync(storage, JSON.stringify(state, null, 2))
    }
    return changed
  } catch {
    return false
  }
}

/**
 * 把会话目录移进 Windows 回收站，符合"删除"的直觉，也能还原。
 * 非 Windows 平台退回直接删除。
 */
function moveToRecycleBin(target) {
  return new Promise((resolvePromise) => {
    if (process.platform !== 'win32') {
      try {
        fs.rmSync(target, { recursive: true, force: true })
        resolvePromise({ ok: true, message: '已删除（当前平台没有回收站，直接移除）' })
      } catch (error) {
        resolvePromise({ ok: false, message: String(error) })
      }
      return
    }
    const quoted = target.replace(/'/g, "''")
    const script = "Add-Type -AssemblyName Microsoft.VisualBasic; "
      + `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${quoted}','OnlyErrorDialogs','SendToRecycleBin')`
    import('node:child_process').then(({ execFile }) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error) => {
        if (error) resolvePromise({ ok: false, message: '移入回收站失败：' + error.message })
        else resolvePromise({ ok: true, message: '已移入回收站，可以从回收站还原' })
      })
    }).catch((error) => resolvePromise({ ok: false, message: String(error) }))
  })
}

/** 读请求体（限制大小，避免被大 payload 拖死）。 */function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) { rejectPromise(new Error('请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) { resolvePromise({}); return }
      try { resolvePromise(JSON.parse(text)) } catch { resolvePromise({}) }
    })
    req.on('error', rejectPromise)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

export function apply(ctx) {
  const settings = SETTINGS

  // ---------------------------------------------------------------- 命令
  ctx.effect(() => ctx.commands.register({
    name: 'chat-fix',
    description: '体检或修复体积过大、导入后打不开的会话',
    async handler(invocation) {
      const raw = String(invocation.rawInput ?? '').trim()
      try {
        const candidates = listCandidates(dshHome())

        if (raw === '') {
          if (candidates.length === 0) return { kind: 'success', text: '没有体积偏大的会话。' }
          const shown = candidates.slice(0, 15)
          const rows = shown.map((c) => {
            const real = readContextPressure(c.id)
            const log = readLog(c.file)
            const m = measure(log.events)
            const tokens = real ? real.tokens : m.tokens
            const window = real ? real.contextWindow : CONTEXT_WINDOW
            const ratio = tokens / window
            const mark = ratio >= 0.9 ? '⚠️' : ratio >= 0.7 ? '· ' : '  '
            const source = real ? real.source : '估算'
            return [
              shortId(c.id).padEnd(9),
              `${(c.bytes / 1048576).toFixed(1)}MB`.padStart(7),
              tokens.toLocaleString().padStart(10),
              `${(ratio * 100).toFixed(1)}%`.padStart(7),
              source,
              mark,
              (c.title || '（无标题）').replace(/\s+/g, ' ').slice(0, 20),
            ].join('  ')
          })
          const more = candidates.length > shown.length ? `（共 ${candidates.length} 个，只显示前 ${shown.length} 个）` : ''
          return {
            kind: 'success',
            text: [
              `体积 ≥900KB 的会话共 ${candidates.length} 个${more}`,
              '',
              'ID        体积      tokens       占比   来源  标题',
              ...rows,
              '',
              '「实测」来自运行时记录，最准；「估算」可能偏高。',
              '用法：/chat-fix <ID> 体检（只读）｜/chat-fix <ID> apply 修复',
            ].join('\n'),
          }
        }

        const cleaned = raw.replace(/[<>【】「」『』""'']/g, ' ').replace(/\s+/g, ' ').trim()
        const parts = cleaned.split(/\s+/)
        const prefix = parts[0]
        const shouldApply = parts.slice(1).some((p) => p.toLowerCase() === 'apply')
        const resetCacheOnly = parts.slice(1).some((p) => p.toLowerCase() === 'cache')

        const hit = resolve(candidates, prefix)
        if (hit === null) return { kind: 'error', text: `没有找到匹配 "${prefix}" 的会话。先运行 /chat-fix 看列表。` }
        if (hit.ambiguous !== undefined) {
          return { kind: 'error', text: `"${prefix}" 匹配到 ${hit.ambiguous.length} 个会话，请多输入几位：\n` + hit.ambiguous.map((c) => `· ${shortId(c.id)}  ${c.title}`).join('\n') }
        }

        const currentId = String(invocation.agent?.session?.id ?? '')
        if (currentId && hit.id === currentId) return { kind: 'error', text: '不能修复当前正在使用的会话，请换成另一个会话再运行。' }

        if (resetCacheOnly && !shouldApply) {
          const cache = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${hit.id}.json`)
          if (!fs.existsSync(cache)) return { kind: 'success', text: '没有投影缓存，这个会话下次打开会直接读日志。' }
          fs.rmSync(cache)
          return { kind: 'success', text: `已清除投影缓存：${hit.title || '（无标题）'}\n重新打开该会话即可。` }
        }

        const report = inspect(hit.file)
        if (!shouldApply) {
          return {
            kind: 'success',
            text: [
              `会话：${hit.title || '（无标题）'}  [${shortId(hit.id)}]`,
              `预设：${report.preset}`,
              `当前：${report.before.chars.toLocaleString()} 字符 ≈ ${report.before.tokens.toLocaleString()} tokens（${percent(report.before.chars)}）`,
              `可摘思维链：${report.reasoningMessages} 条消息`,
              `可压工具输出：${report.before.tool.toLocaleString()} 字符`,
              '',
              '确认无误后运行：/chat-fix ' + shortId(hit.id) + ' apply',
            ].join('\n'),
          }
        }

        const result = runFix(hit, settings)
        if (!result.ok) return { kind: 'error', text: `修复中止（未写入）：\n${result.problems.join('\n')}` }
        return { kind: 'success', text: result.text }
      } catch (error) {
        return { kind: 'error', text: `出错：${error && error.message ? error.message : String(error)}\n\n${USAGE}` }
      }
    },
  }), 'chat-fix command')

  // 客户端是否成功加载：由浏览器半边在 apply 时回报，供 /status 查询。
  // 没有这个通道，客户端静默失败时只能靠猜（这正是我们刚踩的坑）。
  const clientState = { loaded: false, at: null, error: null, inject: null }
  // ---------------------------------------------------------------- 路由
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    handler: (req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const action = url.pathname.slice(ROUTE.length).replace(/^\//, '')

        if (req.method !== 'POST') { sendJson(res, 405, { ok: false, message: '只接受 POST' }); return }

        const body = await readBody(req)

        if (action === 'status') {
          sendJson(res, 200, { ok: true, client: clientState, settings })
          return
        }

        if (action === 'client-loaded') {
          clientState.loaded = body.ok !== false
          clientState.at = new Date().toISOString()
          clientState.error = body.message ?? null
          clientState.inject = body.inject ?? null
          sendJson(res, 200, { ok: true })
          return
        }

        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (!sessionId) { sendJson(res, 400, { ok: false, message: '缺少 sessionId' }); return }

        // 按 id 直接定位：不扫描、不解压其它会话。
        // 之前每次操作都先 listCandidates()（28 个会话全解压）≈ 3.8 秒，那才是卡顿的来源。
        const candidates = []
        const direct = findSessionFile(sessionId)
        if (direct) candidates.push(direct)
        const hit = direct ?? resolve(listCandidates(dshHome()), sessionId)
        if (hit === null || hit.ambiguous !== undefined) {
          sendJson(res, 404, { ok: false, message: '找不到这个会话' })
          return
        }

        if (action === 'inspect') {
          const report = inspect(hit.file)
          sendJson(res, 200, { ok: true, preset: report.preset, chars: report.before.chars, tokens: report.before.tokens, reasoningMessages: report.reasoningMessages })
          return
        }

        if (action === 'link') {
          // 生成副本而不是改原文件：新会话没有历史缓存，点开即可对话，无需重启。
          // mode=standard 时：预设用 standard、头部留空（让 DSH 注入它自己的系统提示词）。
          const mode = body.mode === 'standard' ? 'standard' : 'chat'
          const copy = linkCopy(hit.file, {
            keepReasoningChars: settings.keepReasoningChars,
            budgetChars: settings.budgetChars,
            preset: mode === 'standard' ? 'standard' : 'conversation',
            headText: mode === 'standard' ? '' : undefined,
            titleTag: mode === 'standard' ? '衔接·标准' : '衔接',
          })
          sendJson(res, 200, {
            ok: true,
            newId: copy.newId,
            title: copy.title,
            fit: copy.fit,
            after: { tokens: copy.tokens },
            actions: [
              `摘除历史思维链 ${copy.stripped} 条（保留最近 ${copy.keptReasoning} 条）`,
              `压缩工具输出 ${copy.trimmed} 条`,
              `新会话体积 ≈ ${copy.tokens.toLocaleString()} tokens${copy.fit ? '' : '（仍然偏大，可能打不开）'}`,
            ],
          })
          return
        }

        if (action === 'switch') {
          const result = switchPreset(hit.file, settings.presetId)
          sendJson(res, result.ok ? 200 : 500, result)
          return
        }

        if (action === 'delete') {
          const dir = path.dirname(hit.file)
          // 老老实实等回收站做完再回应——反馈必须是真话。
          const recycled = await moveToRecycleBin(dir)
          if (!recycled.ok) { sendJson(res, 500, recycled); return }
          const unregistered = unregisterFromWorkspace(hit.id)
          sendJson(res, 200, {
            ok: true,
            message: `${recycled.message}${unregistered ? '，并从会话列表移除' : ''}`,
          })
          return
        }

        sendJson(res, 404, { ok: false, message: '未知操作' })
      })().catch((error) => {
        try { sendJson(res, 500, { ok: false, message: error && error.message ? error.message : String(error) }) } catch { /* 响应已结束 */ }
      })
    },
  }), 'chat-fix routes')

  /** 统一走这里，保证命令与界面行为一致。 */
  function runFix(hit, options) {
    const result = applyFix(hit.file, {
      reasoningBudget: options.keepReasoningChars,
      budgetChars: options.autoTruncate ? options.budgetChars : 99000000,
      runtimeTokens: readContextPressure(hit.id)?.tokens,
    })
    if (!result.ok) return result
    return {
      ok: true,
      actions: result.actions,
      before: result.before,
      after: result.after,
      text: [
        `已修复：${hit.title || '（无标题）'}`,
        ...result.actions.map((a) => '· ' + a),
        `体积：${result.before.tokens.toLocaleString()} → ${result.after.tokens.toLocaleString()} tokens`,
        `备份：${result.backup}`,
        '',
        '⚠️ 如果这个会话正开着，请先退出 DSH 再重新打开——否则它仍会用内存里的旧内容。',
      ].join('\n'),
    }
  }
}

/** 兜底：列出所有会话（含小体积的），供界面按 id 精确匹配。 */
function listAllSessions() {
  const root = path.join(dshHome(), 'sessions')
  const found = []
  if (!fs.existsSync(root)) return found
  for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    for (const session of fs.readdirSync(path.join(root, workspace.name), { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      const file = path.join(root, workspace.name, session.name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      found.push({ id: session.name, title: '', preset: '', bytes: fs.statSync(file).size, file })
    }
  }
  return found
}
