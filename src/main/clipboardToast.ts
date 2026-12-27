import { BrowserWindow, screen } from 'electron'
import { appIconPath } from './util/appIcon'

let current: BrowserWindow | null = null

/** 通知窗自身不算应用主窗口（窗口聚焦判断需排除，避免重复弹通知） */
export function isClipboardToastWindow(win: BrowserWindow): boolean {
  return !!current && current === win
}

export function closeClipboardToast(): void {
  try {
    if (current && !current.isDestroyed()) current.close()
  } catch {
    /* ignore */
  }
  current = null
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
  )
}

/** 自绘右下角提示，避免 Windows 系统 Toast 点击激活 Electron 宿主 */
export function showClipboardToast(
  url: string,
  handlers: { onImport: () => void; onDismiss: () => void }
): void {
  closeClipboardToast()
  const point = screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(point).workArea
  const width = 390
  const height = 122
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

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:transparent;font-family:'Segoe UI','Microsoft YaHei',sans-serif;overflow:hidden}
    .card{box-sizing:border-box;height:100%;border-radius:14px;padding:12px 14px;background:#0f1a2e;color:#e8f0ff;
      border:1px solid rgba(120,160,230,.35);box-shadow:0 12px 34px rgba(0,0,0,.45)}
    .title{font-size:13px;font-weight:700;margin-bottom:4px;display:flex;align-items:center;gap:6px}
    .dot{width:7px;height:7px;border-radius:50%;background:#3b82f6;box-shadow:0 0 8px #3b82f6}
    .url{font-size:11px;color:#8ea3c4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:10px}
    .row{display:flex;gap:8px;justify-content:flex-end}
    a{text-decoration:none;font-size:12px;padding:6px 12px;border-radius:8px}
    .primary{background:#2563eb;color:#fff}
    .ghost{background:rgba(255,255,255,.08);color:#c9d6ea}
  </style></head><body>
    <div class="card">
      <div class="title"><span class="dot"></span>OmniFetch 发现链接</div>
      <div class="url">${escapeHtml(url)}</div>
      <div class="row"><a class="ghost" href="omnifetch://dismiss">忽略</a><a class="primary" href="omnifetch://import">导入并解析</a></div>
    </div>
  </body></html>`
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  win.once('ready-to-show', () => {
    try {
      win.showInactive()
    } catch {
      /* ignore */
    }
  })
  win.webContents.on('will-navigate', (event, target) => {
    event.preventDefault()
    if (target.startsWith('omnifetch://import')) handlers.onImport()
    else handlers.onDismiss()
    closeClipboardToast()
  })
  win.on('closed', () => {
    if (current === win) current = null
  })
  setTimeout(() => {
    if (current === win) closeClipboardToast()
  }, 20000)
}
