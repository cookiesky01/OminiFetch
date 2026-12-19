import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import { withNodeProxy } from './util/nodeProxy'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

class CookieJar {
  private store = new Map<string, string>()

  add(setCookie: string[] | undefined | string): void {
    const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []
    for (const line of list) {
      const pair = line.split(';')[0]
      const index = pair.indexOf('=')
      if (index <= 0) continue
      const name = pair.slice(0, index).trim()
      const value = pair.slice(index + 1).trim()
      if (name) this.store.set(name, value)
    }
  }

  header(): string {
    return [...this.store.entries()].map(([name, value]) => name + '=' + value).join('; ')
  }
}

interface Response {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
  url: string
}

function abortError(): Error {
  const err = new Error('ABORTED')
  err.name = 'AbortError'
  return err
}

function request(
  url: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string
    jar?: CookieJar
    redirects?: number
    xhr?: boolean
    signal?: AbortSignal
  } = {}
): Promise<Response> {
  const redirects = options.redirects ?? 5
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError())
      return
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      reject(new Error('无效的网盘链接'))
      return
    }
    const mod = parsed.protocol === 'https:' ? https : http
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: 'text/html,application/json,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(options.xhr ? { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/plain, */*' } : {}),
      ...(options.headers ?? {})
    }
    if (options.jar) {
      const cookie = options.jar.header()
      if (cookie) headers.Cookie = cookie
    }
    const req = mod.request(parsed, withNodeProxy(parsed, { method: options.method ?? 'GET', headers, timeout: 30000 }), (res) => {
      options.jar?.add(res.headers['set-cookie'])
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume()
        request(new URL(res.headers.location, url).href, { ...options, redirects: redirects - 1 }).then(resolve, reject)
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 24 * 1024 * 1024) {
          req.destroy(new Error('响应过大'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks), url }))
      res.on('error', reject)
    })
    const onAbort = () => req.destroy(abortError())
    options.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => options.signal?.removeEventListener('abort', onAbort))
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('网盘请求超时')))
    if (options.body) req.write(options.body)
    req.end()
  })
}

function parseJson(text: string): Record<string, any> | null {
  try {
    return JSON.parse(text) as Record<string, any>
  } catch {
    return null
  }
}

function extractJsonBlock(html: string, marker: string): Record<string, any> | null {
  const index = html.indexOf(marker)
  if (index < 0) return null
  const start = html.indexOf('{', index)
  if (start < 0) return null
  let depth = 0
  for (let i = start; i < html.length; i++) {
    const char = html[i]
    if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1)) as Record<string, any>
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 从 start 处的 `{` / `[` 起，做「字符串感知」的括号配对后 JSON.parse（旧实现不识别字符串里的括号） */
function extractJsonAt(html: string, start: number, open: '{' | '['): any | null {
  if (start < 0 || html[start] !== open) return null
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const char = html[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === open) depth++
    else if (char === close) {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/**
 * 解析百度分享页里的数据块。
 * 新版分享页把数据放在 `<script id="locals-data" type="application/json">` 的纯 JSON 里
 * （`share_uk` / `shareid` / `file_list` 都在其中，JSON 写法是 `"share_uk":"..."`）；
 * 旧版是内联 `locals.mset({...})`，键值写成 JS 对象风格 `share_uk: "..."`。
 * 两种都要兼容，否则会误报「分享页参数不完整」，整条分享退化成「网页离线保存」。
 */
function parseSharePage(html: string): { shareUk: string; shareid: string; files: ShareFile[] } {
  let data: Record<string, any> | null = null
  const script = /<script[^>]*id=["']locals-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)
  if (script) data = parseJson(script[1].trim())
  if (!data) data = extractJsonBlock(html, 'locals.mset(')

  // 兼容 "share_uk":"123"、share_uk: "123"、\"share_uk\":\"123\" 三种写法
  const scalar = (name: string): string =>
    new RegExp(name + '["\\\'\\\\]*\\s*:\\s*["\\\'\\\\]*(\\d+)', 'i').exec(html)?.[1] ?? ''
  const shareUk = String(data?.share_uk ?? '') || scalar('share_uk')
  const shareid = String(data?.shareid ?? '') || scalar('shareid')

  let files: ShareFile[] = Array.isArray(data?.file_list) ? (data!.file_list as ShareFile[]) : []
  if (!files.length) {
    const at = html.indexOf('"file_list"')
    const bracket = at >= 0 ? html.indexOf('[', at) : -1
    const parsed = extractJsonAt(html, bracket, '[')
    if (Array.isArray(parsed)) files = parsed as ShareFile[]
  }
  return { shareUk, shareid, files }
}

function extractSurl(input: string): string {
  const direct = /[?&]surl=([\w-]+)/i.exec(input)
  if (direct) return direct[1]
  const match = /\/s\/1([\w-]+)/i.exec(input)
  if (match) return match[1]
  throw new Error('无法识别百度网盘分享链接')
}

interface ShareFile {
  fs_id: number | string
  server_filename?: string
  filename?: string
  size?: number
  isdir?: number
  path?: string
  server_mtime?: number
}

/**
 * 从文件列表里挑选最新安装包：
 * 优先文件名包含目标版本号，其次修改时间最新，最后体积最大。
 */
function pickInstaller(files: ShareFile[], versionHint?: string): ShareFile | null {
  const real = files.filter((file) => !file.isdir)
  const candidates = real.filter((file) => /\.(exe|msi|zip|7z)$/i.test(file.server_filename ?? file.filename ?? ''))
  if (!candidates.length) return null
  const hint = (versionHint ?? '').replace(/^v/i, '').toLowerCase()
  if (hint) {
    const exact = candidates.find((file) =>
      (file.server_filename ?? file.filename ?? '').toLowerCase().includes(hint)
    )
    if (exact) return exact
  }
  return candidates.sort((a, b) => {
    const time = (b.server_mtime ?? 0) - (a.server_mtime ?? 0)
    if (time !== 0) return time
    return (b.size ?? 0) - (a.size ?? 0)
  })[0]
}

/** 建 Cookie 容器（带上内置浏览器的登录态）。分享密码 Cookie BDCLND 可能属于上一次的提取码，
 *  所以第一次失败后 openShareHtml 会用全新会话再试一次，而不是在这里猜测哪个 Cookie 有问题。 */
function newJar(cookies?: string): CookieJar {
  const jar = new CookieJar()
  if (!cookies) return jar
  jar.add(
    cookies
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean)
  )
  return jar
}

/** 打开分享页并（必要时）提交提取码，返回出现 file_list 的页面 HTML */
async function openShareOnce(
  sharePage: string,
  withPwd: string,
  pwd: string,
  jar: CookieJar,
  signal?: AbortSignal
): Promise<string> {
  const surl = extractSurl(sharePage)
  let response = await request(withPwd, { jar, signal })
  let html = response.body.toString('utf8')
  let verifyError = ''
  if (!/file_list/.test(html)) {
    if (!pwd) throw new Error('该分享需要提取码')
    const verify = await request(
      'https://pan.baidu.com/share/verify?surl=' + surl + '&t=' + Date.now() +
        '&channel=chunlei&web=1&app_id=250528&clienttype=0',
      {
        method: 'POST',
        jar,
        xhr: true,
        signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Referer: 'https://pan.baidu.com/share/init?surl=' + surl
        },
        body: 'pwd=' + encodeURIComponent(pwd) + '&vcode=&vcode_str='
      }
    )
    // errno 130/105 等表示提取码错误或要求验证码，直接透出原因，避免用户以为是网络问题
    const result = parseJson(verify.body.toString('utf8'))
    if (result && Number(result.errno) !== 0) {
      verifyError = 'errno=' + result.errno + (result.err_msg ? ' ' + String(result.err_msg) : '')
    }
    response = await request(withPwd, { jar, signal })
    html = response.body.toString('utf8')
  }
  if (!/file_list/.test(html)) {
    const captcha = /-62|验证码|安全验证/.test(verifyError)
    throw new Error(
      captcha
        ? '百度网盘要求安全验证（' + (verifyError || '需要验证码') + '）。请点「在内置浏览器验证百度分享」完成滑块/登录后重新解析'
        : verifyError
          ? '百度网盘提取码校验未通过（' + verifyError + '），提取码可能错误或需要验证码，请稍后重试'
          : '无法打开分享页面（提取码可能错误，或百度要求验证码/登录），请稍后重试'
    )
  }
  return html
}

/** 先用登录 Cookie 打开分享页；失败的另一个常见原因是登录态失效/冲突，此时换干净会话再试一次 */
async function openShareHtml(
  sharePage: string,
  withPwd: string,
  pwd: string,
  cookies?: string,
  signal?: AbortSignal
): Promise<{ html: string; jar: CookieJar }> {
  const attempts = cookies ? [cookies, ''] : ['']
  let lastError: Error | null = null
  for (const cookie of attempts) {
    if (signal?.aborted) throw abortError()
    const jar = newJar(cookie)
    try {
      return { html: await openShareOnce(sharePage, withPwd, pwd, jar, signal), jar }
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = err as Error
    }
  }
  throw lastError ?? new Error('无法打开分享页面')
}

/** 百度分享列表单页上限；超过 100 个文件的目录必须翻页，否则会静默丢文件 */
const SHARE_PAGE_SIZE = 100
const SHARE_MAX_PAGES = 50

async function listShareDir(
  shareUk: string,
  shareid: string,
  dirPath: string,
  jar: CookieJar,
  referer: string,
  signal?: AbortSignal
): Promise<ShareFile[]> {
  const out: ShareFile[] = []
  for (let page = 1; page <= SHARE_MAX_PAGES; page++) {
    if (signal?.aborted) throw abortError()
    const list = await request(
      'https://pan.baidu.com/share/list?uk=' + shareUk + '&shareid=' + shareid +
        '&order=time&desc=1&showempty=0&web=1&page=' + page + '&num=' + SHARE_PAGE_SIZE +
        '&dir=' + encodeURIComponent(dirPath) +
        '&t=' + Date.now() + '&channel=chunlei&web=1&app_id=250528&clienttype=0',
      { jar, xhr: true, signal, headers: { Referer: referer } }
    )
    const json = parseJson(list.body.toString('utf8'))
    if (Number(json?.errno) !== 0) {
      // 第 1 页失败直接放弃该目录；后续页失败说明已到末尾
      if (page === 1) return out
      break
    }
    const listed = Array.isArray(json?.list) ? (json!.list as ShareFile[]) : []
    out.push(...listed)
    if (listed.length < SHARE_PAGE_SIZE) break
  }
  return out
}

/** 在分享里广度优先查找文件（支持深层子目录与目录翻页） */
async function findShareFile(
  shareUk: string,
  shareid: string,
  rootFiles: ShareFile[],
  match: (file: ShareFile) => boolean,
  jar: CookieJar,
  referer: string,
  maxDepth = 6,
  signal?: AbortSignal
): Promise<ShareFile | null> {
  const hit = rootFiles.find(match)
  if (hit) return hit
  const seen = new Set<string>()
  let pending = rootFiles.filter((file) => file.isdir)
  for (let depth = 0; pending.length && depth < maxDepth; depth++) {
    const level = pending
    pending = []
    for (const dir of level) {
      if (signal?.aborted) throw abortError()
      const dirPath = String(dir.path ?? '/')
      if (seen.has(dirPath)) continue
      seen.add(dirPath)
      const listed = await listShareDir(shareUk, shareid, dirPath, jar, referer, signal)
      const found = listed.find(match)
      if (found) return found
      for (const child of listed) if (child.isdir) pending.push(child)
    }
  }
  return null
}

/** 解析百度网盘分享链接，返回直链（尽力而为，可能因验证码/风控失败） */
export async function resolveBaiduShare(
  shareUrl: string,
  password?: string,
  cookies?: string,
  versionHint?: string,
  targetFsId?: string,
  signal?: AbortSignal
): Promise<{ dlink: string; filename: string; size?: number }> {
  const surl = extractSurl(shareUrl)
  const pwd = password ?? /[?&]pwd=([\w]+)/.exec(shareUrl)?.[1] ?? ''
  const sharePage = 'https://pan.baidu.com/s/1' + surl
  const withPwd = pwd ? sharePage + '?pwd=' + encodeURIComponent(pwd) : sharePage
  const { html, jar } = await openShareHtml(sharePage, withPwd, pwd, cookies, signal)

  const { shareUk, shareid, files } = parseSharePage(html)
  if (!shareUk || !shareid) throw new Error('分享页面缺少必要参数')
  if (!files.length) throw new Error('分享页面中没有文件列表（可能需要登录或人机验证）')

  let chosen: ShareFile | null = null
  if (targetFsId) {
    // 指定文件：逐层递归查找（分享里的文件可能位于两级以上子目录）
    chosen = await findShareFile(
      shareUk,
      shareid,
      files,
      (file) => String(file.fs_id) === String(targetFsId),
      jar,
      withPwd,
      6,
      signal
    )
    if (!chosen) throw new Error('分享中未找到指定文件')
  } else {
    // 更新场景：先看当前层级是否有安装包（根目录同时放最新 exe 和 old 文件夹时优先根目录）
    chosen = pickInstaller(files, versionHint)
    if (!chosen) {
      chosen = await findShareFile(
        shareUk,
        shareid,
        files,
        (file) => pickInstaller([file], versionHint) === file,
        jar,
        withPwd,
        6,
        signal
      )
    }
    if (!chosen) throw new Error('分享中未找到安装包文件（请确认根目录或 old 同级目录下有 exe）')
  }

  const tpl = await request(
    'https://pan.baidu.com/share/tplconfig?shareid=' + shareid + '&uk=' + shareUk +
      '&fields=sign,timestamp&channel=chunlei&web=1&app_id=250528&clienttype=0',
    { jar, xhr: true, signal, headers: { Referer: withPwd } }
  )
  const tplJson = parseJson(tpl.body.toString('utf8'))
  const sign = String(tplJson?.data?.sign ?? '')
  const timestamp = String(tplJson?.data?.timestamp ?? '')
  if (!sign || !timestamp) throw new Error('百度网盘未返回下载签名（可能触发风控）')

  const download = await request(
    'https://pan.baidu.com/share/download?sign=' + encodeURIComponent(sign) +
      '&timestamp=' + timestamp + '&channel=chunlei&web=1&app_id=250528&clienttype=0',
    {
      method: 'POST',
      jar,
      xhr: true,
      signal,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Referer: withPwd
      },
      // fs_id 可能是超过 2^53 的整数：不要经过 Number 转换，原样回传避免精度丢失
      body: 'fid_list=' + encodeURIComponent(JSON.stringify([chosen.fs_id])) + '&encrypt=0'
    }
  )
  const result = parseJson(download.body.toString('utf8'))
  if (Number(result?.errno) !== 0 || !result?.dlink) {
    const errno = Number(result?.errno)
    const hint =
      errno === 2 || errno === -9
        ? '；百度网盘要求登录后才能下载，请在应用内重新登录百度网盘（登录态可能已失效）后重试'
        : ''
    throw new Error('百度网盘未返回直链（errno=' + String(result?.errno ?? 'unknown') + '）' + hint)
  }
  return {
    dlink: String(result.dlink),
    filename: String(chosen.server_filename ?? 'baidu-file'),
    size: chosen.size
  }
}

export interface BaiduEntry {
  fid: string
  filename: string
  size: number
  path: string
}

async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const run = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()))
  return results
}

/** 列出百度网盘分享中的文件（只读取列表，不取下载直链） */
export async function listBaiduShare(
  shareUrl: string,
  password?: string,
  options: { skipOld?: boolean; cookies?: string; signal?: AbortSignal; onEntries?: (entries: BaiduEntry[]) => void } = {}
): Promise<BaiduEntry[]> {
  // 带登录 Cookie 才能列出「仅自己可见 / 需要登录」的分享；匿名分享不传也能列。
  // 登录态失效/冲突时 openShareHtml 会自动换干净会话重试一次
  const surl = extractSurl(shareUrl)
  const pwd = password ?? /[?&]pwd=([\w]+)/.exec(shareUrl)?.[1] ?? ''
  const sharePage = 'https://pan.baidu.com/s/1' + surl
  const withPwd = pwd ? sharePage + '?pwd=' + encodeURIComponent(pwd) : sharePage
  const { html, jar } = await openShareHtml(sharePage, withPwd, pwd, options.cookies, options.signal)

  const { shareUk, shareid, files: rootFiles } = parseSharePage(html)
  if (!shareUk || !shareid) throw new Error('百度网盘分享页参数不完整')
  if (!rootFiles.length) throw new Error('百度网盘分享中没有文件')

  const out: BaiduEntry[] = []
  // 目录用「父目录」记录，不能直接用 file.path：share/list 返回的 path 已含文件名，
  // 再和文件名拼一次会得到 A/B.exe/B.exe 这种重复路径（标题也会跟着重复）
  const add = (files: ShareFile[], parent: string) => {
    for (const file of files) {
      if (file.isdir) continue
      out.push({
        fid: String(file.fs_id),
        filename: String(file.server_filename ?? file.filename ?? 'baidu-file'),
        size: Number(file.size ?? 0),
        path: parent
      })
    }
  }
  add(rootFiles, '/')
  if (out.length) options.onEntries?.(out.slice())

  // 逐层展开子目录（最多 6 层，防止异常分享产生无限递归）。
  // 同一层最多 4 个目录并发，避免文件多/目录深时串行等上好几分钟。
  let pending: ShareFile[] = rootFiles.filter((file) => file.isdir)
  for (let depth = 0; pending.length && depth < 6; depth += 1) {
    if (options.signal?.aborted) throw abortError()
    const level = pending.filter((dir) => {
      // 更新场景跳过 old 之类的历史版本目录，避免把旧安装包也列出来；
      // 网盘资源分类（skipOld=false）要完整列出分享内容，不能吞掉文件
      if (options.skipOld !== false && (/\/old(\/|$)/i.test(dir.path ?? '') || /^old([-_ ]|$)/i.test(dir.server_filename ?? ''))) return false
      return true
    })
    if (!level.length) break
    const listedLevels = await mapLimit(level, 4, async (dir) => {
      if (options.signal?.aborted) throw abortError()
      const dirPath = String(dir.path ?? '/')
      const listed = await listShareDir(shareUk, shareid, dirPath, jar, withPwd, options.signal)
      return { dirPath, listed }
    })
    pending = []
    for (const { dirPath, listed } of listedLevels) {
      const before = out.length
      add(listed, dirPath)
      if (out.length > before) options.onEntries?.(out.slice(before))
      for (const child of listed) if (child.isdir) pending.push(child)
    }
  }
  return out
}

/** 网盘下载直链时使用的 UA（百度按 UA 校验直链权限） */
export const BAIDU_UA = 'netdisk;11.0.0;PC;PC-Windows;10.0.19045;WindowsBaiduYunGuanJia'

/** 使用网盘 UA 下载直链（单连接兜底：写 .part 再改名，失败不留半截文件） */
export function downloadBaiduFile(
  dlink: string,
  dest: string,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
  referer = 'https://pan.baidu.com/',
  ua = BAIDU_UA
): Promise<number> {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const part = dest + '.part'
  return new Promise((resolve, reject) => {
    let settled = false
    let stream: fs.WriteStream | null = null
    let req: http.ClientRequest | null = null

    const cleanupPart = () => {
      try {
        if (stream) {
          stream.destroy()
          stream = null
        }
        if (fs.existsSync(part)) fs.unlinkSync(part)
      } catch {
        /* ignore */
      }
    }

    const fail = (err: Error) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      try {
        req?.destroy()
      } catch {
        /* ignore */
      }
      cleanupPart()
      reject(err)
    }

    const onAbort = () => {
      const error = new Error('ABORTED')
      error.name = 'AbortError'
      fail(error)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const finish = (received: number) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      try {
        // 目标已存在时覆盖（重试/更新场景）
        fs.renameSync(part, dest)
        resolve(received)
      } catch (err) {
        cleanupPart()
        reject(err as Error)
      }
    }

    const visit = (url: string, redirects: number) => {
      const target = new URL(url)
      req = (target.protocol === 'https:' ? https : http).request(
        target,
        withNodeProxy(target, {
          method: 'GET',
          headers: { 'User-Agent': ua, Referer: referer, Accept: '*/*' },
          timeout: 60000
        }),
        (res: IncomingMessage) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
            res.resume()
            visit(new URL(res.headers.location, url).href, redirects - 1)
            return
          }
          if (status !== 200 && status !== 206) {
            res.resume()
            fail(new Error('直链下载失败：HTTP ' + status))
            return
          }
          const contentType = String(res.headers['content-type'] ?? '')
          if (/text\/html/i.test(contentType)) {
            res.resume()
            fail(new Error('直链返回的是网页而不是文件（可能触发风控或需要登录）'))
            return
          }
          const total = Number(res.headers['content-length'] ?? 0)
          stream = fs.createWriteStream(part)
          // 磁盘写满 / 权限不足等必须捕获，否则 stream 的 error 会变成未处理异常
          stream.on('error', (err) => fail(err as Error))
          let received = 0
          res.on('data', (chunk: Buffer) => {
            if (settled || !stream) return
            received += chunk.length
            // 写不动时先暂停读取，避免内存堆积
            if (!stream.write(chunk)) {
              res.pause()
              stream.once('drain', () => res.resume())
            }
            onProgress(received, total)
          })
          res.on('end', () => {
            if (settled || !stream) return
            stream.end(() => finish(received))
          })
          res.on('error', (err) => fail(err))
          res.on('aborted', () => fail(new Error('下载被中断')))
        }
      )
      req.on('error', (err) => fail(err))
      req.on('timeout', () => req?.destroy(new Error('下载超时')))
      req.end()
    }
    visit(dlink, 5)
  })
}
