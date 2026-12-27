import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AnalyzeHistoryEntry,
  AnalyzeProgress,
  AnalyzeResult,
  AppInfo,
  EngineStatus,
  Kind,
  PreviewInfo,
  ResourceItem,
  Settings,
  TaskLoginRequired,
  UpdateInfo
} from '../../shared/types'
import { api } from './api'
import { Icon } from './icons'
import { Sidebar, type View } from './components/Sidebar'
import { AnalyzeView } from './components/AnalyzeView'
import { TasksView } from './components/TasksView'
import { SettingsView } from './components/SettingsView'
import { PreviewModal } from './components/PreviewModal'
import { LoginSiteModal } from './components/LoginSiteModal'
import { NetdiskLoginModal } from './components/NetdiskLoginModal'
import { ConvertView } from './components/ConvertView'
import { LiveView } from './components/LiveView'
import { HistoryView } from './components/HistoryView'
import { GlobalSearch } from './components/GlobalSearch'
import { NowPlayingModal } from './components/NowPlayingModal'
import { rejoinBrokenUrls } from '../../shared/urls'
import { KIND_ORDER, prettyVersion } from './format'
import {
  getTasks,
  initTaskStore,
  reloadTasks,
  removeFinishedTasks,
  upsertTasks,
  useTaskSummary
} from './taskStore'

interface Toast {
  id: number
  text: string
  kind: 'ok' | 'err' | 'info'
}

interface UpdateErrorState {
  stage: 'download' | 'install'
  message: string
}

const VIEW_META: Record<View, { title: string; sub: string }> = {
  analyze: { title: '解析下载', sub: '粘贴链接，自动嗅探视频、音频、图片与文档' },
  history: { title: '解析记录', sub: '找回之前的解析结果，或一键重新解析' },
  tasks: { title: '下载任务', sub: '进度、速度与排队一目了然，支持多任务并发' },
  live: { title: '直播录制', sub: '监控直播间，开播后自动录制为本地文件' },
  convert: { title: '格式转换', sub: '转码、提取音轨、去除水印' },
  settings: { title: '设置', sub: '下载、解析、引擎与外观偏好' }
}

function shortcutMatches(event: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut.split('+').map((part) => part.trim()).filter(Boolean)
  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let key = ''
  for (const part of parts) {
    const lower = part.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') ctrl = true
    else if (lower === 'alt') alt = true
    else if (lower === 'shift') shift = true
    else if (lower === 'meta' || lower === 'win' || lower === 'cmd') meta = true
    else key = part
  }
  if (!key) return false
  if (event.ctrlKey !== ctrl || event.altKey !== alt || event.shiftKey !== shift || event.metaKey !== meta) return false
  const pressed = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key
  return pressed.toLowerCase() === key.toLowerCase()
}

export default function App() {
  const [view, setView] = useState<View>('analyze')
  const [settings, setSettings] = useState<Settings | null>(null)
  const [engines, setEngines] = useState<EngineStatus | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [results, setResults] = useState<AnalyzeResult[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [kindFilter, setKindFilter] = useState<Kind | 'all'>('all')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<'default' | 'size' | 'duration'>('default')
  const [analyzing, setAnalyzing] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [urlText, setUrlText] = useState('')
  const [progress, setProgress] = useState<AnalyzeProgress | null>(null)
  const { activeTasks, recentDownloads, downloadedKeys } = useTaskSummary()
  const [toasts, setToasts] = useState<Toast[]>([])
  const [preview, setPreview] = useState<{ info: PreviewInfo; item: ResourceItem } | null>(null)
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [loginPrompt, setLoginPrompt] = useState<{ initialUrl?: string } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [netdiskLoginOpen, setNetdiskLoginOpen] = useState(false)
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false)
  const [clipboardUrls, setClipboardUrls] = useState<string[]>([])
  const [updateBannerVisible, setUpdateBannerVisible] = useState(false)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null)
  const [updateProgress, setUpdateProgress] = useState<{ received: number; total: number; percent: number } | null>(null)
  const [updateFile, setUpdateFile] = useState<string | null>(null)
  const [updateError, setUpdateError] = useState<UpdateErrorState | null>(null)
  const [installing, setInstalling] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [version, setVersion] = useState('1.0.0')
  const contentRef = useRef<HTMLDivElement>(null)
  const updateCheckSeq = useRef(0)
  const checkInFlightRef = useRef(false)
  const manualCheckInFlightRef = useRef(false)
  const manualCheckStartedRef = useRef(false)
  const installingRef = useRef(false)
  const forceUpdateRef = useRef(false)
  const updateBusyRef = useRef(false)
  const settingsRef = useRef<Settings | null>(null)
  const updateInfoRef = useRef<UpdateInfo | null>(null)
  settingsRef.current = settings
  updateInfoRef.current = updateInfo
  const forceUpdate = Boolean(updateInfo?.hasUpdate && updateInfo.force)
  forceUpdateRef.current = forceUpdate
  updateBusyRef.current = Boolean(updateProgress) || installing

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 })
    setScrollTop(0)
  }, [view])

  useEffect(() => api.onUpdateProgress((p) => setUpdateProgress(p)), [])

  useEffect(() => {
    const offDetected = api.onClipboardDetected((url) => setClipboardUrls([url]))
    const offDetectedMulti = api.onClipboardDetectedMulti((urls) => setClipboardUrls(urls))
    const importUrls = (urls: string[]) => {
      if (!urls.length || forceUpdateRef.current) return
      setClipboardUrls([])
      setView('analyze')
      setUrlText(urls.join('\n'))
      void runAnalyze(urls, {
        deepSniff: settings?.deepSniff ?? true,
        useYtdlp: settings?.useYtdlp ?? true
      })
    }
    const offImport = api.onClipboardImport((url) => importUrls([url]))
    const offImportMulti = api.onClipboardImportMulti(importUrls)
    return () => {
      offDetected()
      offDetectedMulti()
      offImport()
      offImportMulti()
    }
  }, [settings?.deepSniff, settings?.useYtdlp])

  useEffect(() => {
    if (!settings?.clipboardWatch) setClipboardUrls([])
  }, [settings?.clipboardWatch])

  const toast = useCallback((text: string, kind: 'ok' | 'err' | 'info' = 'info') => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-2), { id, text, kind }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3600)
  }, [])
  /** 已弹过登录提示的任务（避免同一任务反复弹窗）与登录后需要自动重试的任务 */
  const loginPromptedTasks = useRef<Set<string>>(new Set())
  const loginRetryTasks = useRef<Set<string>>(new Set())
  const retryLoginTasks = useCallback(() => {
    const ids = [...loginRetryTasks.current]
    loginRetryTasks.current.clear()
    for (const id of ids) void api.download.resume(id).catch(() => undefined)
  }, [])
  const resumeTask = useCallback((id: string) => {
    loginPromptedTasks.current.delete(id)
    loginRetryTasks.current.delete(id)
    void api.download.resume(id)
  }, [])

  // 下载失败且明确需要登录时，直接弹出对应登录窗口（不必去设置里找），登录完成后自动重试。
  // 批量失败（多个任务同站点/网盘）只弹一次登录窗与提示，其余任务加入重试队列等登录完成一起重试。
  const lastLoginPromptAt = useRef<Map<string, number>>(new Map())
  useEffect(() => {
    return api.onTaskLoginRequired((payload: TaskLoginRequired) => {
      if (forceUpdateRef.current || loginPromptedTasks.current.has(payload.taskId)) return
      loginPromptedTasks.current.add(payload.taskId)
      loginRetryTasks.current.add(payload.taskId)
      const key = payload.provider ?? payload.loginUrl ?? payload.label
      const now = Date.now()
      const last = lastLoginPromptAt.current.get(key) ?? 0
      if (now - last < 60_000) return
      lastLoginPromptAt.current.set(key, now)
      if (payload.provider === 'pan123') {
        setNetdiskLoginOpen(true)
        toast('「' + payload.title + '」需要登录 123云盘，扫码确认后将自动重试', 'info')
        return
      }
      const url = payload.loginUrl
      if (url && /^https:\/\//i.test(url)) {
        toast('「' + payload.title + '」需要登录 ' + payload.label + '，已打开登录窗口，完成后自动重试', 'info')
        void api.sniffLogin(url).then((ok) => {
          if (ok) retryLoginTasks()
        }).catch(() => undefined)
      } else {
        setLoginPrompt({ initialUrl: undefined })
        toast('「' + payload.title + '」需要登录 ' + payload.label + '，请选择站点登录', 'info')
      }
    })
  }, [retryLoginTasks, toast])

  /** 打开本地文件/目录：主进程只允许下载目录与用户数据目录，失败时给出提示而不是静默 */
  const openLocalPath = useCallback(
    async (target: string) => {
      if (!target) return
      const error = await api.openPath(target)
      if (error) toast('打开失败：' + error, 'err')
    },
    [toast]
  )

  const openBaiduLogin = useCallback(async () => {
    try {
      const ok = await api.sniffLogin('https://pan.baidu.com')
      if (!ok) toast('无法打开百度网盘登录窗口', 'err')
    } catch (err) {
      toast('打开百度网盘登录失败：' + String((err as Error)?.message ?? err), 'err')
    }
  }, [toast])

  const checkUpdate = useCallback(
    async (force = false) => {
      if (updateBusyRef.current) {
        if (force) toast('更新正在进行中，请稍候', 'info')
        return
      }
      // 手动检查优先：已经点过手动检查后，迟到的启动检查不能再覆盖结果
      if (force) {
        if (manualCheckInFlightRef.current) return
        manualCheckInFlightRef.current = true
        manualCheckStartedRef.current = true
      } else if (checkInFlightRef.current || manualCheckStartedRef.current) {
        return
      }
      checkInFlightRef.current = true
      const seq = ++updateCheckSeq.current
      setCheckingUpdate(true)
      try {
        const info = await api.checkUpdate(force)
        if (seq !== updateCheckSeq.current) return
        // 版本 / 安装包哈希变化后，之前下载的旧安装包不能再用于新版本
        const prev = updateInfoRef.current
        const prevKey = prev ? [prev.latest, prev.hasUpdate, prev.sha256 ?? '', prev.installer ?? '', prev.url].join('|') : ''
        const nextKey = [info.latest, info.hasUpdate, info.sha256 ?? '', info.installer ?? '', info.url].join('|')
        if (prevKey !== nextKey) {
          setUpdateFile(null)
          setUpdateError(null)
        }
        setUpdateInfo(info)
        setUpdateCheckError(null)
        const startupEnabled = settingsRef.current?.checkUpdateOnStart !== false
        if (info.hasUpdate) {
          // 关闭启动检查只隐藏普通版本横幅；强制更新和手动检查仍然显示
          setUpdateBannerVisible(force || startupEnabled || Boolean(info.force))
        }
        if (info.checkFailed) {
          if (force) toast('更新源暂不可达，可手动下载最新版', 'info')
        } else if (info.hasUpdate && info.force) {
          // 强制更新不受“启动时检查更新”开关限制
          toast('此版本为强制更新，需更新后才能继续使用', 'err')
        } else if (info.hasUpdate) {
          if (force || startupEnabled) toast('发现新版本 ' + info.latest + '，可前往下载', 'ok')
        } else if (force) {
          toast('当前已是最新版本', 'info')
        }
      } catch (err) {
        if (seq !== updateCheckSeq.current) return
        const message = String((err as Error)?.message ?? err).replace(
          /^Error invoking remote method '[^']+':\s*(Error:\s*)?/i,
          ''
        )
        setUpdateCheckError(message)
        if (force) toast('检查更新失败：' + message, 'err')
      } finally {
        if (seq === updateCheckSeq.current) {
          setCheckingUpdate(false)
          checkInFlightRef.current = false
        }
        if (force) manualCheckInFlightRef.current = false
      }
    },
    [toast]
  )

  const installUpdateFile = useCallback(
    async (file: string, forced: boolean) => {
      if (installingRef.current) return
      installingRef.current = true
      setInstalling(true)
      setUpdateError(null)
      try {
        const installed = await api.installUpdate(file, forced)
        if (!installed.ok) {
          const message = installed.error || '安装失败'
          setUpdateError({ stage: 'install', message })
          toast('准备更新失败：' + message, 'err')
          return
        }
        if (forced) toast('强制更新：正在安装并重启…', 'ok')
        else toast('安装程序已启动：本程序会自动退出，安装完成后重新打开即为新版', 'ok')
      } catch (err) {
        const message = String((err as Error)?.message ?? err)
        setUpdateError({ stage: 'install', message })
        toast('准备更新失败：' + message, 'err')
      } finally {
        installingRef.current = false
        setInstalling(false)
      }
    },
    [toast]
  )

  const startUpdateDownload = useCallback(async () => {
    if (!updateInfo || !updateInfo.hasUpdate || updateProgress || installingRef.current) return
    setUpdateFile(null)
    setUpdateError(null)
    setUpdateProgress({ received: 0, total: 0, percent: 0 })
    let downloadedPath: string | null = null
    try {
      const result = await api.downloadUpdate(updateInfo)
      if (result.ok && result.path) {
        downloadedPath = result.path
        setUpdateFile(result.path)
        if (!updateInfo.force) toast('更新包已下载，点击“安装并重启”完成更新', 'ok')
      } else {
        const message = result.error || '未知错误'
        setUpdateError({ stage: 'download', message })
        toast('应用内下载失败：' + message, 'err')
      }
    } catch (err) {
      const message = String((err as Error)?.message ?? err)
      setUpdateError({ stage: 'download', message })
      toast('应用内下载失败：' + message, 'err')
    } finally {
      setUpdateProgress(null)
    }
    // 强制更新下载成功后直接进入安装；普通更新由用户点击“安装并重启”，不会被隐藏的自动安装打断
    if (downloadedPath && updateInfo.force) await installUpdateFile(downloadedPath, true)
  }, [updateInfo, updateProgress, installUpdateFile, toast])

  const launchInstaller = useCallback(async () => {
    if (!updateFile) return
    await installUpdateFile(updateFile, Boolean(updateInfo?.force))
  }, [updateFile, updateInfo, installUpdateFile])

  useEffect(() => initTaskStore(), [])

  useEffect(() => {
    void (async () => {
      try {
        const [s, e, i] = await Promise.all([api.settings.get(), api.engines(), api.appInfo()])
        setSettings(s)
        setEngines(e)
        setInfo(i)
        setVersion(i.version)
      } catch (err) {
        toast('初始化失败：' + (err as Error).message, 'err')
      }
    })()
  }, [toast])

  const startupChecked = useRef(false)
  const startupTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 本轮解析的 runId：取消时按 id 精确取消，避免误停别的解析 */
  const analyzeRunId = useRef<string | null>(null)
  /** 解析序号：连按两次解析时，先发后至的旧结果不能覆盖新结果 */
  const analyzeSeq = useRef(0)
  const hotkeyParse = useRef<((urls: string[]) => void) | null>(null)
  /** 最近一次成功解析的入参与选项：扫码登录成功后自动重解析，刷新卡片上的登录状态与文件直链 */
  const lastAnalyzeRun = useRef<{ urls: string[]; options: { deepSniff: boolean; useYtdlp: boolean } } | null>(null)
  // 强制更新遮罩出现时：关闭并禁止打开底层弹层，取消在途解析
  useEffect(() => {
    if (!forceUpdate) return
    setSearchOpen(false)
    setPreview(null)
    setLoginPrompt(null)
    setNetdiskLoginOpen(false)
    setNowPlayingOpen(false)
    setClipboardUrls([])
    analyzeSeq.current += 1
    const running = analyzeRunId.current
    analyzeRunId.current = null
    if (running) void api.cancelAnalyze(running).catch(() => undefined)
    setAnalyzing(false)
    setCancelling(false)
    setProgress(null)
  }, [forceUpdate])
  useEffect(() => {
    if (!settings || startupChecked.current) return // 等设置加载后再决定是否检查，仅启动检查一次
    startupChecked.current = true
    startupTimer.current = setTimeout(() => {
      // 软件版本检查：始终执行一次（关闭“启动时检查更新”只是不提示普通版本，不能绕过强制更新）。
      // 若用户已手动检查过 / 有检查正在途，就不再用启动检查覆盖它。
      if (!manualCheckStartedRef.current && !checkInFlightRef.current) void checkUpdate(false)
      // 解析内核检查：发现新版按设置自动下载（下载后立即生效）；读取定时器触发时的最新设置
      const current = settingsRef.current
      if (current?.coreAutoCheck) {
        void api.coreCheck(current.coreChannel).then((info) => {
          if (info.hasUpdate && current.coreAutoDownload) {
            void api.coreDownload(info).then((res) => {
              // 后台自动下载：已安装/失败都静默，只有真正装上新版本才提示，避免与手动下载重复弹窗
              if (res.ok && !res.alreadyUpToDate) toast('内核 ' + res.version + ' 已下载并生效', 'ok')
            }).catch(() => undefined)
          }
        }).catch(() => undefined)
      }
    }, 3000)
    // 注意：这里不清理定时器。settings 在 3 秒内变化（切主题等）不能让启动检查被永久跳过；
    // 组件卸载时由下面的 effect 统一清理。
  }, [checkUpdate, settings, toast])

  useEffect(() => {
    return () => {
      if (startupTimer.current) clearTimeout(startupTimer.current)
    }
  }, [])

  useEffect(() => {
    const offProgress = api.onAnalyzeProgress((p) => setProgress(p))
    // 流式结果：多链接解析时先显示已经完成的，不必等全部结束
    const offResult = api.onAnalyzeResult(({ runId, result }) => {
      if (runId !== analyzeRunId.current) return
      setResults((prev) => {
        const index = prev.findIndex(
          (item) => item.url === result.url || (!!item.originalUrl && item.originalUrl === result.originalUrl)
        )
        if (index < 0) return [...prev, result]
        const next = [...prev]
        next[index] = result
        return next
      })
    })
    return () => {
      offProgress()
      offResult()
    }
  }, [])

  useEffect(() => {
    return api.onHotkeyParse((urls) => {
      if (forceUpdateRef.current) return
      hotkeyParse.current?.(urls)
    })
  }, [])

  useEffect(() => {
    if (typeof api.hotkeyStatus !== 'function') return
    let alive = true
    const timer = setTimeout(() => {
      void api
        .hotkeyStatus()
        .then((status) => {
          if (!alive || !status.accelerator || status.registered) return
          toast(
            '解析快捷键 ' + (status.shortcut || status.accelerator) + ' 未生效：' + (status.error || '可能被其它软件占用') + '。可在 设置 → 高级 里重试或更换。',
            'err'
          )
        })
        .catch(() => undefined)
    }, 1200)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [toast])

  useEffect(() => {
    const shortcut = settings?.searchShortcut || 'Ctrl+K'
    const onKey = (event: KeyboardEvent) => {
      if (forceUpdateRef.current) return
      if (shortcutMatches(event, shortcut)) {
        event.preventDefault()
        setSearchOpen(true)
      } else if (event.key === 'Escape') {
        setSearchOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settings?.searchShortcut])

  // 主题
  useEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const theme = settings?.theme ?? 'system'
      const resolved = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme
      root.dataset.theme = resolved
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [settings?.theme])

  const counts = useMemo(() => {
    const map: Record<Kind, number> = { video: 0, audio: 0, image: 0, document: 0, code: 0, archive: 0, netdisk: 0, subtitle: 0, other: 0 }
    for (const result of results) for (const item of result.items) map[item.kind] = (map[item.kind] ?? 0) + 1
    return map
  }, [results])

  const totalItems = useMemo(() => results.reduce((sum, r) => sum + r.items.length, 0), [results])

  const runAnalyze = async (urls: string[], options: { deepSniff: boolean; useYtdlp: boolean }) => {
    if (forceUpdateRef.current) return
    lastAnalyzeRun.current = { urls, options }
    const seq = ++analyzeSeq.current
    // 新的解析开始前先停掉上一次，避免两次解析同时在跑、旧结果后到覆盖新结果
    const previous = analyzeRunId.current
    if (previous) {
      analyzeRunId.current = null
      void api.cancelAnalyze(previous).catch(() => undefined)
    }
    const runId =
      globalThis.crypto?.randomUUID?.() ??
      'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    analyzeRunId.current = runId
    // 清空上一轮结果，避免流式新结果与旧结果混在一起
    setResults([])
    setSelected(new Set())
    setAnalyzing(true)
    setProgress(null)
    try {
      const data = await api.analyze(urls, { ...options, runId })
      if (seq !== analyzeSeq.current) return
      setResults(data)
      setSelected(new Set())
      const found = data.reduce((sum, r) => sum + r.items.length, 0)
      toast(found ? '解析完成，共找到 ' + found + ' 个可下载资源' : '解析完成，但没有找到可下载资源', found ? 'ok' : 'info')
      if (found) setUrlText('')
      void api.history.add({ urls, options, results: data }).catch(() => undefined)
    } catch (err) {
      if (seq !== analyzeSeq.current) return
      const message = (err as Error).message || ''
      if (/ABORTED|AbortError/i.test(message)) toast('已停止解析，可修改链接后重新解析', 'info')
      else toast('解析失败：' + message, 'err')
    } finally {
      if (seq === analyzeSeq.current) {
        analyzeRunId.current = null
        setAnalyzing(false)
        setCancelling(false)
        setProgress(null)
      }
    }
  }

  hotkeyParse.current = (urls) => {
    if (forceUpdateRef.current) return
    setView('analyze')
    setUrlText(urls.join('\n'))
    void runAnalyze(urls, {
      deepSniff: settings?.deepSniff ?? true,
      useYtdlp: settings?.useYtdlp ?? true
    })
  }

  const cancelAnalyze = async () => {
    const runId = analyzeRunId.current
    if (!runId) {
      setCancelling(false)
      return
    }
    setCancelling(true)
    try {
      await api.cancelAnalyze(runId)
    } catch {
      /* ignore */
    }
  }

  const restoreHistory = (entry: AnalyzeHistoryEntry) => {
    // 恢复历史结果时作废并取消在途解析，避免旧解析的回包/流事件覆盖恢复的内容
    analyzeSeq.current += 1
    const running = analyzeRunId.current
    analyzeRunId.current = null
    if (running) void api.cancelAnalyze(running).catch(() => undefined)
    setAnalyzing(false)
    setCancelling(false)
    setProgress(null)
    const urls = entry.urls.map((url) => rejoinBrokenUrls(url))
    setResults(entry.results)
    setSelected(new Set())
    setKindFilter('all')
    setQuery('')
    setUrlText(urls.join('\n'))
    setView('analyze')
    const found = entry.results.reduce((sum, result) => sum + result.items.length, 0)
    toast('已恢复 ' + found + ' 个解析结果', 'ok')
  }

  const reanalyzeHistory = (entry: AnalyzeHistoryEntry) => {
    const urls = entry.urls.map((url) => rejoinBrokenUrls(url))
    setUrlText(urls.join('\n'))
    setKindFilter('all')
    setQuery('')
    setView('analyze')
    void runAnalyze(urls, entry.options)
  }

  const downloadItems = async (items: ResourceItem[]) => {
    if (!items.length) return
    // 123 云盘下载依赖扫码换来的令牌：未登录时先弹扫码框，避免任务加进队列后几秒才报错
    if (items.some((i) => i.kind === 'netdisk' && i.netdisk?.provider === 'pan123')) {
      try {
        const state = await api.netdiskLoginState()
        if (!state.loggedIn) {
          setNetdiskLoginOpen(true)
          toast('123 云盘需要先扫码登录，登录后再点下载', 'err')
          return
        }
      } catch {
        /* 查询失败就交给下载引擎给出真实报错 */
      }
    }
    try {
      const created = await api.download.add(items, settings?.downloadDir)
      upsertTasks(created)
      setView('tasks')
      toast('已加入下载队列：' + created.length + ' 个任务', 'ok')
    } catch (err) {
      toast('添加下载失败：' + (err as Error).message, 'err')
    }
  }

  const saveSettings = async (patch: Partial<Settings>) => {
    try {
      const next = await api.settings.save(patch)
      setSettings(next)
    } catch (err) {
      const message = String((err as Error)?.message ?? err).replace(
        /^Error invoking remote method '[^']+':\s*(Error:\s*)?/i,
        ''
      )
      toast('保存设置失败：' + message, 'err')
    }
  }

  const topbarAction =
    view === 'analyze'
      ? { label: '下载任务', icon: 'layers' as const, onClick: () => setView('tasks') }
      : { label: '去解析', icon: 'globe' as const, onClick: () => setView('analyze') }

  return (
    <div className="app-shell">
      <Sidebar
        view={view}
        onView={(next) => setView(next)}
        counts={counts}
        total={totalItems}
        activeTasks={activeTasks}
        activeKind={kindFilter}
        onKind={setKindFilter}
        settings={settings}
        version={version}
        onTheme={(theme) => void saveSettings({ theme })}
        onSearch={() => setSearchOpen(true)}
        recent={recentDownloads}
        onReveal={(path) => void api.reveal(path)}
      />

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-title">
            <h1>{VIEW_META[view].title}</h1>
            <span>{VIEW_META[view].sub}</span>
          </div>
          <div className="topbar-actions">
            <button
              className="chip"
              onClick={() => setView('settings')}
              title={engines?.ffmpeg && engines?.ytdlp ? '内置引擎已就绪' : '引擎状态异常，点击查看'}
            >
              <span
                className="engine-dot"
                style={{
                  boxShadow: 'none',
                  width: 7,
                  height: 7,
                  background: engines?.ffmpeg && engines?.ytdlp ? 'var(--success)' : 'var(--warning)',
                  opacity: engines ? 1 : 0.4
                }}
              />
              {engines ? (engines.ffmpeg && engines.ytdlp ? '引擎就绪' : '引擎异常') : '检测引擎'}
            </button>
            <button className="btn btn-sm" onClick={topbarAction.onClick}>
              <Icon name={topbarAction.icon} size={14} /> {topbarAction.label}
            </button>
          </div>
        </header>

        {updateInfo?.hasUpdate && !updateInfo.force && updateBannerVisible ? (
          <div className="update-banner">
            <span className="update-dot" />
            <span className="update-text">
              发现新版本 <b>{updateInfo.latest}</b>
              {updateInfo.releaseDate ? ' · ' + updateInfo.releaseDate : ''}
              {updateInfo.notes ? ' · ' + updateInfo.notes : ''}
            </span>
            <span className="update-actions">
              {updateInfo.extractCode && /pan\.baidu\.com/i.test(updateInfo.url) ? (
                <span className="update-code">提取码 {updateInfo.extractCode}</span>
              ) : null}
              {updateError ? (
                <>
                  <span className="update-error" title={updateError.message}>
                    {updateError.stage === 'install' ? '安装失败' : '下载失败'}
                  </span>
                  {updateError.stage === 'install' && updateFile ? (
                    <button className="btn btn-sm" disabled={installing} onClick={() => void launchInstaller()}>
                      <Icon name="refresh" size={14} /> {installing ? '启动中…' : '重试安装'}
                    </button>
                  ) : (
                    <button className="btn btn-sm" disabled={!!updateProgress || installing} onClick={() => void startUpdateDownload()}>
                      <Icon name="refresh" size={14} /> 重试
                    </button>
                  )}
                  {/pan\.baidu\.com/i.test(updateInfo.url) ? (
                    <button className="btn btn-sm" onClick={() => void openBaiduLogin()}>
                      <Icon name="shield" size={14} /> 登录百度
                    </button>
                  ) : null}
                  <button className="btn btn-primary btn-sm" onClick={() => void api.openExternal(updateInfo.url)}>
                    <Icon name="external" size={14} /> 打开下载页
                  </button>
                </>
              ) : updateProgress ? (
                <span className="update-progress">下载中 {Math.round(updateProgress.percent * 100)}%</span>
              ) : updateFile ? (
                <button className="btn btn-primary btn-sm" disabled={installing} onClick={() => void launchInstaller()}>
                  <Icon name="download" size={14} /> {installing ? '正在启动安装程序…' : '安装并重启'}
                </button>
              ) : (
                <>
                  <button className="btn btn-sm" onClick={() => void startUpdateDownload()}>
                    <Icon name="download" size={14} /> 应用内下载
                  </button>
                  <button className="btn btn-primary btn-sm" onClick={() => void api.openExternal(updateInfo.url)}>
                    <Icon name="external" size={14} /> 前往下载
                  </button>
                </>
              )}
              <button
                className="icon-btn"
                title={updateProgress || installing ? '更新进行中，暂不能关闭' : '稍后'}
                disabled={!!updateProgress || installing}
                onClick={() => setUpdateBannerVisible(false)}
              >
                <Icon name="close" size={15} />
              </button>
            </span>
          </div>
        ) : null}

        <div className="content" ref={contentRef} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
          <div className="content-narrow">
            {view === 'analyze' ? (
              <AnalyzeView
                settings={settings}
                results={results}
                selected={selected}
                kindFilter={kindFilter}
                query={query}
                sort={sort}
                kindPriority={settings?.kindPriority ?? KIND_ORDER}
                analyzing={analyzing}
                cancelling={cancelling}
                progress={progress}
                urlText={urlText}
                onUrlTextChange={setUrlText}
                onCancel={() => void cancelAnalyze()}
                onAnalyze={(urls, options) => void runAnalyze(urls, options)}
                onToggleSelect={(id) =>
                  setSelected((prev) => {
                    const next = new Set(prev)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return next
                  })
                }
                onSelectAll={(ids) => setSelected(new Set(ids))}
                onDeselect={(ids) =>
                  setSelected((prev) => {
                    const next = new Set(prev)
                    for (const id of ids) next.delete(id)
                    return next
                  })
                }
                onClearSelection={() => setSelected(new Set())}
                onSetFilter={setKindFilter}
                onSetQuery={setQuery}
                onSetSort={setSort}
                onVariantChange={(itemId, variantId) =>
                  setResults((prev) =>
                    prev.map((r) => ({
                      ...r,
                      items: r.items.map((item) => (item.id === itemId ? { ...item, selectedVariantId: variantId } : item))
                    }))
                  )
                }
                onFormatChange={(itemId, format) =>
                  setResults((prev) =>
                    prev.map((r) => ({
                      ...r,
                      items: r.items.map((item) => (item.id === itemId ? { ...item, format } : item))
                    }))
                  )
                }
                onDownload={(items) => void downloadItems(items)}
                onPreview={(item) => {
                  void (async () => {
                    try {
                      const info = await api.preview(item)
                      setPreview({ info, item })
                    } catch (err) {
                      toast('预览失败：' + (err as Error).message, 'err')
                    }
                  })()
                }}
                onOpenPage={(url) => void api.openExternal(url)}
                onToast={toast}
                onLogin={(url) => {
                  // 123 云盘下载接口只认扫码令牌，浏览器登录拿不到，改用应用内扫码登录
                  if (/123(pan)?\.(com|cn)|123865\.com|123684\.com|123912\.com|123592\.com/i.test(url)) {
                    setNetdiskLoginOpen(true)
                    return
                  }
                  setLoginPrompt({ initialUrl: url.trim() || undefined })
                }}
                onNowPlaying={() => setNowPlayingOpen(true)}
                downloaded={downloadedKeys}
                onOpenFolder={() => void openLocalPath(settings?.downloadDir ?? '')}
                onOpenHistory={() => setView('history')}
                onOpenSettings={() => setView('settings')}
                onPickDir={async () => {
                  const dir = await api.pickDir()
                  if (dir) void saveSettings({ downloadDir: dir })
                }}
              />
            ) : null}

            {view === 'live' ? <LiveView onToast={toast} /> : null}
            {view === 'history' ? (
              <HistoryView onRestore={restoreHistory} onReanalyze={reanalyzeHistory} onToast={toast} />
            ) : null}

            {view === 'convert' ? <ConvertView settings={settings} onToast={toast} /> : null}

            {view === 'tasks' ? (
              <TasksView
                onPause={(id) => void api.download.pause(id)}
                onResume={resumeTask}
                onCancel={(id) => void api.download.cancel(id)}
                onStop={(id) => void api.download.stop(id)}
                onRemove={(id) => void api.download.remove(id)}
                onReveal={(task) => void api.reveal(task.savePath)}
                onOpenFile={(task) => void openLocalPath(task.savePath)}
                onCopy={(text) => void api.copyText(text).then((ok) => ok && toast('已复制到剪贴板', 'ok'))}
                onClearFinished={() => {
                  void api.download.clearFinished()
                  removeFinishedTasks()
                }}
                onOpenFolder={() => void openLocalPath(settings?.downloadDir ?? '')}
                onPauseMany={(ids) => {
                  const target = ids.filter((id) => {
                    const task = getTasks().find((t) => t.id === id)
                    return task && (task.status === 'downloading' || task.status === 'queued')
                  })
                  if (!target.length) {
                    toast('所选任务当前不在下载或排队中，无法暂停', 'err')
                    return
                  }
                  target.forEach((id) => void api.download.pause(id))
                }}
                onResumeMany={(ids) => {
                  const target = ids.filter((id) => {
                    const task = getTasks().find((t) => t.id === id)
                    return task && ['paused', 'failed', 'cancelled', 'queued'].includes(task.status)
                  })
                  if (!target.length) {
                    toast('所选任务无需继续', 'err')
                    return
                  }
                  target.forEach((id) => resumeTask(id))
                }}
                onCancelMany={(ids) => {
                  const target = ids.filter((id) => {
                    const task = getTasks().find((t) => t.id === id)
                    return task && !['completed', 'failed', 'cancelled'].includes(task.status)
                  })
                  if (!target.length) {
                    toast('所选任务都已结束，无法取消', 'err')
                    return
                  }
                  target.forEach((id) => void api.download.cancel(id))
                }}
                onRemoveMany={(ids) => {
                  if (!ids.length) return
                  const running = ids.filter((id) => {
                    const task = getTasks().find((t) => t.id === id)
                    return task && (task.status === 'downloading' || task.status === 'merging')
                  }).length
                  if (running && !window.confirm('所选任务中有 ' + running + ' 个正在下载，删除会中断它们且不保留已下载内容，确定删除吗？')) return
                  ids.forEach((id) => void api.download.remove(id))
                }}
              />
            ) : null}

            {view === 'settings' && settings ? (
              <SettingsView
                settings={settings}
                engines={engines}
                info={info}
                onSave={(patch) => void saveSettings(patch)}
                onPickDir={async () => {
                  const dir = await api.pickDir()
                  if (dir) void saveSettings({ downloadDir: dir })
                }}
                onRefreshEngines={() => {
                  void api.engines().then((next) => {
                    setEngines(next)
                    toast('引擎状态已刷新', 'ok')
                  })
                }}
                onOpen={(url) => void api.openExternal(url)}
                updateInfo={updateInfo}
                updateCheckError={updateCheckError}
                checkingUpdate={checkingUpdate}
                updateBusy={Boolean(updateProgress) || installing}
                onCheckUpdate={() => void checkUpdate(true)}
                onLogin={() => setLoginPrompt({ initialUrl: 'https://www.bilibili.com' })}
                onReset={(scope) => {
                  void api.settings
                    .reset(scope)
                    .then((next) => {
                      setSettings(next)
                      toast('已恢复默认设置', 'ok')
                    })
                    .catch((err) => toast('恢复默认失败：' + (err as Error).message, 'err'))
                }}
                onToast={toast}
                onImportedSettings={(next) => {
                  setSettings(next)
                  void reloadTasks()
                }}
              />
            ) : null}
          </div>
        </div>
      </div>

      {scrollTop > 480 ? (
        <button
          className="back-to-top"
          title="返回顶部"
          onClick={() => contentRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
        >
          <Icon name="arrowUp" size={18} />
        </button>
      ) : null}

      {loginPrompt ? (
        <LoginSiteModal
          initialUrl={loginPrompt.initialUrl}
          onClose={() => setLoginPrompt(null)}
          onOpen={async (url) => {
            setLoginPrompt(null)
            const ok = await api.sniffLogin(url)
            if (ok) {
              toast('登录窗口已打开：登录后关闭窗口即可复用登录态', 'ok')
              retryLoginTasks()
            }
          }}
        />
      ) : null}

      {netdiskLoginOpen ? (
        <NetdiskLoginModal
          onClose={() => setNetdiskLoginOpen(false)}
          onToast={toast}
          onLoggedIn={() => {
            const last = lastAnalyzeRun.current
            if (last) void runAnalyze(last.urls, last.options)
            retryLoginTasks()
          }}
        />
      ) : null}

      {preview ? (
        <PreviewModal
          info={preview.info}
          onClose={() => setPreview(null)}
          onDownload={(watermark) => {
            const target = watermark ? { ...preview.item, watermark } : preview.item
            setPreview(null)
            void downloadItems([target])
          }}
        />
      ) : null}

      {updateInfo?.hasUpdate && updateInfo.force ? (
        <div className="force-overlay">
          <div className="force-card">
            <span className="force-badge">必须更新</span>
            <h2>需要更新到 {prettyVersion(updateInfo.latest)}</h2>
            <p className="force-sub">此版本包含重要修复或安全更新，安装后才能继续使用 OmniFetch。</p>
            {updateInfo.notes ? <p className="force-notes">{updateInfo.notes}</p> : null}
            {updateInfo.extractCode && /pan\.baidu\.com/i.test(updateInfo.url) ? (
              <p className="force-sub">网盘提取码：<span className="update-code">{updateInfo.extractCode}</span></p>
            ) : null}
            {updateProgress ? (
              <div className="force-progress-wrap">
                <div className="force-progress">
                  <div style={{ width: Math.round(updateProgress.percent * 100) + '%' }} />
                </div>
                <span>{Math.round(updateProgress.percent * 100)}%</span>
              </div>
            ) : null}
            {updateError ? (
              <p className="force-error">
                {updateError.stage === 'install' ? '安装失败' : '下载失败'}：{updateError.message}
              </p>
            ) : null}
            <div className="force-actions">
              {updateFile ? (
                <button className="btn btn-primary" disabled={installing} onClick={() => void launchInstaller()}>
                  <Icon name="download" size={15} />{' '}
                  {installing
                    ? '正在启动安装程序…'
                    : updateError?.stage === 'install'
                      ? '重试安装并重启'
                      : '立即安装并重启'}
                </button>
              ) : (
                <button className="btn btn-primary" disabled={!!updateProgress || installing} onClick={() => void startUpdateDownload()}>
                  <Icon name="download" size={15} /> {updateProgress ? '下载中…' : updateError ? '重新下载' : '应用内下载'}
                </button>
              )}
              {/pan\.baidu\.com/i.test(updateInfo.url) ? (
                <button className="btn" onClick={() => void openBaiduLogin()}>
                  <Icon name="shield" size={15} /> 登录百度
                </button>
              ) : null}
              <button className="btn" onClick={() => void api.openExternal(updateInfo.url)}>
                <Icon name="external" size={15} /> 打开下载页
              </button>
              <button className="btn btn-sm" onClick={() => void api.quit()}>
                退出应用
              </button>
            </div>
            <p className="force-hint">下载失败时可先「登录百度网盘」后重试，或直接打开下载页手动安装。</p>
          </div>
        </div>
      ) : null}

      {!forceUpdate && clipboardUrls.length && settings?.clipboardNotifyStyle === 'inapp' ? (
        <div className="clipboard-prompt">
          <div className="clipboard-prompt-title">
            剪贴板中发现{clipboardUrls.length > 1 ? ` ${clipboardUrls.length} 个` : ''}链接
          </div>
          <div className="clipboard-prompt-url" title={clipboardUrls.join('\n')}>
            {clipboardUrls[0]}{clipboardUrls.length > 1 ? `\n 等 ${clipboardUrls.length} 个` : ''}
          </div>
          <div className="clipboard-prompt-actions">
            <button className="btn btn-primary btn-sm" onClick={() => {
              const urls = clipboardUrls
              setClipboardUrls([])
              setView('analyze')
              setUrlText(urls.join('\n'))
              void runAnalyze(urls, {
                deepSniff: settings?.deepSniff ?? true,
                useYtdlp: settings?.useYtdlp ?? true
              })
            }}>
              <Icon name="sparkles" size={14} /> 导入并解析{clipboardUrls.length > 1 ? ` ${clipboardUrls.length} 个` : ''}
            </button>
            <button className="btn btn-sm" onClick={() => setClipboardUrls([])}>忽略</button>
          </div>
        </div>
      ) : null}

      {nowPlayingOpen ? (
        <NowPlayingModal
          onClose={() => setNowPlayingOpen(false)}
          onToast={toast}
          onImport={(url) => {
            setView('analyze')
            setUrlText(url)
            void runAnalyze([url], {
              deepSniff: settings?.deepSniff ?? true,
              useYtdlp: settings?.useYtdlp ?? true
            })
          }}
        />
      ) : null}

      {!forceUpdate ? (
        <GlobalSearch
          open={searchOpen}
          shortcut={settings?.searchShortcut || 'Ctrl+K'}
          onClose={() => setSearchOpen(false)}
          onRestoreHistory={restoreHistory}
          onReanalyzeHistory={reanalyzeHistory}
          onOpenTasks={() => setView('tasks')}
          onReveal={(path) => void api.reveal(path)}
        />
      ) : null}

      <div className="toast-wrap">
        {toasts.map((t) => (
          <div key={t.id} className={'toast ' + t.kind}>
            <span className="t-icon">
              <Icon name={t.kind === 'ok' ? 'check' : t.kind === 'err' ? 'close' : 'sparkles'} size={15} />
            </span>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  )
}

void KIND_ORDER
