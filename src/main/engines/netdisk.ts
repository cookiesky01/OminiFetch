// 网盘下载引擎：取平台登录 Cookie → 适配器解析直链 → 交给多连接 HTTP 引擎（失败自动降级单连接）
import { createDecipheriv } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { session } from 'electron'
import type { NetdiskItemRef, NetdiskProvider } from '../../shared/netdisk'
import { getNetdiskAdapter } from '../netdisk'
import { decodeMegaKey, splitFileKey } from '../netdisk/mega'
import { downloadHttp } from './http'
import { EngineInput, EngineOutput, isAbortError, throwIfAborted } from './types'

/** 各平台登录态所在的 Cookie 域 */
const COOKIE_DOMAINS: Record<NetdiskProvider, string[]> = {
  baidu: ['.baidu.com'],
  quark: ['.quark.cn'],
  pan123: ['.123pan.com', '.123pan.cn', '.123684.com'],
  mega: ['.mega.nz']
}

async function loginCookies(provider: NetdiskProvider): Promise<string> {
  try {
    const partition = session.fromPartition('persist:omni')
    const pairs: string[] = []
    const seen = new Set<string>()
    for (const domain of COOKIE_DOMAINS[provider] ?? []) {
      const list = await partition.cookies.get({ domain })
      for (const cookie of list) {
        if (seen.has(cookie.name)) continue
        seen.add(cookie.name)
        pairs.push(cookie.name + '=' + cookie.value)
      }
    }
    return pairs.join('; ')
  } catch {
    // 未登录 / 分区不可用时为空，适配器会给出「需要登录」的提示
    return ''
  }
}

/** 从网盘任务信息里取出 32 字节的 Mega 文件密钥（列表/单文件分享两种来源） */
function megaFileKey(ref: NetdiskItemRef): Buffer | undefined {
  const candidates: unknown[] = [ref.file.data?.key, ref.extra?.key]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue
    try {
      const key = decodeMegaKey(candidate)
      if (key.length === 32) return key
    } catch {
      /* 换下一个来源 */
    }
  }
  return undefined
}

/**
 * Mega 分享的内容是端到端加密的：直链下载得到的是密文，必须用文件密钥做 AES-128-CTR 解密。
 * 先把密文下到临时文件，再流式解密到最终路径（密文与明文等长，进度按密文大小计）。
 */
async function downloadMegaDecrypted(
  input: EngineInput,
  ref: NetdiskItemRef,
  resolved: { url: string; headers?: Record<string, string>; size?: number },
  adapterLabel: string
): Promise<EngineOutput> {
  const fileKey = megaFileKey(ref)
  if (!fileKey) {
    throw new Error('Mega 文件缺少解密密钥，无法还原文件内容，请重新解析分享链接后再下载')
  }
  fs.mkdirSync(input.tempDir, { recursive: true })
  const cipherPath = path.join(input.tempDir, 'mega-cipher-' + Date.now().toString(36) + '.bin')
  try {
    // 密文同样走多连接 + 限速 + 站点自适应；Range 被拒时 downloadHttp 内部自动降级单连接
    await downloadHttp({
      ...input,
      savePath: cipherPath,
      url: resolved.url,
      headers: { ...(input.headers ?? {}), ...(resolved.headers ?? {}) },
      direct: true
    })
    throwIfAborted(input.runtime.signal)
    if (!fs.existsSync(cipherPath)) throw new Error(adapterLabel + '下载没有生成文件')
    input.runtime.note?.(adapterLabel + '文件已下载，正在解密…')
    const { aesKey, iv } = splitFileKey(fileKey)
    fs.mkdirSync(path.dirname(input.savePath), { recursive: true })
    // iv = nonce(8 字节) + 计数器(8 字节，从 0 开始)，与 Mega 的 AES-128-CTR 规则一致
    const decipher = createDecipheriv('aes-128-ctr', aesKey, iv)
    await pipeline(
      createReadStream(cipherPath),
      decipher,
      createWriteStream(input.savePath),
      { signal: input.runtime.signal }
    )
    const size = fs.statSync(input.savePath).size
    if (size <= 0) throw new Error(adapterLabel + '解密后文件为空，请重新解析分享链接后再下载')
    if (resolved.size !== undefined && resolved.size > 0 && size !== resolved.size) {
      input.runtime.note?.('解密后大小 ' + size + ' 字节与分享标注的 ' + resolved.size + ' 字节不一致，文件可能不完整')
    }
    input.runtime.progress(size, size, '完成')
    return { file: input.savePath, totalBytes: size }
  } catch (err) {
    // 解密/下载失败时不要留下半成品，避免用户看到大小正确但内容损坏的文件
    try {
      fs.rmSync(input.savePath, { force: true })
    } catch {
      /* 忽略清理失败 */
    }
    throw err
  } finally {
    try {
      fs.rmSync(cipherPath, { force: true })
    } catch {
      /* 忽略清理失败 */
    }
  }
}

export async function downloadNetdisk(input: EngineInput): Promise<EngineOutput> {
  const ref: NetdiskItemRef | undefined = input.netdisk
  if (!ref) throw new Error('缺少网盘文件信息，请重新解析分享链接')
  const adapter = getNetdiskAdapter(ref.provider)
  if (!adapter) throw new Error('暂不支持该网盘：' + ref.provider)
  throwIfAborted(input.runtime.signal)

  const cookie = await loginCookies(ref.provider)
  input.runtime.note?.('正在解析' + adapter.label + '下载地址…')
  let resolved
  try {
    resolved = await adapter.resolve(ref, ref.file, {
      cookie,
      signal: input.runtime.signal,
      note: (message) => input.runtime.note?.(message)
    })
  } catch (err) {
    if (isAbortError(err) || input.runtime.signal.aborted) throw err
    const message = (err as Error).message
    // 适配器的报错已经说明「需要登录」，这里只补一句「去哪儿登录」，避免同一句话重复两遍
    const loginButton = ref.provider === 'pan123' ? '扫码登录' : '登录'
    const hint =
      adapter.needsLogin && !cookie ? '（可在资源卡片上点「' + loginButton + '」后重试）' : ''
    throw new Error(adapter.label + '下载地址解析失败：' + message + hint)
  }
  throwIfAborted(input.runtime.signal)
  if (!resolved?.url) throw new Error(adapter.label + '没有返回可用的下载地址')
  input.runtime.note?.('开始下载 ' + (resolved.filename || ref.file.name))
  // Mega 是端到端加密的：直链给的是密文，下载完必须用文件密钥解密后再落盘
  if (ref.provider === 'mega') {
    return downloadMegaDecrypted(input, ref, resolved, adapter.label)
  }
  // 直链同样支持 Range：优先多连接（断点续传 / 全局限速 / 站点自适应）；
  // 网盘直链拒绝 Range 时 downloadHttp 会自动降级单连接，无需在这里重复兜底。
  const output = await downloadHttp({
    ...input,
    url: resolved.url,
    headers: { ...(input.headers ?? {}), ...(resolved.headers ?? {}) },
    direct: true
  })
  // 直链返回的名字和分享里的文件名不一致时以分享名为准（保存路径在入队时已确定，这里只做大小兜底）
  if (!fs.existsSync(input.savePath)) throw new Error('网盘下载没有生成文件')
  return output
}
