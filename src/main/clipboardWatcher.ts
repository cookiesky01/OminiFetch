import { BrowserWindow, clipboard } from 'electron'
import { showClipboardToast } from './clipboardToast'
import { getSettings } from './settings'
import { extOf, kindFromExt } from './util/classify'
import { extractLinksFromText } from './util/urls'
import { parseNetdiskLink, unsupportedNetdiskLabel } from './netdisk/detect'

let timer: NodeJS.Timeout | null = null
let lastText = ''
/** 每次重启监听都会 +1；关闭监听时让已经在途的读取结果失效，避免关掉后还弹一次 */
let generation = 0

function matchUrl(url: string): boolean {
  const settings = getSettings()
  if (!settings.clipboardTypes.length && !settings.clipboardPatterns.length && !settings.clipboardWhitelist.length) return false
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return false
  }
  if (settings.clipboardWhitelist.some((entry) => host === entry.toLowerCase() || host.endsWith('.' + entry.toLowerCase()))) return true
  for (const pattern of settings.clipboardPatterns) {
    try {
      if (new RegExp(pattern, 'i').test(url)) return true
    } catch {
      /* 忽略无效正则 */
    }
  }
  // 网盘分享统一走「网盘资源」开关；百度网盘的 'baidu' 是旧设置项，继续兼容
  const netdisk = parseNetdiskLink(url)
  if (netdisk) {
    if (settings.clipboardTypes.includes('netdisk')) return true
    return netdisk.provider === 'baidu' && settings.clipboardTypes.includes('baidu')
  }
  if (unsupportedNetdiskLabel(url)) return settings.clipboardTypes.includes('netdisk')
  const ext = extOf(url)
  if (ext) {
    const kind = kindFromExt(ext)
    if (settings.clipboardTypes.includes(kind)) return true
  }
  if (settings.clipboardTypes.includes('page') && /^https?:\/\//i.test(url) && (!ext || kindFromExt(ext) === 'other')) {
    return true
  }
  return false
}

/** 窗口和渲染进程是否仍可用：销毁后 webContents.send 会抛异常 */
function isWindowUsable(win: BrowserWindow | null): win is BrowserWindow {
  try {
    return !!win && !win.isDestroyed() && !win.webContents.isDestroyed()
  } catch {
    return false
  }
}

export function restartClipboardWatcher(win: BrowserWindow | null): void {
  // 窗口暂不可用（关闭/重建过程中）时保留已有定时器，index.ts 重建窗口后会再次调用本函数
  if (!win || win.isDestroyed()) return
  generation += 1
  const runId = generation
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  if (!getSettings().clipboardWatch) return
  void Promise.resolve(clipboard.readText())
    .then((text) => {
      if (runId !== generation) return
      lastText = String(text || '').trim()
    })
    .catch(() => undefined)
  timer = setInterval(async () => {
    // 整轮回调整体 try/catch：剪贴板读取或窗口操作抛错不能变成未处理的 Promise 拒绝
    try {
      if (runId !== generation) return
      if (!getSettings().clipboardWatch) return
      if (!isWindowUsable(win)) return
      const text = String(await clipboard.readText()).trim()
      if (runId !== generation || !getSettings().clipboardWatch) return
      if (!text || text === lastText) return
      lastText = text
      // 从整段分享文本提取全部链接（去重、识别提取码），不再只取第一个
      const { urls } = extractLinksFromText(text)
      const matched = urls.filter((u) => matchUrl(u))
      if (!matched.length) return
      if (runId !== generation || !getSettings().clipboardWatch) return
      if (!isWindowUsable(win)) return
      win.webContents.send('clipboard:detected-multi', matched)
      // 兼容旧的单链接监听
      win.webContents.send('clipboard:detected', matched[0])
      const notifyStyle = getSettings().clipboardNotifyStyle ?? 'system'
      if (notifyStyle !== 'system') return
      try {
        showClipboardToast(matched.length > 1 ? `${matched[0]} 等 ${matched.length} 个链接` : matched[0], {
          onImport: () => {
            try {
              if (!isWindowUsable(win)) return
              win.show()
              win.focus()
              // 与 preload/App.tsx 的契约一致：单链接发 clipboard:import（字符串），
              // 多链接发 clipboard:import-multi（数组）；两者只发一个，避免 renderer 重复导入
              if (matched.length === 1) win.webContents.send('clipboard:import', matched[0])
              else win.webContents.send('clipboard:import-multi', matched)
            } catch {
              /* ignore */
            }
          },
          onDismiss: () => undefined
        })
      } catch {
        /* 提示窗口不可用时忽略 */
      }
    } catch {
      /* 剪贴板读取/窗口操作异常不能让整轮监听变成未处理的 Promise 拒绝 */
    }
  }, 900)
}
