import fs from 'node:fs'
import path from 'node:path'
import { decodeText, defaultHeaders, header, requestBuffer } from '../util/net'
import { EngineInput, EngineOutput, throwIfAborted } from './types'
import { attrOf, inlineImgSrc } from '../util/htmlAttrs'

const MAX_ASSET = 4 * 1024 * 1024
const MAX_ASSETS = 150
const MAX_IMAGE = 3 * 1024 * 1024
/** 离线 HTML 内联资源总预算：防止一页塞进几百 MB 资源把内存/磁盘拖垮 */
const MAX_TOTAL_ASSET = 64 * 1024 * 1024
/** 内联资源并发上限：一次发几百个请求会拖慢页面保存，也容易被目标站限流 */
const ASSET_CONCURRENCY = 8

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon'
}

function absolute(raw: string, base: string): string | null {
  try {
    const url = new URL(raw, base)
    return /^https?:$/i.test(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

/** 按并发上限执行异步替换，结果顺序与原文档保持一致 */
async function replaceAsync(
  input: string,
  regex: RegExp,
  fn: (match: string, ...groups: string[]) => Promise<string>,
  limit = ASSET_CONCURRENCY
): Promise<string> {
  const re = new RegExp(regex.source, regex.flags)
  const matches: Array<{ full: string; groups: string[] }> = []
  input.replace(re, (...args) => {
    matches.push({ full: args[0] as string, groups: args.slice(1, args.length - 2) as string[] })
    return args[0]
  })
  if (!matches.length) return input
  const results: string[] = new Array(matches.length)
  let cursor = 0
  const runners = new Array(Math.max(1, Math.min(limit, matches.length))).fill(0).map(async () => {
    for (;;) {
      const index = cursor++
      if (index >= matches.length) return
      const item = matches[index]
      results[index] = await fn(item.full, ...item.groups)
    }
  })
  await Promise.all(runners)
  let index = 0
  return input.replace(re, () => results[index++])
}

/** 网页离线保存：把 CSS / JS / 图片内联进单个 HTML 文件 */
export async function downloadPage(input: EngineInput): Promise<EngineOutput> {
  const headers = defaultHeaders({ ...(input.headers ?? {}) })
  const signal = input.runtime.signal
  throwIfAborted(signal)
  input.runtime.progress(0, 0, '获取网页')
  const page = await requestBuffer(input.url, { headers, timeoutMs: 30000, maxBytes: 20 * 1024 * 1024, signal })
  if (page.status >= 400) throw new Error('HTTP ' + page.status)
  let html = decodeText(page.body, header(page.headers, 'content-type'))
  let used = 0
  let assets = 0
  const full = () => assets >= MAX_ASSETS

  const fetchText = async (url: string): Promise<string | null> => {
    if (used >= MAX_TOTAL_ASSET) return null
    try {
      const res = await requestBuffer(url, { headers, timeoutMs: 15000, maxBytes: Math.min(MAX_ASSET, MAX_TOTAL_ASSET - used), signal })
      if (res.status >= 400) return null
      used += res.body.length
      return decodeText(res.body, header(res.headers, 'content-type'))
    } catch {
      return null
    }
  }

  const fetchImage = async (url: string): Promise<string | null> => {
    if (used >= MAX_TOTAL_ASSET) return null
    try {
      const res = await requestBuffer(url, { headers, timeoutMs: 15000, maxBytes: Math.min(MAX_IMAGE, MAX_TOTAL_ASSET - used), signal })
      if (res.status >= 400 || res.body.length > MAX_IMAGE) return null
      used += res.body.length
      const type = header(res.headers, 'content-type').split(';')[0] || MIME[path.extname(new URL(url).pathname).slice(1).toLowerCase()] || 'application/octet-stream'
      return 'data:' + type + ';base64,' + res.body.toString('base64')
    } catch {
      return null
    }
  }

  // 去掉 CSP，避免离线打开时内联脚本被拦截
  html = html.replace(/<meta[^>]+http-equiv=["']?Content-Security-Policy["']?[^>]*>/gi, '')

  html = await replaceAsync(html, /<link\b[^>]*>/gi, async (tag) => {
    if (!/stylesheet/i.test(tag) || full()) return tag
    const href = attrOf(tag, 'href')
    if (!href) return tag
    const url = absolute(href, input.url)
    if (!url) return tag
    const css = await fetchText(url)
    if (!css) return tag
    assets++
    return '<style data-src="' + url.replace(/"/g, '&quot;') + '">\n' + css.replace(/<\/style/gi, '<\\/style') + '\n</style>'
  })

  html = await replaceAsync(html, /<script\b[^>]*\bsrc=["'][^"']+["'][^>]*>\s*<\/script>/gi, async (tag) => {
    if (full()) return tag
    const src = attrOf(tag, 'src')
    if (!src) return tag
    const url = absolute(src, input.url)
    if (!url) return tag
    const js = await fetchText(url)
    if (!js) return tag
    assets++
    const keepType = /type=["']module["']/i.test(tag) ? ' type="module"' : ''
    return '<script' + keepType + ' data-src="' + url.replace(/"/g, '&quot;') + '">\n' + js.replace(/<\/script/gi, '<\\/script') + '\n</script>'
  })

  html = await replaceAsync(html, /<img\b[^>]*>/gi, async (tag) => {
    if (full()) return tag
    const src = attrOf(tag, 'src')
    if (!src || src.startsWith('data:')) return tag
    const url = absolute(src, input.url)
    if (!url) return tag
    const data = await fetchImage(url)
    if (!data) return tag
    assets++
    return inlineImgSrc(tag, data)
  })

  throwIfAborted(signal)
  if (assets >= MAX_ASSETS) input.runtime.note?.('资源较多，已内联前 ' + assets + ' 个')
  fs.mkdirSync(path.dirname(input.savePath), { recursive: true })
  fs.writeFileSync(input.savePath, html, 'utf8')
  const size = Buffer.byteLength(html, 'utf8')
  input.runtime.progress(size, size, '完成')
  return { file: input.savePath, totalBytes: size }
}
