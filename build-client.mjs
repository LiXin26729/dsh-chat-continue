// 把 src/client.js 包成浏览器 bundle：window.__ModuleLoader__.load({ id, factory })。
//
// 刻意不引入打包器：这一半不 import 任何模块（react 由 factory 的 require 提供），
// 没有需要解析或 tree-shake 的东西，包一层就是全部构建。
//
// 用法：node build-client.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const id = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name

const head = `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {\n`
  + 'var module = { exports: {} }; var exports = module.exports;\n'
  + 'try {\n'
const tail = '\n} catch (error) { console.error("[dsh-chat-continue] client half failed to load", error); }\nreturn module.exports; } });\n'

let source = readFileSync(join(root, 'src', 'client.js'), 'utf8')

// 源文件用的是 ESM 语法；这里换成 factory 里的 CommonJS 形式。
// 只处理本项目实际用到的三种写法，够用且可控。
source = source
  .replace(/^export function apply\(/m, 'function apply(')
  .replace(/^export const /gm, 'const ')
  .replace(/^export default /m, 'const __default = ')

source += '\n\nmodule.exports.apply = apply;\n'
  + 'if (typeof name !== "undefined") module.exports.name = name;\n'
  + 'if (typeof inject !== "undefined") module.exports.inject = inject;\n'

if (source.includes('return module.exports; } });')) {
  throw new Error('build-client: src/client.js 已经带有 loader 尾巴，说明它是 bundle 不是源码')
}

mkdirSync(join(root, 'lib'), { recursive: true })
const bundle = head + source + tail
writeFileSync(join(root, 'lib', 'client.js'), bundle)
console.log(`build-client: lib/client.js 写入完成（${bundle.length} 字符，来自 ${source.length}）`)
