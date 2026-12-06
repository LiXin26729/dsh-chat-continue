// 冒烟测试：加载宿主入口与客户端 bundle，确认导出齐全。
//
// 为什么需要它：删掉 Config 导出但忘了同步 lib/index.js 的 re-export，
// 会让整个插件模块链接失败——宿主不起、菜单消失，而语法检查查不出来。
//
// 用法：node tools/smoke.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const problems = []

// 1) 宿主入口
try {
  const entry = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
  if (typeof entry.apply !== 'function') problems.push('lib/index.js 没有导出 apply')
  if (!Array.isArray(entry.inject)) problems.push('lib/index.js 没有导出 inject')
  else if (!entry.inject.includes('commands')) problems.push('inject 里缺少 commands')
} catch (error) {
  problems.push('lib/index.js 加载失败：' + error.message)
}

// 2) 核心模块
for (const modulePath of ['lib/session-fix.js', 'lib/link.js', 'lib/zero-tools.js']) {
  try {
    await import(pathToFileURL(path.join(root, modulePath)).href)
  } catch (error) {
    problems.push(`${modulePath} 加载失败：${error.message}`)
  }
}

// 3) 客户端 bundle：必须是合法的 loader 包装，且没有残留 import/export
const clientPath = path.join(root, 'lib', 'client.js')
if (!fs.existsSync(clientPath)) {
  problems.push('lib/client.js 不存在（先运行 node build-client.mjs）')
} else {
  const source = fs.readFileSync(clientPath, 'utf8')
  if (!source.startsWith('window.__ModuleLoader__.load(')) problems.push('lib/client.js 不是 loader 包装')
  if (/^\s*(import|export)\s/m.test(source)) problems.push('lib/client.js 里还有未转换的 import/export')
  if (!source.includes('module.exports.apply')) problems.push('lib/client.js 没有导出 apply')
}

if (problems.length > 0) {
  console.error('冒烟测试未通过：')
  for (const problem of problems) console.error('  · ' + problem)
  process.exit(1)
}

console.log('冒烟测试通过：宿主入口、核心模块、客户端 bundle 都能加载')
