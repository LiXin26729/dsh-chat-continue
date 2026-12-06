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
import { applyFix, dshHome, inspect, listCandidates, measure, readLog, CONTEXT_WINDOW, CHARS_PER_TOKEN } from './session-fix.js'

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
          const lines = candidates.slice(0, 12).map((c) => {
            const log = readLog(c.file)
            const m = measure(log.events)
            return `· ${(c.title || '（无标题）').slice(0, 24)}  [${shortId(c.id)}]  ${(c.bytes / 1048576).toFixed(1)}MB  ≈${m.tokens.toLocaleString()} tokens（${percent(m.chars)}）`
          })
          return {
            kind: 'success',
            text: [`发现 ${candidates.length} 个体积偏大的会话：`, ...lines, '', '用 /chat-fix <id前几位> 查看详情；加 apply 才真正修改。'].join('\n'),
          }
        }

        const parts = raw.split(/\s+/)
        const prefix = parts[0]
        const shouldApply = parts.slice(1).some((p) => p.toLowerCase() === 'apply')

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

        const result = applyFix(hit.file)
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
            '重启 DSH 后，重新打开这个会话即可。',
          ].join('\n'),
        }
      } catch (error) {
        return { kind: 'error', text: `出错：${error && error.message ? error.message : String(error)}\n\n${USAGE}` }
      }
    },
  }), 'chat-fix command')
}
