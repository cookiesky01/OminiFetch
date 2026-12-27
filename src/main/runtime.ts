import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app } from 'electron'
import { writeFileAtomic } from './util/fsx'

export interface DenoStatus {
  installed: boolean
  version?: string
  path?: string
}

const RELEASE_API = 'https://api.github.com/repos/denoland/deno/releases/latest'
let installing: Promise<DenoStatus> | null = null
let cached: DenoStatus | null = null

function runtimeDir(): string {
  return path.join(app.getPath('userData'), 'runtime')
}

function denoPath(): string {
  return path.join(runtimeDir(), 'deno.exe')
}

function metaPath(): string {
  return path.join(runtimeDir(), 'deno.json')
}

export function denoBin(): string {
  try {
    return fs.existsSync(denoPath()) ? denoPath() : ''
  } catch {
    return ''
  }
}

export function denoStatus(): DenoStatus {
  if (cached) return cached
  const bin = denoBin()
  let version: string | undefined
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath(), 'utf8')) as { version?: string }
    version = typeof meta.version === 'string' ? meta.version : undefined
  } catch {
    /* 没有元数据时按文件存在判断 */
  }
  cached = bin ? { installed: true, version, path: bin } : { installed: false }
  return cached
}

async function runExpand(zip: string, dest: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`],
      { windowsHide: true }
    )
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('解压 Deno 失败：' + stderr.slice(-300)))))
  })
}

/** Deno 安装包只允许从 GitHub 官方发布域下载（防清单/响应被篡改后指向任意地址） */
function isTrustedDenoUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === 'github.com' || host === 'objects.githubusercontent.com' || host === 'release-assets.githubusercontent.com'
  } catch {
    return false
  }
}

/**
 * 下载并安装 Deno（YouTube 的 JS 验证需要运行时）。
 * 优先使用 GitHub 发布清单里的 sha256；校验不通过绝不安装。
 */
export function ensureDenoRuntime(onProgress?: (percent: number) => void): Promise<DenoStatus> {
  const current = denoStatus()
  if (current.installed) return Promise.resolve(current)
  if (installing) return installing
  installing = (async () => {
    fs.mkdirSync(runtimeDir(), { recursive: true })
    const response = await fetch(RELEASE_API, {
      headers: { 'User-Agent': 'OmniFetch', Accept: 'application/vnd.github+json' },
      // 无超时的 fetch 在 GitHub 不可达时会一直挂着，下载按钮永久转圈
      signal: AbortSignal.timeout(30000)
    })
    if (!response.ok) throw new Error('获取 Deno 版本失败（HTTP ' + response.status + '）')
    const release = (await response.json()) as {
      tag_name?: string
      assets?: Array<{ name?: string; digest?: string; browser_download_url?: string; size?: number }>
    }
    const version = String(release.tag_name ?? '').replace(/^v/i, '')
    const asset = (release.assets ?? []).find((item) => item.name === 'deno-x86_64-pc-windows-msvc.zip')
    if (!asset?.browser_download_url) throw new Error('Deno 发布里没有 Windows x64 安装包')
    if (!isTrustedDenoUrl(asset.browser_download_url)) throw new Error('Deno 下载地址不在 GitHub 官方域，已拒绝')
    const expected = String(asset.digest ?? '').replace(/^sha256:/i, '').toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Deno 安装包缺少 sha256 校验值，已拒绝下载')

    const zip = path.join(runtimeDir(), 'deno-download.zip')
    const binResponse = await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': 'OmniFetch' },
      signal: AbortSignal.timeout(300000)
    })
    if (!binResponse.ok || !binResponse.body) throw new Error('下载 Deno 失败（HTTP ' + binResponse.status + '）')
    const total = Number(binResponse.headers.get('content-length') ?? asset.size ?? 0)
    let received = 0
    const hash = crypto.createHash('sha256')
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        hash.update(chunk)
        if (total > 0) onProgress?.(Math.min(0.99, received / total))
        callback(null, chunk)
      }
    })
    await pipeline(Readable.fromWeb(binResponse.body as never), meter, fs.createWriteStream(zip))
    const actual = hash.digest('hex')
    if (actual !== expected) {
      try {
        fs.rmSync(zip, { force: true })
      } catch {
        /* ignore */
      }
      throw new Error('Deno 安装包 SHA-256 校验不通过，已删除')
    }

    const extractDir = path.join(runtimeDir(), 'deno-extract')
    fs.rmSync(extractDir, { recursive: true, force: true })
    await runExpand(zip, extractDir)
    const found = path.join(extractDir, 'deno.exe')
    if (!fs.existsSync(found)) throw new Error('Deno 安装包里没有 deno.exe')
    fs.renameSync(found, denoPath())
    fs.rmSync(extractDir, { recursive: true, force: true })
    fs.rmSync(zip, { force: true })
    await writeFileAtomic(metaPath(), JSON.stringify({ version, installedAt: Date.now(), sha256: expected }, null, 2))
    cached = { installed: true, version, path: denoPath() }
    onProgress?.(1)
    return cached
  })().finally(() => {
    installing = null
  })
  return installing
}

/** 给 yt-dlp 的 JS 运行时参数：有 Deno 用 Deno，否则交给 yt-dlp 自己探测系统 node */
export function jsRuntimeArgs(): string[] {
  const bin = denoBin()
  return bin ? ['--js-runtimes', 'deno:' + bin] : []
}
