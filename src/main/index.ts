import { app, BrowserWindow, Menu, Tray, clipboard, session, shell } from 'electron'
import { PARTITION } from './util/constants'
import path from 'node:path'
import { DownloadQueue } from './queue'
import { registerIpc } from './ipc'
import { getNetdiskLoginState, loadNetdiskAuth } from './netdisk/login'
import { sweepPan123TempFiles } from './netdisk/pan123'
import { restartClipboardWatcher } from './clipboardWatcher'
import {
  startLiveMonitor,
  listLiveRooms,
  tryClaimAutoRecord,
  releaseAutoRecord,
  setLiveRoomRemovedHandler
} from './liveMonitor'
import { analyzeUrls } from './analyze'
import { getSettings } from './settings'
import { applyPendingCoreReset } from './coreUpdater'
import { destroyTorrentClient } from './torrent'
import { refreshParseHotkey, setParseHotkeyHandler, stopParseHotkey } from './hotkeys'
import { extractLinksFromText } from './util/urls'
import { applySavedProxy } from './proxy'
import { appIconImage, appIconPath } from './util/appIcon'

// 应用上次「恢复内置内核」的标记：启动时删掉在线更新包，避免运行中新旧内核混用
applyPendingCoreReset()

const APP_ID = 'com.omnifetch.desktop'
app.setName('OmniFetch')
// 保持旧版本的用户数据目录（设置 / 下载记录 / 技能），避免升级后“丢配置”；
// 开发时单独用 omnifetch-dev，避免和已安装版本抢同一个单实例锁与任务文件
try {
  app.setPath('userData', path.join(app.getPath('appData'), app.isPackaged ? 'omnifetch' : 'omnifetch-dev'))
} catch {
  /* ignore */
}

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  // quit 是异步的：必须立即退出，否则第二实例仍会继续创建队列/窗口，与首实例争夺 tasks.json 和下载文件
  process.exit(0)
}

const queue = new DownloadQueue(
  (task) => {
    try {
      mainWindow?.webContents.send('task:update', task)
    } catch {
      /* ignore */
    }
  },
  (id) => {
    try {
      mainWindow?.webContents.send('task:remove', id)
    } catch {
      /* ignore */
    }
  },
  (payload) => {
    try {
      mainWindow?.webContents.send('task:login-required', payload)
    } catch {
      /* ignore */
    }
  }
)

// 删除直播间时停止该房间正在进行的录制（liveMonitor 不直接依赖队列，这里做绑定）
setLiveRoomRemovedHandler((roomId) => queue.stopByRoom(roomId))

// 直播直链带过期参数（斗鱼 5 分钟）：断流重连前重新解析一次，拿到新的签名地址继续录
queue.setLiveSourceResolver(async (pageUrl) => {
  if (!/douyu\.com|live\.bilibili\.com|live\.douyin\.com/i.test(pageUrl)) return null
  try {
    const room = listLiveRooms().find((item) => item.url === pageUrl)
    const results = await analyzeUrls([pageUrl], {
      deepSniff: false,
      useYtdlp: false,
      liveQuality: room?.quality
    })
    const items = (results[0]?.items ?? []).filter((item) => item.live && item.url)
    return items[0]?.url ?? null
  } catch {
    return null
  }
})

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b1220',
    autoHideMenuBar: true,
    title: 'OmniFetch · 多元下载器',
    icon: appIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      sandbox: false
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  // 兜底：安装完首次启动时若渲染进程初始化偏慢，也不让用户对着“没反应”等好几秒
  const showFallback = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show()
  }, 1200)
  mainWindow.once('closed', () => clearTimeout(showFallback))

  mainWindow.on('close', (event) => {
    if (!isQuitting && getSettings().closeToTray) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl && url.startsWith(devUrl)) return
    if (url.startsWith('file://')) return
    event.preventDefault()
    if (/^https?:/i.test(url)) shell.openExternal(url)
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

app.whenReady().then(async () => {
  app.setAppUserModelId(APP_ID)
  Menu.setApplicationMenu(null)

  // 输入框/网页/链接的右键菜单（复制、粘贴、全选等）
  app.on('web-contents-created', (_event, contents) => {
    contents.on('context-menu', (_menuEvent, params) => {
      const win = BrowserWindow.fromWebContents(contents)
      const template: Electron.MenuItemConstructorOptions[] = []
      if (params.isEditable) {
        template.push(
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' }
        )
      } else if (params.selectionText.trim()) {
        template.push({ role: 'copy', label: '复制' })
      }
      if (params.linkURL) {
        if (template.length) template.push({ type: 'separator' })
        template.push(
          {
            label: '打开链接',
            click: () => {
              // 与 shell:external 保持一致：只允许 http(s)，避免远程页面借 file://、ms-* 等协议执行本地程序
              if (/^https?:\/\//i.test(params.linkURL)) void shell.openExternal(params.linkURL)
            }
          },
          { label: '复制链接地址', click: () => clipboard.writeText(params.linkURL) }
        )
      }
      if (!template.length) return
      try {
        Menu.buildFromTemplate(template).popup({ window: win ?? undefined })
      } catch {
        /* 窗口已销毁时 popup 可能抛错 */
      }
    })
  })
  try {
    session
      .fromPartition(PARTITION)
      .setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'
      )
  } catch {
    /* ignore */
  }
  // 恢复上次网盘扫码登录得到的令牌（123 云盘下载接口只认令牌）
  loadNetdiskAuth()
  // 123 云盘的临时转存目录不会自动过期：启动后清理一次 2 小时前的残留，避免长期占空间
  if (getNetdiskLoginState().loggedIn) {
    const timer = setTimeout(() => {
      void sweepPan123TempFiles().catch(() => undefined)
    }, 15000)
    timer.unref?.()
  }
  registerIpc(queue, () => mainWindow)
  // 代理应用（setProxy + 断开旧连接）不阻塞窗口创建：安装完点“打开软件”时不再先卡几秒白屏
  void applySavedProxy()
  createWindow()
  // 全局「解析剪贴板」快捷键：展示窗口并把剪贴板里的链接交给渲染层解析
  setParseHotkeyHandler(() => {
    showMainWindow()
    void Promise.resolve(clipboard.readText())
      .then((text) => {
        const { urls } = extractLinksFromText(String(text || ''))
        if (urls.length) mainWindow?.webContents.send('hotkey:parse', urls)
      })
      .catch(() => undefined)
  })
  refreshParseHotkey()
  mainWindow?.once('ready-to-show', () => {
    restartClipboardWatcher(mainWindow)
  })

  startLiveMonitor(
    (room) => {
      if (room.platform === 'kuaishou') return
      // 已经在录（手动开始或上次触发）就不再重复建任务
      if (queue.hasLiveTask(room.id)) return
      // 解析要数秒，进入前先占位：期间另一次触发/手动录制不会再为同一直播间建任务
      if (!tryClaimAutoRecord(room.id)) return
      void (async () => {
        try {
          const results = await analyzeUrls([room.url], { deepSniff: true, useYtdlp: true, liveQuality: room.quality })
          const items = (results[0]?.items ?? []).filter((item) => item.live)
          if (!items.length) return
          // 解析耗时数秒，落盘前再确认一次，避免和手动录制/并发触发重复建任务
          if (queue.hasLiveTask(room.id)) return
          const created = queue.addItems([{ ...items[0], liveRoomId: room.id, format: room.format || 'mp4' }])
          if (created.length) {
            try {
              mainWindow?.webContents.send('live:auto', { room, task: created[0] })
            } catch {
              /* ignore */
            }
          }
        } catch (err) {
          const message = (err as Error).message || '自动录制失败'
          // 下播、无流、页面关闭属于正常情况，不必弹错误提示
          if (!/未开播|没有拿到直播流|浏览器获取失败|无法连接|已下播/i.test(message)) {
            try {
              mainWindow?.webContents.send('live:auto', { room, error: message })
            } catch {
              /* ignore */
            }
          }
        } finally {
          releaseAutoRecord(room.id)
        }
      })()
    },
    (rooms) => {
      try {
        mainWindow?.webContents.send('live:update', rooms)
      } catch {
        /* ignore */
      }
    },
    getSettings().liveCheckIntervalSec * 1000,
    // 主播下播：自动停止并保存该直播间的录制任务
    (room) => {
      try {
        queue.stopByRoom(room.id)
        mainWindow?.webContents.send('live:update', listLiveRooms())
      } catch {
        /* ignore */
      }
    }
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else {
      mainWindow?.show()
      mainWindow?.focus()
    }
  })

  createTray()
})

function showMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function createTray(): void {
  if (tray) return
  try {
    tray = new Tray(appIconImage())
    tray.setToolTip('OmniFetch 多元下载器')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示 OmniFetch', click: showMainWindow },
        { type: 'separator' },
        {
          label: '退出 OmniFetch',
          click: () => {
            isQuitting = true
            app.quit()
          }
        }
      ])
    )
    tray.on('click', () => {
      if (mainWindow?.isVisible()) mainWindow.hide()
      else showMainWindow()
    })
  } catch (err) {
    console.error('[tray] create failed', err)
  }
}

app.on('second-instance', () => showMainWindow())

app.on('before-quit', () => {
  isQuitting = true
  // 同步落盘任务列表：下载中被强退也不会把 tasks.json 截断导致历史清空
  try {
    queue.persistNow()
  } catch (err) {
    console.error('[queue] persist on quit failed', err)
  }
  void destroyTorrentClient()
  stopParseHotkey()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
