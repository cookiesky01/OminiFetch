import { BrowserWindow, session } from 'electron'
import { PARTITION } from './util/constants'
import { appIconPath } from './util/appIcon'
import { SniffOutcome } from '../shared/types'
import { isSameSiteUrl } from './util/urls'
import { sleep } from './util/fsx'

const MEDIA_HINT = /\.(mp4|m4v|mkv|webm|mov|flv|f4v|ts|m4s|mts|mxf|vob|rm|asf|wtv|mp3|m4a|m4b|aac|flac|wav|ogg|oga|opus|wma|mid|midi|aif|aiff|caf|m3u8|mpd|jpg|jpeg|png|gif|webp|avif|heic|heif|jfif|jxl|bmp|svg|pdf|epub|mobi|azw3|azw|fb2|djvu|zip|rar|7z|tar|gz|zst|lz4|br|iso|srt|ass|ssa|vtt|lrc|ttml|dfxp|sbv)(\?|#|$)/i

const DOM_COLLECT = `(() => {
  const out = new Set()
  const add = (v) => {
    if (!v || typeof v !== 'string') return
    const s = v.replace(/\\\\\\//g, '/').trim()
    if (!s || s.startsWith('data:') || s.startsWith('blob:') || s.startsWith('javascript:') || s.startsWith('#')) return
    try { out.add(new URL(s, location.href).href) } catch (e) {}
  }
  const attrs = ['src', 'data-src', 'data-original', 'data-url', 'data-lazy-src', 'data-video-src', 'data-play-url',
    'data-video', 'data-mp4', 'data-m3u8', 'data-play', 'data-href', 'href', 'poster', 'content', 'srcset', 'data-srcset']
  const seen = new Set()
  const visit = (root) => {
    if (!root || seen.has(root)) return
    seen.add(root)
    root.querySelectorAll('img,video,audio,source,track,a,link,meta,iframe,embed,object,input,button').forEach((el) => {
      for (const a of attrs) {
        const v = el.getAttribute && el.getAttribute(a)
        if (a === 'srcset' || a === 'data-srcset') {
          if (v) v.split(',').forEach((part) => add(part.trim().split(/\\s+/)[0]))
        } else add(v)
      }
      if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') { add(el.currentSrc); add(el.src); add(el.getAttribute('data-src')) }
      if (el.shadowRoot) visit(el.shadowRoot)
    })
  }
  visit(document)
  // 同一页面上大量站点用 Shadow DOM / 自定义播放器封装，遍历一遍所有元素的 shadowRoot
  try {
    document.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) visit(el.shadowRoot) })
  } catch (e) {}
  // 播放器 / 页面脚本里的媒体地址（jwplayer、video.js、内联 JSON 等）
  try {
    const re = /https?:\\/\\/[^"'\\\\\\s<>|]+?\\.(?:mp4|m4v|mkv|webm|mov|flv|f4v|m3u8|mpd|mp3|m4a|m4b|aac|flac|wav|ogg|oga|opus|wma|ape|mts|mxf|vob|rm|asf|wtv|mid|midi|aif|aiff|caf|jpg|jpeg|png|gif|webp|avif|heic|heif|jfif|jxl|bmp|svg|pdf|epub|mobi|azw3|azw|fb2|djvu|zip|rar|7z|tar|gz|zst|lz4|br|iso|srt|ass|ssa|vtt|lrc|ttml|dfxp|sbv)(?:\\?[^"'\\\\\\s<>|]*)?/gi
    const found = document.documentElement.innerHTML.match(re) || []
    for (const item of found) add(item)
  } catch (e) {}
  try {
    performance.getEntriesByType('resource').forEach((e) => add(e.name))
  } catch (e) {}
  return { title: document.title || '', urls: Array.from(out).slice(0, 4000) }
})()`

function extractHeader(headers: Record<string, string[]> | undefined, name: string): string {
  if (!headers) return ''
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] ?? '' : String(v)
  }
  return ''
}

/**
 * 抓包监听必须全局只注册一次：Electron 的 webRequest 每个事件只能挂一个 listener，
 * 每次嗅探都注册会互相覆盖（多链接并行解析时先开始的嗅探拿不到任何请求）。
 * 这里改成「单监听 + 按 webContentsId 分发」，每个嗅探窗口只收自己的请求。
 */
type SniffHandler = (details: Electron.OnResponseStartedListenerDetails) => void
const sniffHandlers = new Map<number, SniffHandler>()
let sniffListenerInstalled = false

function installSniffListener(): void {
  if (sniffListenerInstalled) return
  sniffListenerInstalled = true
  try {
    session.fromPartition(PARTITION).webRequest.onResponseStarted((details) => {
      const id = typeof details.webContentsId === 'number' ? details.webContentsId : -1
      const handler = sniffHandlers.get(id)
      if (handler) {
        try {
          handler(details)
        } catch {
          /* 单个请求处理失败不影响整次嗅探 */
        }
        return
      }
      // 老版本 Electron 不返回 webContentsId：只有一个嗅探在跑时直接交给它
      if (id === -1 && sniffHandlers.size === 1) {
        const only = sniffHandlers.values().next().value
        try {
          only?.(details)
        } catch {
          /* ignore */
        }
      }
    })
  } catch {
    /* 注册失败时仍可用 DOM 采集兜底 */
  }
}

function extractContentType(headers: Record<string, string[]> | undefined): string {
  return extractHeader(headers, 'content-type')
}

/**
 * 防盗链 CDN 经常要求原样回放页面发出的 Referer / Origin / UA，否则直链 403。
 * onResponseStarted 拿不到请求头，所以另外用观察型事件 onSendHeaders 按 URL 先存一份。
 */
const KEEP_REQUEST_HEADERS = ['referer', 'origin', 'user-agent']
const sniffRequestHeaders = new Map<number, Map<string, Record<string, string>>>()
let headersListenerInstalled = false

function installHeadersListener(): void {
  if (headersListenerInstalled) return
  headersListenerInstalled = true
  try {
    session.fromPartition(PARTITION).webRequest.onSendHeaders((details) => {
      const id = typeof details.webContentsId === 'number' ? details.webContentsId : -1
      if (id < 0) return
      const store = sniffRequestHeaders.get(id)
      if (!store) return
      const raw = (details.requestHeaders ?? {}) as Record<string, string>
      const picked: Record<string, string> = {}
      for (const [name, value] of Object.entries(raw)) {
        if (KEEP_REQUEST_HEADERS.includes(name.toLowerCase()) && typeof value === 'string' && value) picked[name] = value
      }
      if (!Object.keys(picked).length) return
      const key = details.url.split('#')[0]
      if (!store.has(key) && store.size >= 4000) return
      store.set(key, picked)
    })
  } catch {
    /* 请求头采集失败时退化为默认 Referer */
  }
}

function parseDispositionName(headers: Record<string, string[]> | undefined): string {
  const raw = extractHeader(headers, 'content-disposition')
  if (!raw) return ''
  const star = /filename\*\s*=\s*([^;]+)/i.exec(raw)
  if (star) {
    const value = star[1].trim().replace(/^UTF-8''/i, '').replace(/^"|"$/g, '')
    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/i.exec(raw) ?? /filename\s*=\s*([^;]+)/i.exec(raw)
  return plain ? plain[1].trim().replace(/^"|"$/g, '') : ''
}

export async function sniffPage(
  url: string,
  options: { waitMs?: number; timeoutMs?: number; visible?: boolean; signal?: AbortSignal } = {}
): Promise<SniffOutcome> {
  const waitMs = options.waitMs ?? 3000
  const timeoutMs = options.timeoutMs ?? 35000
  const captures = new Map<string, SniffOutcome['captures'][number]>()
  const warnings: string[] = []

  const onResponse = (details: Electron.OnResponseStartedListenerDetails) => {
    const target = details.url
    if (!target || !/^https?:/i.test(target)) return
    const ct = extractContentType(details.responseHeaders as unknown as Record<string, string[]>)
    const isInteresting =
      /^(media|xhr|fetch|other|image|script|stylesheet)$/i.test(details.resourceType || '') ||
      /video\/|audio\/|mpegurl|dash\+xml|image\/|javascript|ecmascript|text\/css|font\/|application\/(pdf|zip|x-rar|x-7z-compressed|vnd\.rar|epub\+zip|octet-stream|x-mpegurl|vnd\.apple\.mpegurl)/i.test(ct) ||
      MEDIA_HINT.test(target)
    if (!isInteresting) return
    const key = target.split('#')[0]
    if (captures.has(key)) return
    const responseHeaders = details.responseHeaders as unknown as Record<string, string[]>
    const length = Number(extractHeader(responseHeaders, 'content-length')) || 0
    const reqHeaders = sniffRequestHeaders.get(wcId)?.get(key)
    const filename = parseDispositionName(responseHeaders)
    captures.set(key, {
      url: target,
      contentType: ct,
      resourceType: details.resourceType || '',
      status: details.statusCode || 0,
      size: length > 0 ? length : undefined,
      headers: reqHeaders && Object.keys(reqHeaders).length ? { ...reqHeaders } : undefined,
      filename: filename || undefined
    })
  }

  const win = new BrowserWindow({
    show: !!options.visible,
    width: 1180,
    height: 800,
    autoHideMenuBar: true,
    title: 'OmniFetch 嗅探',
    icon: appIconPath(),
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      images: true
    }
  })

  // 按 webContentsId 注册到全局分发器，多个嗅探并行时不会互相抢监听
  const wcId = win.webContents.id
  installSniffListener()
  installHeadersListener()
  sniffHandlers.set(wcId, onResponse)
  sniffRequestHeaders.set(wcId, new Map())

  // 嗅探窗口可能为了触发媒体请求而自动播放，必须静音，避免用户突然听到声音
  win.webContents.setAudioMuted(true)
  // 嗅探窗口只用于被动观察：拒绝所有弹窗（弹窗会继承持久会话 Cookie 且不会被 finally 销毁），
  // 并阻止页面把窗口导航/重定向到原站点之外
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (details) => {
    if (!isSameSiteUrl(url, details.url)) details.preventDefault()
  })
  win.webContents.on('will-redirect', (details) => {
    if (!isSameSiteUrl(url, details.url)) details.preventDefault()
  })

  const onAbort = () => {
    try {
      if (!win.isDestroyed()) win.destroy()
    } catch {
      /* ignore */
    }
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    await withTimeout(win.loadURL(url), timeoutMs, '页面加载超时')
    if (options.signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
    await sleep(500)
    // 渐进式滚动 + 点开「加载更多」：懒加载列表/瀑布流只在滚到附近才请求真实媒体地址。
    // 已经抓到资源且连续两轮没有新增时提前结束，不必每次都等满 4 轮。
    const LOAD_MORE = `(() => {
      try {
        const re = /加载更多|查看更多|展开更多|显示更多|更多内容|点击加载|load ?more|show ?more|see ?more/i
        let clicked = 0
        document.querySelectorAll('button,a,[role=button],div[class*=more],span[class*=more]').forEach((el) => {
          if (clicked >= 4) return
          const text = (el.textContent || '').trim()
          if (!text || text.length > 24) return
          if (!re.test(text)) return
          try { el.click(); clicked++ } catch (e) {}
        })
        window.scrollBy(0, Math.round(window.innerHeight * 1.4))
        return true
      } catch (e) { return false }
    })()`
    let unchangedRounds = 0
    let lastCaptureCount = -1
    for (let step = 0; step < 4; step++) {
      try {
        await win.webContents.executeJavaScript(LOAD_MORE)
      } catch {
        /* ignore */
      }
      await sleep(450)
      const count = captures.size
      if (count > 0 && count === lastCaptureCount) {
        unchangedRounds++
        if (unchangedRounds >= 2) break
      } else {
        unchangedRounds = 0
      }
      lastCaptureCount = count
    }
    try {
      await win.webContents.executeJavaScript('window.scrollTo(0, document.body.scrollHeight); true')
      await sleep(400)
    } catch {
      /* ignore */
    }
    if (/y\.qq\.com|qqmusic\.com|douyin\.com|iesdouyin\.com|douyu\.com|huya\.com|kuaishou\.com|xiaohongshu\.com|weibo\.com/i.test(url)) {
      try {
        await win.webContents.executeJavaScript(`(() => {
          try {
            document.querySelectorAll('button,a,[class*=play],[class*=Play]').forEach((el) => {
              const text = ((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || '')) || '') + el.className + el.textContent
              if (/play|播放/i.test(text)) { try { el.click() } catch (e) {} }
            })
            document.querySelectorAll('audio,video').forEach((el) => { try { el.play() } catch (e) {} })
          } catch (e) {}
          return true
        })()`)
      } catch {
        /* ignore */
      }
    }
    // 已经抓到资源就少等一会儿；没有资源的页面仍等满 waitMs，避免漏掉慢请求
    await sleep(captures.size > 0 ? Math.min(waitMs, 1200) : waitMs)
    if (options.signal?.aborted || win.isDestroyed()) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
    let dom: { title: string; urls: string[] } = { title: '', urls: [] }
    try {
      dom = (await win.webContents.executeJavaScript(DOM_COLLECT)) as { title: string; urls: string[] }
    } catch (err) {
      warnings.push('页面脚本读取失败: ' + (err as Error).message)
    }
    if (win.isDestroyed()) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
    return {
      pageUrl: win.webContents.getURL() || url,
      pageTitle: dom.title || win.webContents.getTitle() || '',
      captures: [...captures.values()],
      domUrls: dom.urls ?? [],
      warnings
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    sniffHandlers.delete(wcId)
    sniffRequestHeaders.delete(wcId)
    if (!win.isDestroyed()) win.destroy()
  }
}

let loginWin: BrowserWindow | null = null
let loginWaiters: Array<() => void> = []

export function openLoginWindow(url: string): Promise<void> {
  // 登录窗口单例：批量任务失败或重复点击时复用已有窗口，避免叠出多个内置登录窗。
  // 同一站点只聚焦已有窗口（不重新加载，避免打断正在登录）；切到其它站点才在原窗口导航。
  if (loginWin && !loginWin.isDestroyed()) {
    const currentHost = (() => {
      try {
        return new URL(loginWin!.webContents.getURL()).hostname
      } catch {
        return ''
      }
    })()
    const targetHost = (() => {
      try {
        return new URL(url).hostname
      } catch {
        return ''
      }
    })()
    try {
      if (loginWin.isMinimized()) loginWin.restore()
      loginWin.show()
      loginWin.focus()
      if (targetHost && currentHost !== targetHost) void loginWin.loadURL(url).catch(() => undefined)
    } catch {
      /* ignore */
    }
    return new Promise((resolve) => loginWaiters.push(resolve))
  }
  const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 1180,
      height: 820,
      autoHideMenuBar: true,
      backgroundColor: '#0b1220',
      title: '登录后关闭本窗口 · OmniFetch',
      icon: appIconPath(),
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false
      }
    })
    win.webContents.setUserAgent(UA)
    win.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:/i.test(target)) void win.loadURL(target)
      return { action: 'deny' }
    })
    win.webContents.on('did-fail-load', (_event, code, description, failedUrl) => {
      if (code === -3) return
      // 失败页的 URL/错误信息交给页面用 textContent 渲染，避免拼接 HTML 造成注入
      const payload = encodeURIComponent(JSON.stringify({ description, code, url: failedUrl || '' }))
      const html =
        '<!doctype html><html><head><meta charset="utf-8"><style>' +
        'body{font-family:Segoe UI,Microsoft YaHei,sans-serif;background:#0b1220;color:#e8f0ff;display:grid;place-items:center;height:100vh;margin:0}' +
        'div{max-width:560px;padding:28px;border:1px solid #1e2c46;border-radius:14px;background:#0f1b30}' +
        'h2{margin:0 0 10px;font-size:18px}p{color:#9db0cc;line-height:1.7;word-break:break-all}' +
        'a{display:inline-block;margin-top:14px;padding:8px 16px;border-radius:9px;background:#2563eb;color:#fff;text-decoration:none}' +
        '</style></head><body><div><h2>页面加载失败</h2><p id="reason"></p><p id="target"></p><a id="retry" href="#">重新加载</a></div><script>' +
        'const info = JSON.parse(decodeURIComponent("' +
        payload +
        '"));' +
        'document.getElementById("reason").textContent = info.description + "（" + info.code + "）";' +
        'document.getElementById("target").textContent = info.url;' +
        'const retry = document.getElementById("retry");' +
        'if (/^https?:/i.test(info.url)) {' +
        'retry.setAttribute("href", info.url);' +
        'retry.addEventListener("click", (event) => { event.preventDefault(); location.href = info.url })' +
        '} else {' +
        'retry.style.display = "none"' +
        '}' +
        '</script></body></html>'
      void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    })
    loginWin = win
    loginWaiters = [resolve]
    win.loadURL(url).catch(() => undefined)
    win.on('closed', () => {
      if (loginWin === win) loginWin = null
      const waiters = loginWaiters
      loginWaiters = []
      for (const done of waiters) done()
    })
  })
}



function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
