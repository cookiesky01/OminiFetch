// tsc 编译出来的是 .js，但根 package.json 不是 type=module；
// 这里补一个 {"type":"module"}，让 node --test 能直接 import 编译产物。
// 另外 tsc 以 Bundler 解析保留无扩展名的相对导入（如 import './http'），
// Node ESM 要求写全 .js，这里统一补上（只处理 .out 里的编译产物）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '.out')
fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n', 'utf8')

/** 相对导入没有扩展名时补 .js（Node ESM 不允许省略扩展名） */
function fixSpecifier(file, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return spec
  if (/\.(?:js|mjs|cjs|json)$/.test(spec)) return spec
  const target = path.resolve(path.dirname(file), spec)
  if (fs.existsSync(target + '.js')) return spec + '.js'
  if (fs.existsSync(path.join(target, 'index.js'))) return spec.replace(/\/+$/, '') + '/index.js'
  return spec
}

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full)
      continue
    }
    if (!entry.name.endsWith('.js')) continue
    const source = fs.readFileSync(full, 'utf8')
    const fixed = source.replace(
      /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"]+)\2/g,
      (match, head, quote, spec) => head + quote + fixSpecifier(full, spec) + quote
    )
    if (fixed !== source) fs.writeFileSync(full, fixed, 'utf8')
  }
}

walk(outDir)
