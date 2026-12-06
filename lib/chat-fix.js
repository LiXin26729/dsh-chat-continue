/**
 * `/chat-fix` —— 在 DSH 里直接体检、修复"太大打不开"的导入会话。
 *
 * 为什么要有它：修一个会话原本要关软件、开终端、敲 node、还得先查到会话 id。
 * 90% 的人走到一半就放弃了。这个命令把整套动作搬进输入框。
 *
 * 安全约定（与 session-fix 一致）：
 *   - 不带 `apply` 就只读不写；
 *   - 写入前备份到会话目录的 `.backups/`；
 *   - 只碰 `~/.dsh/sessions/` 下的日志，不碰工作区登记与插件配置；
 *   - 拒绝修复当前正在使用的会话。
 *
 * @module dsh-chat-continue/chat-fix
 */
import fs from 'node:fs'
import path from 'node:path'
import { applyFix, dshHome, inspect, listCandidates, measure, readContextPressure, readLog, CONTEXT_WINDOW, CHARS_PER_TOKEN } from './session-fix.js'

/** Cordis 插件名。 */
export const name = 'chat-fix-command'

/** 需要命令注册表。 */
export const inject = ['commands']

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

export function apply(ctx) {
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
          const more = candidates.length > shown.length
            ? `\n（共 ${candidates.length} 个，按体积排序，只显示前 ${shown.length} 个）`
            : ''
          return {
            kind: 'success',
            text: [
              `体积 ≥900KB 的会话共 ${candidates.length} 个${more}`,
              '',
              'ID        体积      tokens       占比   来源  标题',
              ...rows,
              '',
              'ID 是会话 id 的前 8 位，可直接复制。',
              '用法：/chat-fix <ID> 体检（只读）｜/chat-fix <ID> apply 修复',
              '⚠️ = 接近或超出上下文窗口，大概率打不开',
              '「实测」来自运行时记录的上下文大小，最准；「估算」按字符数推算，可能偏高。',
            ].join('\n'),
          }
        }

        // 容错：用户可能照着文档把 <ID> 连尖括号一起打进来，或包了引号/书名号。
        const cleaned = raw
          .replace(/[<>【】「」『』"'']/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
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

        if (resetCacheOnly && !shouldApply) {
          const cache = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${hit.id}.json`)
          if (!fs.existsSync(cache)) return { kind: 'success', text: '没有投影缓存，这个会话下次打开会直接读日志。' }
          fs.rmSync(cache)
          return { kind: 'success', text: `已清除投影缓存：${hit.title || '（无标题）'}\n重新打开该会话即可（在 DSH 里，不必重启）。` }
        }

        const result = applyFix(hit.file, { runtimeTokens: readContextPressure(hit.id)?.tokens })
        if (!result.ok) {
          return { kind: 'error', text: `修复中止（未写入）：\n${result.problems.join('\n')}` }
        }
        return {
          kind: 'success',
          text: [
            `已修复：${hit.title || '（无标题）'}`,
            ...result.actions.map((a) => '· ' + a),
            `体积：${result.before.tokens.toLocaleString()} → ${result.after.tokens.toLocaleString()} tokens（${percent(result.after.chars)}）`,
            `备份：${result.backup}`,
            '',
            '⚠️ 如果这个会话现在正开着，请**关掉它再重新打开**（或重启 DSH）——否则它仍会用内存里的旧内容。',
          ].join('\n'),
        }
      } catch (error) {
        return { kind: 'error', text: `出错：${error && error.message ? error.message : String(error)}\n\n${USAGE}` }
      }
    },
  }), 'chat-fix command')
}
