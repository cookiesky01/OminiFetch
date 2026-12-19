import { useEffect, useMemo, useRef, useState } from 'react'
import type { AnalyzeProgress, AnalyzeResult, Kind, ResourceItem, Settings } from '../../../shared/types'
import { Icon } from '../icons'
import { ResourceCard } from './ResourceCard'
import { NetdiskTree } from './NetdiskTree'
import { ContextMenu } from './ContextMenu'
import { api } from '../api'
import { KIND_LABEL, KIND_ORDER, formatBytes, formatDuration, kindIcon } from '../format'
import { netdiskProviderMeta } from '../../../shared/netdisk'
import { rejoinBrokenUrls } from '../../../shared/urls'

/** 网盘分享链接（允许省略协议，方便直接粘贴「pan.baidu.com/s/xxx 提取码」这类文案） */
const NETDISK_URL_RE =
  /(?:https?:\/\/)?(?:(?:pan|yun)\.baidu\.com|pan\.quark\.cn|(?:www\.)?(?:123pan\.com|123pan\.cn|123684\.com|123865\.com|123912\.com|123592\.com)|(?:\d+\.)?share\.123pan\.cn|mega\.(?:nz|co\.nz|io))\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi
const NETDISK_CODE_RE = /(?:提取码|提取碼|访问码|訪問碼|密码|密碼|password|passcode|pwd|code)[\s:：=]*([A-Za-z0-9]{4,8})\b/i

/** 给网盘链接补上文案里的提取码（必须放在 # 片段之前，否则参数不会发给服务器） */
function withPwd(url: string, code: string): string {
  if (!code) return url
  if (!/pan\.baidu\.com|pan\.quark\.cn|123pan\.|123\d{3}\.com|mega\./i.test(url)) return url
  if (/[?&](?:pwd|password|passcode|code)=/i.test(url)) return url
  const hashIndex = url.indexOf('#')
  const head = (hashIndex >= 0 ? url.slice(0, hashIndex) : url).replace(/[?&]+$/, '')
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : ''
  return head + (head.includes('?') ? '&' : '?') + 'pwd=' + encodeURIComponent(code) + hash
}

/** 从分享文本中提取全部链接（与主进程 extractUrls 保持一致） */
function extractUrlsFromText(text: string): string[] {
  const source = rejoinBrokenUrls(text)
  const code = NETDISK_CODE_RE.exec(source)?.[1] ?? ''
  const re = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi
  const seen = new Set<string>()
  const out: string[] = []
  const push = (value: string) => {
    let url = value
    while (url && '.,;:!?\'")]}'.includes(url[url.length - 1])) url = url.slice(0, -1)
    if (!url) return
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    url = withPwd(url, code)
    if (url.length > 10 && !seen.has(url)) {
      seen.add(url)
      out.push(url)
    }
  }
  for (const match of source.matchAll(re)) push(match[0])
  // 省略协议的网盘链接（常见于手机端复制的分享文案）
  for (const match of source.matchAll(NETDISK_URL_RE)) push(match[0])
  // 磁力链接没有 //，保持原样，不能补 https://
  for (const match of source.matchAll(/magnet:\?[^\s"'<>]+/gi)) {
    let url = match[0]
    while (url && '.,;:!?\'")]}'.includes(url[url.length - 1])) url = url.slice(0, -1)
    if (url.length > 10 && !seen.has(url)) {
      seen.add(url)
      out.push(url)
    }
  }
  return out
}

interface Props {
  settings: Settings | null
  results: AnalyzeResult[]
  selected: Set<string>
  kindFilter: Kind | 'all'
  query: string
  sort: 'default' | 'size' | 'duration'
  kindPriority: Kind[]
  analyzing: boolean
  cancelling: boolean
  progress: AnalyzeProgress | null
  urlText: string
  onUrlTextChange: (value: string) => void
  onCancel: () => void
  onAnalyze: (urls: string[], options: { deepSniff: boolean; useYtdlp: boolean }) => void
  onToggleSelect: (id: string) => void
  onSelectAll: (ids: string[]) => void
  onDeselect: (ids: string[]) => void
  onClearSelection: () => void
  onSetFilter: (kind: Kind | 'all') => void
  onSetQuery: (q: string) => void
  onSetSort: (s: 'default' | 'size' | 'duration') => void
  onVariantChange: (itemId: string, variantId: string) => void
  onFormatChange: (itemId: string, format: string) => void
  onDownload: (items: ResourceItem[]) => void
  onPreview: (item: ResourceItem) => void
  onOpenPage: (url: string) => void
  onToast: (text: string, kind?: 'ok' | 'err') => void
  onLogin: (url: string) => void
  onNowPlaying: () => void
  onOpenFolder: () => void
  onOpenTasks: () => void
  onPickDir: () => void
  onOpenSettings: () => void
  downloaded: Set<string>
}

function greetingText(): string {
  const hour = new Date().getHours()
  if (hour < 6) return '夜深了'
  if (hour < 11) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

function splitUrls(text: string): string[] {
  const found = extractUrlsFromText(text)
  const extras: string[] = []
  for (const line of text.split(/[\n\r]+/)) {
    const value = line.trim()
    if (!value || /^https?:\/\//i.test(value)) continue
    // 允许用户只输入裸域名（example.com/xxx）
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i.test(value)) extras.push('https://' + value)
  }
  return [...new Set([...found, ...extras])]
}

/** 来源链接下拉框：保留域名和路径，去掉太长/重复的尾部 */
function sourceLabel(url: string, index: number, count: number): string {
  try {
    const parsed = new URL(url)
    const tail = (parsed.pathname + parsed.search).replace(/[?&](?:pwd|password|passcode|code)=[^&]+/i, '')
    const short = parsed.hostname + (tail.length > 46 ? tail.slice(0, 46) + '…' : tail)
    return index + 1 + '. ' + short + '（' + count + ' 项）'
  } catch {
    return index + 1 + '. ' + url.slice(0, 50) + '（' + count + ' 项）'
  }
}

export function AnalyzeView(props: Props) {
  const [deepSniff, setDeepSniff] = useState(props.settings?.deepSniff ?? true)
  const [useYtdlp, setUseYtdlp] = useState(props.settings?.useYtdlp ?? true)
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number } | null>(null)
  const [plusMenu, setPlusMenu] = useState<{ x: number; y: number } | null>(null)
  const [loginSites, setLoginSites] = useState<Array<{ host: string; label: string }>>([])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [sourceIndex, setSourceIndex] = useState<number | 'all'>('all')
  const resultsSignature = useMemo(
    () => props.results.map((r) => r.originalUrl || r.url).join('\u0001'),
    [props.results]
  )
  const signatureRef = useRef('')

  useEffect(() => {
    if (sourceIndex !== 'all' && sourceIndex >= props.results.length) setSourceIndex('all')
  }, [props.results.length, sourceIndex])

  // 换了一批结果（恢复记录/重新解析）才回到全部；用户切换下拉选项时不能重置
  useEffect(() => {
    if (signatureRef.current && signatureRef.current !== resultsSignature) setSourceIndex('all')
    signatureRef.current = resultsSignature
  }, [resultsSignature])

  useEffect(() => {
    if (props.analyzing) setSourceIndex('all')
  }, [props.analyzing])

  // 旧解析记录/粘贴内容里可能把网盘链接拆成两行，输入框里也顺手接回去
  useEffect(() => {
    const next = rejoinBrokenUrls(props.urlText)
    if (next !== props.urlText) props.onUrlTextChange(next)
  }, [props.urlText])

  useEffect(() => {
    let alive = true
    const load = () => {
      void api.loginSites().then((list) => {
        if (alive) setLoginSites(list)
      }).catch(() => undefined)
    }
    load()
    const timer = setInterval(load, 20000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const resultRef = useRef<HTMLElement>(null)

  const parserMode = deepSniff && useYtdlp ? 'auto' : deepSniff ? 'deep' : useYtdlp ? 'ytdlp' : 'off'
  const downloadFolderName = (() => {
    const dir = (props.settings?.downloadDir || '').replace(/[\\/]+$/, '')
    if (!dir) return '默认下载位置'
    return dir.split(/[\\/]/).pop() || dir
  })()

  const setParserMode = (mode: string) => {
    if (mode === 'auto') {
      setDeepSniff(true)
      setUseYtdlp(true)
    } else if (mode === 'deep') {
      setDeepSniff(true)
      setUseYtdlp(false)
    } else if (mode === 'ytdlp') {
      setDeepSniff(false)
      setUseYtdlp(true)
    }
  }

  // 尊重用户在卡片上选的清晰度；只有从未选择过（或选项已失效）时才回退到最高档
  const downloadItems = (items: ResourceItem[]) => {
    const mapped = items.map((item) => {
      if (!item.variants?.length) return item
      if (item.selectedVariantId && item.variants.some((v) => v.id === item.selectedVariantId)) return item
      const best = [...item.variants].sort(
        (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
      )[0]
      return { ...item, selectedVariantId: best.id }
    })
    props.onDownload(mapped)
  }

  useEffect(() => {
    if (props.settings) {
      setDeepSniff(props.settings.deepSniff)
      setUseYtdlp(props.settings.useYtdlp)
    }
  }, [props.settings])

  const allResultItems = useMemo(() => props.results.flatMap((r) => r.items), [props.results])
  const activeResults = useMemo(
    () => (sourceIndex === 'all' ? props.results : props.results[sourceIndex] ? [props.results[sourceIndex]] : []),
    [props.results, sourceIndex]
  )
  const allItems = useMemo(() => activeResults.flatMap((r) => r.items), [activeResults])

  const counts = useMemo(() => {
    const map: Record<Kind, number> = { video: 0, audio: 0, image: 0, document: 0, code: 0, archive: 0, netdisk: 0, subtitle: 0, other: 0 }
    for (const item of allItems) map[item.kind] = (map[item.kind] ?? 0) + 1
    return map
  }, [allItems])

  const filtered = useMemo(() => {
    const q = props.query.trim().toLowerCase()
    const list = allItems.filter((item) => {
      if (props.kindFilter !== 'all' && item.kind !== props.kindFilter) return false
      if (!q) return true
      return (
        item.title.toLowerCase().includes(q) ||
        item.url.toLowerCase().includes(q) ||
        (item.site ?? '').toLowerCase().includes(q)
      )
    })
    if (props.sort === 'size') list.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
    else if (props.sort === 'duration') list.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))
    else {
      const priority = props.kindPriority?.length ? props.kindPriority : KIND_ORDER
      list.sort((a, b) => {
        const diff = priority.indexOf(a.kind) - priority.indexOf(b.kind)
        if (diff !== 0) return diff
        return (b.size ?? 0) - (a.size ?? 0)
      })
    }
    return list
  }, [allItems, props.kindFilter, props.query, props.sort, props.kindPriority])

  const warnings = useMemo(() => {
    const set = new Set<string>()
    activeResults.forEach((r) => (r.warnings ?? []).forEach((w) => set.add(w)))
    return [...set].slice(0, 8)
  }, [activeResults])

  const baiduVerifyUrl = useMemo(() => {
    const hit = activeResults.find((r) => (r.warnings ?? []).some((w) => /百度网盘/.test(w)))
    return hit ? hit.originalUrl || hit.url : ''
  }, [activeResults])

  // 结果较多时按分类分组展示：一页几十条混在一起很难找，分组后每类还能一键全下
  const groups = useMemo(() => {
    if (props.kindFilter !== 'all' || filtered.length <= 8) return null
    const order = props.kindPriority?.length ? props.kindPriority : KIND_ORDER
    return order
      .map((kind) => ({ kind, items: filtered.filter((item) => item.kind === kind) }))
      .filter((group) => group.items.length > 0)
  }, [filtered, props.kindFilter, props.kindPriority])

  const selectedItems = useMemo(
    () => allResultItems.filter((i) => props.selected.has(i.id)),
    [allResultItems, props.selected]
  )
  const selectedSize = useMemo(() => selectedItems.reduce((sum, i) => sum + (i.size ?? 0), 0), [selectedItems])

  const run = () => {
    const urls = splitUrls(props.urlText)
    if (!urls.length) {
      props.onToast('没有识别到有效链接，请粘贴 http(s) 开头的地址', 'err')
      return
    }
    props.onAnalyze(urls, { deepSniff, useYtdlp })
  }

  const paste = async () => {
    try {
      const value = await navigator.clipboard.readText()
      if (!value) {
        props.onToast('剪贴板为空', 'err')
        return
      }
      // 从整段分享文本里提取所有链接（去重、去尾部标点），而不是把整段文字塞进输入框
      const found = extractUrlsFromText(value)
      if (!found.length) {
        props.onToast('剪贴板中没有找到链接', 'err')
        return
      }
      const merged = props.urlText ? props.urlText + '\n' + found.join('\n') : found.join('\n')
      props.onUrlTextChange(merged)
      if (found.length > 1) props.onToast(`已提取 ${found.length} 个链接`, 'ok')
    } catch {
      props.onToast('无法读取剪贴板，请使用 Ctrl+V 手动粘贴', 'err')
    }
  }

  const pasteAndRun = async () => {
    try {
      const value = await navigator.clipboard.readText()
      const found = extractUrlsFromText(value || '')
      if (!found.length) {
        props.onToast('剪贴板中没有找到链接', 'err')
        return
      }
      props.onUrlTextChange(found.join('\n'))
      props.onAnalyze(found, { deepSniff, useYtdlp })
    } catch {
      props.onToast('无法读取剪贴板，请使用 Ctrl+V 手动粘贴', 'err')
    }
  }

  const importFromFile = async () => {
    try {
      const text = await api.pickTextFile()
      if (!text.trim()) return
      const urls = extractUrlsFromText(text)
      if (!urls.length) {
        props.onToast('文件里没有找到链接', 'err')
        return
      }
      props.onUrlTextChange(urls.join('\n'))
      props.onToast('已导入 ' + urls.length + ' 个链接', 'ok')
      props.onAnalyze(urls, { deepSniff, useYtdlp })
    } catch {
      props.onToast('读取文件失败', 'err')
    }
  }

  const allFilteredSelected = filtered.length > 0 && filtered.every((i) => props.selected.has(i.id))
  const netdiskItems = filtered.filter((item) => item.kind === 'netdisk')
  const otherItems = filtered.filter((item) => item.kind !== 'netdisk')
  const pickerItems = otherItems.filter((item) => {
    const keyword = pickerQuery.trim().toLowerCase()
    if (!keyword) return true
    return (item.title + ' ' + item.site + ' ' + item.url).toLowerCase().includes(keyword)
  })

  const renderNetdiskTree = (list: ResourceItem[]) => (
    <NetdiskTree
      items={list}
      query={props.query}
      selected={props.selected}
      downloaded={props.downloaded}
      onToggleSelect={props.onToggleSelect}
      onSelectAll={props.onSelectAll}
      onDeselect={props.onDeselect}
      onDownload={downloadItems}
      onOpenPage={props.onOpenPage}
      onLogin={props.onLogin}
    />
  )

  const renderCard = (item: ResourceItem) => {
    const requestClip = () => {
      if (item.engine !== 'ytdlp') {
        props.onToast('该资源暂不支持片段下载（目前支持 B站 / YouTube 等站点解析资源）', 'err')
        return
      }
      const text = window.prompt('输入片段起止时间，例如 1:23-2:30 或 83-150（秒）', '')
      if (!text) return
      const parts = text.trim().split(/\s*[-~到]\s*/)
      const parse = (value: string): number => {
        const bits = value.split(':').map((part) => Number(part))
        if (bits.some((part) => !Number.isFinite(part) || part < 0)) return NaN
        return bits.reduce((sum, part) => sum * 60 + part, 0)
      }
      const start = parse(parts[0] ?? '')
      const end = parse(parts[1] ?? '')
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        props.onToast('时间格式不对：请用 1:23-2:30 或 83-150', 'err')
        return
      }
      const hms = (value: number) => {
        const total = Math.floor(value)
        const h = Math.floor(total / 3600)
        const m = Math.floor((total % 3600) / 60)
        const s = total % 60
        return [h, m, s].map((part) => String(part).padStart(2, '0')).join(':')
      }
      downloadItems([
        {
          ...item,
          clip: { start, end },
          title: item.title + ' [片段 ' + hms(start) + '-' + hms(end) + ']'
        }
      ])
    }
    return (
    <ResourceCard
      key={item.id}
      item={item}
      checked={props.selected.has(item.id)}
      downloaded={props.downloaded.has(item.title) || props.downloaded.has(item.url)}
      onToggle={() => props.onToggleSelect(item.id)}
      onDownload={() => downloadItems([item])}
      onClip={requestClip}
      onDanmakuBurn={
        item.bilibili && item.kind === 'video' && !item.live
          ? () => downloadItems([{ ...item, burnDanmaku: true, title: item.title + ' [弹幕版]' }])
          : undefined
      }
      onVariant={(variantId) => props.onVariantChange(item.id, variantId)}
      onFormat={(format) => props.onFormatChange(item.id, format)}
      onCopy={() => {
        navigator.clipboard.writeText(item.url).then(
          () => props.onToast('直链已复制到剪贴板', 'ok'),
          () => props.onToast('复制失败', 'err')
        )
      }}
      onPreview={() => props.onPreview(item)}
      onCover={
        item.thumbnail
          ? () => {
              const coverExt = (() => {
                try {
                  return (new URL(item.thumbnail!).pathname.split('.').pop() || 'jpg').toLowerCase()
                } catch {
                  return 'jpg'
                }
              })()
              downloadItems([
                {
                  id: item.id + '-cover',
                  url: item.thumbnail!,
                  kind: 'image',
                  title: item.title + ' · 封面',
                  ext: /^(jpg|jpeg|png|webp|gif)$/i.test(coverExt) ? coverExt : 'jpg',
                  site: item.site,
                  pageUrl: item.pageUrl ?? item.url,
                  headers: item.headers,
                  engine: 'http',
                  source: 'page',
                  downloadable: true,
                  note: '封面'
                }
              ])
            }
          : undefined
      }
      onOpenPage={() => props.onOpenPage(item.pageUrl ?? item.url)}
      onLogin={
        item.netdisk && netdiskProviderMeta(item.netdisk.provider)?.needsLogin
          ? () => props.onLogin(netdiskProviderMeta(item.netdisk!.provider)!.loginUrl)
          : item.engine === 'baidu'
            ? () => props.onLogin('https://pan.baidu.com')
            : undefined
      }
    />
    )
  }

  return (
    <div>
      <section className="hero composer-hero">
        {props.settings?.nickname || props.settings?.avatar ? (
          <div className="hero-greeting">
            {props.settings.avatar ? <img className="hero-avatar" src={props.settings.avatar} alt="" /> : null}
            <span>{greetingText()}{props.settings.nickname ? '，' + props.settings.nickname : ''}</span>
          </div>
        ) : null}
        <div className="composer">
          <textarea
            ref={textareaRef}
            value={props.urlText}
            onChange={(e) => props.onUrlTextChange(rejoinBrokenUrls(e.target.value))}
            onKeyDown={(e) => {
              // Enter 只换行；Ctrl/Cmd + Enter 开始解析，方便一次粘贴多条链接
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                run()
              }
            }}
            placeholder="粘贴视频、网盘、磁力或帖子链接，可一次粘贴多条…"
            spellCheck={false}
          />
          <div className="composer-bar">
            <div className="composer-tools">
              <button
                className="composer-icon"
                title="更多添加方式"
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect()
                  setPlusMenu({ x: rect.left, y: rect.bottom + 6 })
                }}
              >
                <Icon name="plus" size={16} />
              </button>
              <button
                className={'composer-pill' + (deepSniff ? ' on' : '')}
                onClick={() => setDeepSniff(!deepSniff)}
                title="用内置浏览器抓包，能发现脚本加载的资源"
              >
                <Icon name="shield" size={13} /> 深度嗅探
              </button>
              <button
                className={'composer-pill' + (useYtdlp ? ' on' : '')}
                onClick={() => setUseYtdlp(!useYtdlp)}
                title="站点解析引擎，支持 B站 / YouTube / 抖音等"
              >
                <Icon name="globe" size={13} /> 站点解析
              </button>
              <button className="composer-pill" onClick={props.onNowPlaying} title="读取系统媒体会话">
                <Icon name="play" size={13} /> 正在播放
              </button>
            </div>
            {props.analyzing ? (
              <button className="composer-send stop" onClick={props.onCancel} disabled={props.cancelling} title="停止解析">
                {props.cancelling ? <span className="spinner" style={{ width: 15, height: 15 }} /> : <Icon name="stop" size={16} />}
              </button>
            ) : (
              <button
                className="composer-send"
                onClick={run}
                disabled={!props.urlText.trim()}
                title="开始解析（Ctrl + Enter）"
              >
                <Icon name="arrowUp" size={17} />
              </button>
            )}
          </div>
        </div>

        <div className="composer-sub">
          <div className="composer-sub-left">
            <button
              className="folder-picker"
              title="选择下载位置"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect()
                setFolderMenu({ x: rect.left, y: rect.bottom + 6 })
              }}
            >
              <Icon name="folder" size={14} />
              <span className="folder-name">{downloadFolderName}</span>
              <Icon name="chevron" size={12} />
            </button>
          </div>
          <span className="composer-hint">Ctrl + Enter 解析 · Enter 换行</span>
        </div>

        {plusMenu ? (
          <ContextMenu
            x={plusMenu.x}
            y={plusMenu.y}
            onClose={() => setPlusMenu(null)}
            items={[
              { label: '粘贴剪贴板里的链接并解析', icon: 'copy', onClick: () => void pasteAndRun() },
              { label: '从文本文件导入链接…', icon: 'file', onClick: () => void importFromFile() },
              {
                label: '从网页里找视频…',
                icon: 'globe',
                onClick: () => props.onLogin(extractUrlsFromText(props.urlText)[0] || 'https://www.bilibili.com')
              },
              { label: '', separator: true, onClick: () => undefined },
              { label: '下载选项…', icon: 'settings', onClick: props.onOpenSettings },
              { label: '网盘账号…', icon: 'shield', onClick: () => props.onLogin('https://pan.baidu.com') }
            ]}
          />
        ) : null}

        {folderMenu ? (
          <ContextMenu
            x={folderMenu.x}
            y={folderMenu.y}
            onClose={() => setFolderMenu(null)}
            items={[
              { label: '打开文件夹', icon: 'folder', onClick: props.onOpenFolder },
              { label: '更改保存位置…', icon: 'settings', onClick: props.onPickDir }
            ]}
          />
        ) : null}

        <div className="quick-row">
          {allResultItems.length ? (
            <button className="quick-chip" onClick={() => resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
              <Icon name="list" size={14} /> 本次解析结果 {allResultItems.length}
            </button>
          ) : null}
          <button className="quick-chip" onClick={() => void pasteAndRun()}>
            <Icon name="copy" size={14} /> 粘贴并解析
          </button>
          <button className="quick-chip" onClick={props.onOpenFolder}>
            <Icon name="folder" size={14} /> 打开下载文件夹
          </button>
          <button
            className="quick-chip"
            title="登录后可解析会员 / 更高清晰度的资源"
            onClick={() => props.onLogin('https://www.bilibili.com')}
          >
            <Icon name="shield" size={14} /> 登录网站
          </button>
          <button className="quick-chip" onClick={props.onOpenTasks}>
            <Icon name="clock" size={14} /> 历史记录
          </button>
        </div>

        {loginSites.length ? (
          <div className="login-sites">
            <span>已登录：</span>
            {loginSites.map((site) => (
              <span className="login-site" key={site.host}>
                <Icon name="check" size={11} /> {site.label}
              </span>
            ))}
            <span className="composer-hint">登录后通常能拿到更高清晰度</span>
          </div>
        ) : null}

        {props.analyzing ? (
          <div className="analyzing">
            <span className="spinner" />
            <span className="analyzing-text">
              {props.progress ? props.progress.stage + ' · ' + props.progress.url : '正在解析…'}
            </span>
            <span className="analyzing-count">
              {props.progress ? props.progress.index + ' / ' + props.progress.total : ''}
            </span>
          </div>
        ) : null}
      </section>

      <section className="result-section" ref={resultRef}>
        <div className="result-head">
          <div className="result-title">
            <Icon name="layers" size={17} /> 可下载资源
            <span className="count">{filtered.length} / {allItems.length}</span>
          </div>
          <div className="toolbar">
            {props.results.length > 1 ? (
              <select
                className="select source-select"
                value={sourceIndex === 'all' ? 'all' : String(sourceIndex)}
                onChange={(e) => setSourceIndex(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                title="按来源链接筛选解析结果"
              >
                <option value="all">全部链接（{allResultItems.length} 项）</option>
                {props.results.map((result, index) => (
                  <option key={(result.originalUrl || result.url) + '|' + index} value={String(index)}>
                    {sourceLabel(result.originalUrl || result.url, index, result.items.length)}
                  </option>
                ))}
              </select>
            ) : null}
            <div className="search-box">
              <Icon name="search" size={15} />
              <input value={props.query} onChange={(e) => props.onSetQuery(e.target.value)} placeholder="搜索标题 / 域名 / 链接" />
            </div>
            <select className="select" value={props.sort} onChange={(e) => props.onSetSort(e.target.value as 'default' | 'size' | 'duration')}>
              <option value="default">默认排序</option>
              <option value="size">按大小</option>
              <option value="duration">按时长</option>
            </select>
            <button
              className="btn btn-sm"
              onClick={() => (allFilteredSelected ? props.onClearSelection() : props.onSelectAll(filtered.map((i) => i.id)))}
              disabled={!filtered.length}
            >
              <Icon name="check" size={14} /> {allFilteredSelected ? '取消全选' : '全选'}
            </button>
            {otherItems.length > 8 ? (
              <button className="btn btn-sm" onClick={() => { setPickerQuery(''); setPickerOpen(true) }}>
                <Icon name="list" size={14} /> 选集
              </button>
            ) : null}
          </div>
        </div>

        <div className="filter-row">
          <button className={'chip' + (props.kindFilter === 'all' ? ' active' : '')} onClick={() => props.onSetFilter('all')}>
            全部 <span className="muted">{allItems.length}</span>
          </button>
          {KIND_ORDER.map((kind) => (
            <button
              key={kind}
              className={'chip' + (props.kindFilter === kind ? ' active' : '') + (counts[kind] === 0 ? ' chip-empty' : '')}
              onClick={() => props.onSetFilter(kind)}
            >
              {KIND_LABEL[kind]} <span className="muted">{counts[kind]}</span>
            </button>
          ))}
        </div>

        {filtered.length ? (
          groups ? (
            <div className="kind-groups">
              {groups.map((group) => (
                <div className="kind-group" key={group.kind}>
                  <div className="kind-group-head">
                    <span className="kind-group-title">
                      <Icon name={kindIcon(group.kind)} size={15} />
                      {KIND_LABEL[group.kind]}
                      <span className="muted">{group.items.length}</span>
                    </span>
                    <span className="kind-group-actions">
                      <button
                        className="btn btn-ghost btn-sm"
                        onClick={() => props.onSelectAll([...props.selected, ...group.items.map((i) => i.id)])}
                        title="勾选该分类全部资源"
                      >
                        全选本类
                      </button>
                      <button className="btn btn-sm" onClick={() => downloadItems(group.items)}>
                        <Icon name="download" size={13} /> 下载本类
                      </button>
                    </span>
                  </div>
                  <div>
                    {group.kind === 'netdisk' ? (
                      renderNetdiskTree(group.items)
                    ) : (
                      <div className="resource-grid">{group.items.map(renderCard)}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <>
              {netdiskItems.length ? renderNetdiskTree(netdiskItems) : null}
              {otherItems.length ? <div className="resource-grid">{otherItems.map(renderCard)}</div> : null}
            </>
          )
        ) : (
          <div className="empty">
            <div className="empty-icon">
              <Icon name={allItems.length ? 'search' : 'globe'} size={28} />
            </div>
            <h3>
              {allItems.length
                ? '没有符合筛选条件的资源'
                : props.kindFilter !== 'all'
                  ? '「' + KIND_LABEL[props.kindFilter] + '」分类暂无结果'
                  : '还没有解析结果'}
            </h3>
            <p>
              {allItems.length
                ? '试试切换分类或清空搜索关键词。'
                : '粘贴链接后点右侧发送即可；需要登录的内容先用内置浏览器登录。'}
            </p>
            {!allItems.length ? (
              <button
                className="btn btn-sm"
                onClick={() => {
                  const guess = props.urlText.trim() || 'https://www.bilibili.com'
                  props.onLogin(guess)
                }}
              >
                <Icon name="globe" size={14} /> 打开内置浏览器登录
              </button>
            ) : null}
          </div>
        )}

        {warnings.length ? (
          <div className="warnings">
            <b>解析提示</b>
            {warnings.map((w) => (
              <div key={w}>· {w}</div>
            ))}
            {baiduVerifyUrl ? (
              <button
                className="btn btn-sm"
                style={{ marginTop: 8 }}
                onClick={() => {
                  void (async () => {
                    try {
                      const ok = await api.sniffLogin(baiduVerifyUrl)
                      if (!ok) {
                        props.onToast('无法打开验证窗口', 'err')
                        return
                      }
                      props.onToast('验证窗口已关闭，正在重新解析…', 'ok')
                      run()
                    } catch (err) {
                      props.onToast('打开验证窗口失败：' + (err as Error).message, 'err')
                    }
                  })()
                }}
              >
                <Icon name="shield" size={14} /> 在内置浏览器验证百度分享
              </button>
            ) : null}
          </div>
        ) : null}

        {props.selected.size > 0 ? (
          <div className="selection-dock">
            <div className="grow">
              已选择 <b>{props.selected.size}</b> 项{selectedSize > 0 ? ' · 合计 ' + formatBytes(selectedSize) : ''}
            </div>
            <button className="btn btn-sm" onClick={props.onClearSelection}>
              清空选择
            </button>
            <button className="btn btn-primary" onClick={() => downloadItems(selectedItems)}>
              <Icon name="download" size={15} /> 下载所选
            </button>
          </div>
        ) : null}
      </section>

      {pickerOpen ? (
        <div className="search-overlay" onMouseDown={(event) => event.target === event.currentTarget && setPickerOpen(false)}>
          <div className="search-panel picker-panel" role="dialog" aria-label="选集">
            <div className="search-top">
              <Icon name="list" size={17} />
              <input
                autoFocus
                value={pickerQuery}
                onChange={(event) => setPickerQuery(event.target.value)}
                placeholder="搜索列表里的视频…"
              />
              <span className="muted">{props.selected.size} 已选</span>
              <button className="icon-btn" onClick={() => setPickerOpen(false)} title="关闭">
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className="picker-actions">
              <button className="btn btn-sm" onClick={() => props.onSelectAll([...props.selected, ...pickerItems.map((item) => item.id)])}>
                全选当前
              </button>
              <button className="btn btn-sm" onClick={props.onClearSelection}>清空选择</button>
              <button className="btn btn-primary btn-sm" disabled={!props.selected.size} onClick={() => { setPickerOpen(false); downloadItems(selectedItems) }}>
                下载所选
              </button>
            </div>
            <div className="search-list">
              {pickerItems.length === 0 ? (
                <div className="search-empty">没有匹配的视频</div>
              ) : (
                pickerItems.map((item) => (
                  <button key={item.id} className="search-row" onClick={() => props.onToggleSelect(item.id)}>
                    <span className={'checkbox small' + (props.selected.has(item.id) ? ' checked' : '')}>
                      {props.selected.has(item.id) ? <Icon name="check" size={11} /> : null}
                    </span>
                    <span className="search-row-main">
                      <span className="search-row-title">{item.title}</span>
                      <span className="search-row-meta">
                        {item.site} {item.duration ? ' · ' + formatDuration(item.duration) : ''} {item.size ? ' · ' + formatBytes(item.size) : ''}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
