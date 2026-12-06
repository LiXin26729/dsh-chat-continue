/**
 * 包主入口 = 这个 bundle 的宿主半边。
 *
 * 为什么主入口必须是 `/chat-fix` 而不是 `zero-tools`：DSH 通过**清单行名**去解析
 * 包、再读该包的 `dsh.client` 与 `exports["./client"]` 来加载浏览器半边。
 * 只有行名是**包名本身**（`dsh-chat-continue`）时才会命中；写子路径
 * （`dsh-chat-continue/chat-fix`）不会加载客户端代码——实测踩过。
 *
 * 预设里的零工具插件仍然走子路径 `dsh-chat-continue/zero-tools`，
 * 两者互不影响。
 *
 * @module dsh-chat-continue
 */
export { apply, name, inject, Config } from './chat-fix.js'
