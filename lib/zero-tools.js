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
 * 读出当前作用域能看到的全局工具名，不依赖任何公开枚举接口。
 *
 * `restrict()` 对未知名字会报错，并在错误信息里列出所有已知的全局工具——这是该
 * 服务唯一暴露出来的枚举面。探测调用必定抛错，因此不会留下任何限制。
 *
 * @param {import('@deepseek-ai/dsh-tools').Tools} tools - 工具注册表。
 * @returns {string[]} 全局工具名，可能为空数组。
 */
function globalToolNames(tools) {
  try {
    tools.restrict({ deny: ['\u0000dsh-chat-preset-probe'] })
  } catch (error) {
    const message = String((error && error.message) || '')
    const matched = /known global tools:\s*([\s\S]*)$/.exec(message)
    if (!matched) return []
    const listed = matched[1].trim()
    if (listed === '' || listed === '(none)') return []
    return listed
      .split(',')
      .map((entry) => entry.trim().replace(/^"|"$/g, ''))
      .filter((entry) => entry.length > 0)
  }
  return []
}

/**
 * 对本 agent 屏蔽全部全局工具。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - agent 作用域上下文。
 * @param {{ deny?: string[] }} [config] - 额外要屏蔽的工具名。
 */
export function apply(ctx, config = {}) {
  const extraDeny = Array.isArray(config.deny) ? config.deny : []

  ctx.effect(() => {
    const names = globalToolNames(ctx.tools)
    const deny = [...new Set([...names, ...extraDeny])]
    if (deny.length === 0) return () => {}
    return ctx.tools.restrict({ deny })
  }, 'chat-zero-tools.restrict()')
}
