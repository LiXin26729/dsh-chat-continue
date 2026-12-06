window.__ModuleLoader__.load({ id: "dsh-chat-continue", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
try {
// dsh-chat-continue 的浏览器半边。
//
// 只做一件事：往会话的「⋯」菜单里加两项——「衔接对话」和「删除」。
// 真正的文件操作在宿主侧（lib/chat-fix.js 注册的路由），这里只发同源请求。
//
// 注意：客户端 bundle 由 build-client.mjs 包裹成
// window.__ModuleLoader__.load({ id, factory })，react 通过 factory 的 require 注入。

const ROUTE = '/plugins/dsh-chat-continue'

/** 发一个宿主请求，失败时把错误也整理成一句话。 */
async function callHost(action, sessionId) {
  const response = await fetch(`${ROUTE}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
  let payload = null
  try { payload = await response.json() } catch { payload = null }
  if (!payload) throw new Error(`服务端返回了 ${response.status}`)
  return payload
}

/** 「衔接对话」：摘思维链、压工具输出、切预设、清缓存，然后提示重启。 */
async function linkSession(sessionId) {
  try {
    const result = await callHost('link', sessionId)
    if (!result.ok) {
      window.alert('衔接失败：\n' + (result.message ?? (result.problems ?? []).join('\n') ?? '未知错误'))
      return
    }
    const lines = [`已衔接：${result.actions?.length ? '' : ''}`]
    for (const action of result.actions ?? []) lines.push('· ' + action)
    if (result.before && result.after) {
      lines.push('', `体积：${result.before.tokens.toLocaleString()} → ${result.after.tokens.toLocaleString()} tokens`)
    }
    lines.push('', '现在请**退出 DSH 并重新打开**，之后这个会话就能正常对话了。')
    window.alert(lines.join('\n'))
  } catch (error) {
    window.alert('衔接失败：' + (error && error.message ? error.message : String(error)))
  }
}

/** 「删除」：把会话目录移到 deleted-sessions，可找回。 */
async function deleteSession(sessionId, title) {
  const confirmed = window.confirm(`确定删除「${title || '这个会话'}」吗？\n\n文件会移到 deleted-sessions，需要时可以找回。`)
  if (!confirmed) return
  try {
    const result = await callHost('delete', sessionId)
    window.alert(result.ok ? '已删除。' : '删除失败：' + (result.message ?? '未知错误'))
  } catch (error) {
    window.alert('删除失败：' + (error && error.message ? error.message : String(error)))
  }
}

function apply(ctx) {
  ctx.inject(['contextMenus'], (owner) => {
    const menus = owner.get('contextMenus')
    ctx.effect(() => menus.register({
      id: 'session.chatfix',
      target: 'session',
      order: 500,
      observe: () => [],
      resolve: (target) => [
        {
          id: 'chatfix-link',
          label: '衔接对话（转陪聊模式）',
          run: () => { void linkSession(target.sessionId) },
        },
        {
          id: 'chatfix-delete',
          label: '删除会话',
          separatorBefore: true,
          run: () => { void deleteSession(target.sessionId, target.displayTitle) },
        },
      ],
    }), 'chat-fix context menu')
  })
}

const name = 'dsh-chat-continue/client'


module.exports.apply = apply; module.exports.name = name;

} catch (error) { console.error("[dsh-chat-continue] client half failed to load", error); }
return module.exports; } });
