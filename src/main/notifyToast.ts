import { BrowserWindow, screen, shell } from 'electron'
import { appIconPath } from './util/appIcon'
import { getSettings } from './settings'
import { notifyText } from './util/notifyText'

let current: BrowserWindow | null = null
let timer: NodeJS.Timeout | null = null

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
  )
}

export function isNotifyToastWindow(win: BrowserWindow): boolean {
  return !!current && current === win
}

export function closeNotifyToast(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  const win = current
  current = null
  try {
    if (win && !win.isDestroyed()) win.close()
  } catch {
    /* ignore */
  }
}

/**
 * 自绘下载完成通知：不使用 Windows 系统 Toast。
 * 系统 Toast 被点击时 Windows 会激活宿主窗口（把主界面/空白 Electron 窗口调到前台），
 * 自绘通知窗只有自己的按钮，点击只打开下载目录或关闭，绝不显示主窗口。
 */
export function showNotifyToast(completed: number, failed: number): void {
  closeNotifyToast()
  const { title, body } = notifyText(completed, failed)
  const point = screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(point).workArea
  const width = 364
  const height = 112
  const win = new BrowserWindow({
    width,
    height,
    x: area.x + area.width - width - 18,
    y: area.y + area.height - height - 18,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    icon: appIconPath(),
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  current = win
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:transparent;font-family:'Segoe UI','Microsoft YaHei',sans-serif;overflow:hidden}
    .card{box-sizing:border-box;height:100%;border-radius:14px;padding:12px 14px;background:#0f1a2e;color:#e8f0ff;
      border:1px solid rgba(120,160,230,.35);box-shadow:0 12px 34px rgba(0,0,0,.45);display:flex;flex-direction:column;justify-content:space-between}
    .title{font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px}
    .dot{width:7px;height:7px;border-radius:50%;background:#22c55e;box-shadow:0 0 8px #22c55e}
    .body{font-size:11px;color:#8ea3c4}
    .row{display:flex;gap:8px;justify-content:flex-end}
    a{text-decoration:none;font-size:12px;padding:6px 12px;border-radius:8px}
    .primary{background:#2563eb;color:#fff}
    .ghost{background:rgba(255,255,255,.08);color:#c9d6ea}
  </style></head><body>
    <div class="card">
      <div class="title"><span class="dot"></span>${escapeHtml(title)}</div>
      <div class="body">${escapeHtml(body)}</div>
      <div class="row"><a class="ghost" href="omnifetch://dismiss">忽略</a><a class="primary" href="omnifetch://open-dir">打开下载目录</a></div>
    </div>
  </body></html>`
  const show = (): void => {
    try {
      if (!win.isDestroyed() && !win.isVisible()) win.showInactive()
    } catch {
      /* ignore */
    }
  }
  win.once('ready-to-show', show)
  win.webContents.once('did-finish-load', show)
  win.webContents.on('will-navigate', (event, target) => {
    event.preventDefault()
    if (target.startsWith('omnifetch://open-dir')) {
      const dir = getSettings().downloadDir
      closeNotifyToast()
      if (dir) void shell.openPath(dir).catch(() => undefined)
    } else {
      closeNotifyToast()
    }
  })
  win.on('closed', () => {
    if (current === win) current = null
  })
  timer = setTimeout(() => {
    if (current === win) closeNotifyToast()
  }, 20000)
  // 事件监听注册完成后再加载内容，避免同步事件早于监听（如测试/异常环境）
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => undefined)
}
