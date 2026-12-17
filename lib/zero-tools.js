/**
 * 把一个 agent 能看到的 **host 层（全局）工具** 全部屏蔽掉。
 *
 * 为什么需要它：
 *   DSH 有少数工具挂在 host 层，每个会话都会看到，跟选哪个预设无关。预设只能
 *   "加"工具，不能"减"，所以一个"纯对话"预设照样会在每次请求里带上这些工具的
 *   schema。实测下来，只要请求里还带着工具定义，模型就会把自己当成"在系统里执行
 *   任务的助手"，语气和思维链一起跑偏——哪怕只剩两个边角工具也一样。
 *
 *   `tools.restrict({ deny })` 是官方提供的逃生门：它按 **agent 作用域** 屏蔽
 *   全局工具，不动预设自己注册的工具，也不影响别的会话。
 *
 * 为什么不写死工具名：不同安装环境里全局工具不一样（装了 MCP 就会更多）。
 * Tools 服务没有公开的枚举接口，但它的报错会列出所有已知全局工具——所以我们先用
 * 一个必然不存在的名字探一次，从报错里读出清单，再按清单全量屏蔽。探测那一次会
 * 抛错、但不会改动任何状态。
 *
 * @module dsh-chat-preset/zero-tools
 */

/** Cordis 插件名。 */
export const name = 'chat-zero-tools'

/** 需要屏蔽的注册表。 */
export const inject = ['tools']

/**
 * 探测当前 DSH 版本的 restrict() 语义。
 *
 * - 旧版（0.2.2 / 0.3.0-rc.1）：未知的 deny 名字会抛错，并在错误里列出全部全局工具。
 * - 新版（0.3.0-rc.3 起）：deny 接受任意名字（不再抛错）；只有 allow 才会校验名字。
 *   探测调用会成功并返回一个 disposer——必须立刻释放，别留下无意义的限制层。
 *
 * @returns {string[] | null} 旧版：全局工具名数组；新版：null（改用 allow: []）
 */
function probeOldSemantics(tools) {
  let dispose
  try {
    dispose = tools.restrict({ deny: ['\u0000dsh-chat-preset-probe'] })
  } catch (error) {
    const message = String((error && error.message) || '')
    const matched = /known (?:global|inherited) tools:\s*([\s\S]*)$/.exec(message)
    if (!matched) return []
    const listed = matched[1].trim()
    if (listed === '' || listed === '(none)') return []
    return listed.split(',').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter((entry) => entry.length > 0)
  }
  try { if (typeof dispose === 'function') dispose() } catch { /* 释放探测层失败不影响结果 */ }
  return null
}

/**
 * 对本 agent 屏蔽全部全局工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - agent 作用域上下文。
 * @param {{ deny?: string[] }} [config] - 额外要屏蔽的工具名。
 */
/**
 * 一个"什么都不提供"的根工具注册表。
 *
 * 0.3.0-rc.3 起，`tools.restrict()` 只能屏蔽"继承来的工具"；`cua_run_code` 这类
 * 直接挂在 Agent 作用域上的工具不受它影响。官方「聊天模式」用的是
 * `tool-registry-native` 的 `allow` 白名单来滤掉它们。我们手动装一个空的根注册表
 * 达到同样效果——只影响本预设的 Agent 作用域。
 */
function emptyRootRegistry() {
  return {
    register: () => () => {},
    include: () => () => {},
    get: () => undefined,
    getAll: () => [],
  }
}

export function apply(ctx, config = {}) {
  const extraDeny = Array.isArray(config.deny) ? config.deny : []

  ctx.effect(() => {
    const names = probeOldSemantics(ctx.tools)
    if (names === null) {
      // 新版（0.3.0-rc.3+）：先尝试装空的根注册表（连 Agent 作用域上的工具一起挡）；
      // 装不上（或接口变了）再退回 inherit 的 restrict({ allow: [] })。
      const disposers = []
      if (typeof ctx.tools.setRoot === 'function') {
        try { disposers.push(ctx.tools.setRoot(emptyRootRegistry())) } catch { /* 已有根注册表或其他原因 → 退回 restrict */ }
      }
      try { disposers.push(ctx.tools.restrict({ allow: [] })) } catch { /* 忽略 */ }
      return () => { for (const d of disposers) { try { if (typeof d === 'function') d() } catch { /* ignore */ } } }
    }
    const deny = [...new Set([...names, ...extraDeny])]
    if (deny.length === 0) return () => {}
    return ctx.tools.restrict({ deny })
  }, 'chat-zero-tools.restrict()')
}
