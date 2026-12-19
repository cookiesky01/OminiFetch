// 网盘适配器共用的 HTTP 帮助函数（纯 Node / 全局 fetch，不依赖 electron，便于单元测试）。
import type { NetdiskProvider } from '../../shared/netdisk'
import type { NetdiskContext } from './types'

export const NETDISK_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

/** 部分平台接口要求带 Referer / Origin，按平台给默认值 */
export function providerHeaders(provider: NetdiskProvider): Record<string, string> {
  switch (provider) {
    case 'baidu':
      return { Referer: 'https://pan.baidu.com/', Origin: 'https://pan.baidu.com' }
    case 'quark':
      return { Referer: 'https://pan.quark.cn/', Origin: 'https://pan.quark.cn' }
    case 'pan123':
      return { Referer: 'https://www.123pan.com/', platform: 'web', 'App-Version': '3' }
    case 'mega':
      return { Referer: 'https://mega.nz/', Origin: 'https://mega.nz' }
  }
}

function fetchOf(ctx: NetdiskContext): typeof fetch {
  return ctx.fetchImpl ?? fetch
}

function mergeSignal(
  signal?: AbortSignal,
  timeoutMs = 25_000
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('网盘请求超时')), timeoutMs)
  // 不阻塞进程退出
  ;(timer as unknown as { unref?: () => void }).unref?.()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export interface NetdiskFetchOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  /** POST 的 JSON 请求体 */
  json?: unknown
  /** POST 的表单请求体（字符串） */
  body?: string
  timeoutMs?: number
}

/** 发请求并返回原始文本；HTTP 状态码不在这里判断（网盘接口常常 200 带错误码） */
export async function fetchText<T = string>(
  ctx: NetdiskContext,
  provider: NetdiskProvider,
  url: string,
  options: NetdiskFetchOptions = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'User-Agent': NETDISK_UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...providerHeaders(provider),
    ...(options.headers ?? {})
  }
  if (ctx.cookie) headers.Cookie = ctx.cookie
  let body: string | undefined
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.json)
  } else if (options.body !== undefined) {
    body = options.body
  }
  const merged = mergeSignal(ctx.signal, options.timeoutMs)
  try {
    const response = await fetchOf(ctx)(url, {
      method: options.method ?? (body === undefined ? 'GET' : 'POST'),
      headers,
      body,
      signal: merged.signal,
      redirect: 'follow'
    })
    const text = await response.text()
    if (!response.ok && !/^\s*[[{]/.test(text)) {
      throw new Error(provider + ' 接口 HTTP ' + response.status)
    }
    return text as T
  } finally {
    // 请求结束后必须清掉超时器与外部 signal 监听，长任务里多次请求否则会累积监听器
    merged.cleanup()
  }
}

/** 发请求并解析 JSON；解析失败给出可读错误 */
export async function fetchJson<T = unknown>(
  ctx: NetdiskContext,
  provider: NetdiskProvider,
  url: string,
  options: NetdiskFetchOptions = {}
): Promise<T> {
  const text = await fetchText<string>(ctx, provider, url, options)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(provider + ' 返回了无法识别的数据')
  }
}
