#!/usr/bin/env node
/**
 * 发布工作流在构建完成后调用：把本次 CI 产物的 SHA-256 写回仓库内两份 update.json。
 * 用法：node scripts/ci-update-manifest.mjs <version> <sha256>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const [version, rawSha] = process.argv.slice(2)
const sha = String(rawSha ?? '').trim().toLowerCase()
if (!version) {
  console.error('用法: node scripts/ci-update-manifest.mjs <version> <sha256>')
  process.exit(1)
}
if (!/^[a-f0-9]{64}$/.test(sha)) {
  console.error('SHA-256 格式无效:', rawSha)
  process.exit(1)
}

const root = process.cwd()
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
if (pkg.version !== version) {
  console.error(`版本不一致：参数 ${version}，package.json ${pkg.version}`)
  process.exit(1)
}

const installer = `OmniFetch-${version}-Setup.exe`
const asset = `https://github.com/cookiesky01/OminiFetch/releases/download/v${version}/${installer}`
const proxy = (host) => `${host}/${asset}`
// 与客户端 updater / updater 文档保持同一顺序：ghproxy.net 优先，最后回退 GitHub 直链
const mirrors = [proxy('https://gh-proxy.com'), proxy('https://ghfast.top'), asset]
const date = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
}).format(new Date())

for (const file of ['update.json', 'docs/update.json']) {
  const full = path.join(root, file)
  const data = JSON.parse(readFileSync(full, 'utf8'))
  data.version = version
  data.releaseDate = date
  data.installer = installer
  data.sha256 = sha
  data.mirror = proxy('https://ghproxy.net')
  data.mirrors = mirrors
  writeFileSync(full, JSON.stringify(data, null, 2) + '\n')
}

console.log(`已同步 update.json / docs/update.json：v${version}，SHA-256 ${sha}`)
