window.__ModuleLoader__.load({ id: "dsh-chat-continue", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
try {
// dsh-chat-continue 的浏览器半边。
//
// 只做一件事：往会话的「⋯」菜单里加两项——「衔接对话」和「删除」。
// 真正的文件操作在宿主侧（lib/chat-fix.js 注册的路由），这里只发同源请求。
//
// 加载状态会回报给宿主（/client-loaded），可以用 /plugins/dsh-chat-continue/status 查，
// 避免"静默失败、只能猜"。

const ROUTE = '/plugins/dsh-chat-continue'

/** 静态注入：与官方客户端插件一致的形式，服务名即 `contextMenus`。 */
const inject = ['contextMenus']

/** 回报加载状态；失败也不能让插件本身抛错。 */
function report(payload) {
  try {
    void fetch(`${ROUTE}/client-loaded`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch { /* 旁路，不影响主流程 */ }
}

/** 发一个宿主请求，失败时把错误也整理成一句话。 */
async function callHost(action, sessionId, extra = {}) {
  const response = await fetch(`${ROUTE}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, ...extra }),
  })
  let payload = null
  try { payload = await response.json() } catch { payload = null }
  if (!payload) throw new Error(`服务端返回了 ${response.status}`)
  return payload
}

/** 「衔接对话」：摘思维链、压工具输出、切预设、清缓存，然后提示重启。 */
async function linkSession(sessionId, mode = 'chat') {
  try {
    const result = await callHost('link', sessionId, { mode })
    if (!result.ok) {
      window.alert('衔接失败：\n' + (result.message ?? (result.problems ?? []).join('\n') ?? '未知错误'))
      return
    }
    const lines = [`已生成：「${result.title || '对话'}」`]
    for (const action of result.actions ?? []) lines.push('· ' + action)
    lines.push(
      '',
      '⚠️ 请退出 DSH 后重新打开：会话列表由 DSH 缓存，不重启看不到这条新会话。',
      '重启后在左侧列表里找上面那个标题，点开就能继续聊。',
      '原会话一个字都没动。',
    )
    if (!result.fit) lines.push('', '⚠️ 这个会话仍然偏大，打开后如果提示超窗，请用更大窗口的模型，或告诉我再做一次。')
    window.alert(lines.join('\n'))
  } catch (error) {
    window.alert('衔接失败：' + (error && error.message ? error.message : String(error)))
  }
}

/** 「切换为陪聊模式」：把已有会话的预设从 chat（官方）改成 chat-continue（我们的）。 */
async function switchToChat(sessionId) {
  try {
    const result = await callHost('switch', sessionId)
    window.alert(result.ok ? (result.message ?? '已切换') : '切换失败：' + (result.message ?? '未知错误'))
  } catch (error) {
    window.alert('切换失败：' + (error && error.message ? error.message : String(error)))
  }
}

/** 「删除」：先从会话列表移除（立刻反馈），文件随后移入回收站。 */
async function deleteSession(sessionId, title) {
  const confirmed = window.confirm(`确定删除「${title || '这个会话'}」吗？\n\n会话会从列表移除，文件移入 Windows 回收站（可还原）。`)
  if (!confirmed) return
  try {
    const result = await callHost('delete', sessionId)
    const lines = [result.ok ? (result.message ?? '已删除') : '删除失败：' + (result.message ?? '未知错误')]
    if (result.ok) lines.push('', '提示：侧栏的刷新由 DSH 控制，可能要点开别的工作区或重启才能看到它消失。')
    window.alert(lines.join('\n'))
  } catch (error) {
    window.alert('删除失败：' + (error && error.message ? error.message : String(error)))
  }
}

function apply(ctx) {
  try {
    ctx.contextMenus.register({
      id: 'session.chatfix',
      target: 'session',
      order: 500,
      observe: () => [],
      resolve: (target) => [
        {
          id: 'chatfix-link',
          label: '生成衔接对话（对话模式）',
          run: () => { void linkSession(target.sessionId, 'chat') },
        },
        {
          id: 'chatfix-link-standard',
          label: '生成衔接对话（标准模式）',
          run: () => { void linkSession(target.sessionId, 'standard') },
        },
        {
          id: 'chatfix-switch',
          label: '切换为对话模式',
          run: () => { void switchToChat(target.sessionId) },
        },
        {
          id: 'chatfix-delete',
          label: '删除会话',
          separatorBefore: true,
          run: () => { void deleteSession(target.sessionId, target.displayTitle) },
        },
      ],
    })
    report({ ok: true, inject: 'contextMenus' })
  } catch (error) {
    report({ ok: false, message: error && error.message ? error.message : String(error) })
  }
}

const name = 'dsh-chat-continue/client'


module.exports.apply = apply;
if (typeof name !== "undefined") module.exports.name = name;
if (typeof inject !== "undefined") module.exports.inject = inject;

} catch (error) { console.error("[dsh-chat-continue] client half failed to load", error); }
return module.exports; } });
