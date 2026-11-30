// 静态一致性检查：import 了目标文件没导出的名字（含目标文件不存在）
// 用法：node scripts/check-imports.mjs   （或 npm run check:imports）
// 只做一件事：把「import 的名字对不上目标文件的导出」这类运行时才炸、测试又照不到的错提前抓出来。
// 已知不检查：用了某符号但没声明/没导入（正则版误报太多，见 git 历史的 .tmp/check-undefined.mjs）
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, resolve, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKIP_DIRS = new Set(['node_modules', '.tmp', '_archive', 'extensions', '.git'])

const files = []
function walk(d) {
  let names = []
  try { names = readdirSync(d) } catch { return }
  for (const n of names) {
    if (SKIP_DIRS.has(n)) continue
    const p = join(d, n)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) walk(p)
    else if (['.js', '.mjs', '.cjs'].includes(extname(n))) files.push(p)
  }
}
for (const d of ['src', 'test', 'client', 'scripts']) walk(join(root, d))

const exportCache = new Map()
function exportsOf(file) {
  if (exportCache.has(file)) return exportCache.get(file)
  let src
  try { src = readFileSync(file, 'utf8') } catch { exportCache.set(file, null); return null }
  const names = new Set()
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1])
  for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const seg = part.trim()
      if (!seg) continue
      const as = seg.split(/\s+as\s+/)
      names.add((as[1] || as[0]).trim())
    }
  }
  if (/export\s+default/.test(src)) names.add('default')
  exportCache.set(file, names)
  return names
}

// 把 /**/ 块注释和 // 行注释抹成空白，避免注释里的 import 被当真
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
}

const problems = []
let checked = 0
for (const f of files) {
  const src = stripComments(readFileSync(f, 'utf8'))
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
    // 模板字符串里的假 import（测试里动态生成文件时常见）跳过：往前找同一起始行的反引号
    const lineStart = src.lastIndexOf('\n', m.index) + 1
    const line = src.slice(lineStart, src.indexOf('\n', m.index) === -1 ? undefined : src.indexOf('\n', m.index))
    if (line.includes('`')) continue
    // 双引号 / 单引号字符串里的假 import（测试里用 assert.match 校正常见）也跳过：
    // 数一下 import 前面有多少个引号，奇数说明它落在字符串字面量里
    const before = line.slice(0, line.indexOf('import'))
    if ((before.match(/["'`]/g) || []).length % 2 === 1) continue
    checked++
    const target = resolve(dirname(f), m[2])
    const ns = exportsOf(target)
    const rel = f.slice(root.length + 1).replace(/\\/g, '/')
    if (!ns) { problems.push(`${rel}: 导入目标不存在 ${m[2]}`); continue }
    for (const part of m[1].split(',')) {
      const seg = part.trim()
      if (!seg) continue
      const name = seg.split(/\s+as\s+/)[0].trim()
      if (!ns.has(name)) problems.push(`${rel}: 从 ${m[2]} 导入了不存在的 ${name}`)
    }
  }
}

if (problems.length) {
  console.log(problems.join('\n'))
  console.log(`\n共 ${problems.length} 处（检查 ${checked} 条 import）`)
  process.exitCode = 1
} else {
  console.log(`import/export 一致性 OK（${checked} 条 import，${files.length} 个文件）`)
}
