import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import type { ResourceItem } from '../../../shared/types'
import { netdiskProviderMeta, type NetdiskProvider } from '../../../shared/netdisk'
import { Icon, type IconName } from '../icons'
import { formatBytes } from '../format'

interface Props {
  items: ResourceItem[]
  query?: string
  selected: Set<string>
  downloaded: Set<string>
  onToggleSelect: (id: string) => void
  onSelectAll: (ids: string[]) => void
  onDeselect: (ids: string[]) => void
  onDownload: (items: ResourceItem[]) => void
  onOpenPage: (url: string) => void
  onLogin: (url: string) => void
}

interface FileEntry {
  item: ResourceItem
  name: string
  path: string
}

interface Stats {
  ids: string[]
  items: ResourceItem[]
  size: number
}

interface FolderNode {
  name: string
  path: string
  key: string
  folders: Map<string, FolderNode>
  files: FileEntry[]
  stats: Stats
}

interface Share {
  key: string
  provider?: NetdiskProvider
  label: string
  needLogin: boolean
  loginUrl: string
  openUrl: string
  root: FolderNode
  size: number
}

const VIDEO_EXT = new Set(['mp4', 'mkv', 'mov', 'avi', 'wmv', 'flv', 'webm', 'ts', 'm2ts', 'm4v', 'rmvb', '3gp'])
const AUDIO_EXT = new Set(['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'ape', 'wma'])
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'tif', 'tiff', 'svg'])
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'])
const CODE_EXT = new Set(['js', 'ts', 'tsx', 'jsx', 'json', 'html', 'css', 'py', 'java', 'c', 'cpp', 'go', 'rs', 'sh', 'bat'])

function iconForExt(ext: string): IconName {
  const value = ext.toLowerCase()
  if (VIDEO_EXT.has(value)) return 'film'
  if (AUDIO_EXT.has(value)) return 'music'
  if (IMAGE_EXT.has(value)) return 'image'
  if (ARCHIVE_EXT.has(value)) return 'archive'
  if (CODE_EXT.has(value)) return 'code'
  return 'file'
}

function emptyNode(name: string, path: string, key: string): FolderNode {
  return { name, path, key, folders: new Map(), files: [], stats: { ids: [], items: [], size: 0 } }
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' })
}

function computeStats(node: FolderNode): Stats {
  const ids: string[] = []
  const items: ResourceItem[] = []
  let size = 0
  for (const file of node.files) {
    ids.push(file.item.id)
    items.push(file.item)
    size += file.item.size ?? 0
  }
  for (const child of node.folders.values()) {
    const stats = computeStats(child)
    ids.push(...stats.ids)
    items.push(...stats.items)
    size += stats.size
  }
  node.stats = { ids, items, size }
  return node.stats
}

function buildShares(items: ResourceItem[]): Share[] {
  const map = new Map<string, Share>()
  for (const item of items) {
    const ref = item.netdisk
    // 旧版百度网盘任务没有 netdisk 字段，只有 baidu；按单文件平铺展示，避免整棵树被跳过
    const legacyBaidu = !ref && item.engine === 'baidu'
    const provider = ref?.provider ?? (legacyBaidu ? 'baidu' : undefined)
    const key = ref ? ref.provider + '|' + ref.shareId : 'legacy|' + (item.site || item.url)
    let share = map.get(key)
    if (!share) {
      const meta = provider ? netdiskProviderMeta(provider) : undefined
      share = {
        key,
        provider,
        label: meta?.label ?? item.site ?? '网盘资源',
        needLogin: meta?.needsLogin ?? legacyBaidu,
        loginUrl: meta?.loginUrl ?? item.baidu?.shareUrl ?? 'https://pan.baidu.com',
        openUrl: ref?.shareUrl || item.baidu?.shareUrl || item.url,
        root: emptyNode('', '', key),
        size: 0
      }
      map.set(key, share)
    }
    const raw = String(ref?.file.path || item.title || ref?.file.name || '')
    const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean)
    const name = parts.pop() || ref?.file.name || item.title || '未命名文件'
    let node = share.root
    for (const part of parts) {
      const path = node.path ? node.path + '/' + part : part
      let child = node.folders.get(part)
      if (!child) {
        child = emptyNode(part, path, key + '|' + path)
        node.folders.set(part, child)
      }
      node = child
    }
    node.files.push({ item, name, path: parts.length ? parts.join('/') + '/' + name : name })
    share.size += item.size ?? 0
  }
  for (const share of map.values()) computeStats(share.root)
  return [...map.values()]
}

function collectFolderKeys(node: FolderNode, out: string[]): void {
  for (const child of node.folders.values()) {
    out.push(child.key)
    collectFolderKeys(child, out)
  }
}

export function NetdiskTree({
  items,
  query,
  selected,
  downloaded,
  onToggleSelect,
  onSelectAll,
  onDeselect,
  onDownload,
  onOpenPage,
  onLogin
}: Props) {
  const shares = useMemo(() => buildShares(items), [items])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  // 搜索时自动展开全部目录，避免命中文件藏在之前收起的文件夹里
  useEffect(() => {
    if (query?.trim()) setCollapsed(new Set())
  }, [query])
  const folderKeys = useMemo(() => {
    const out: string[] = []
    for (const share of shares) collectFolderKeys(share.root, out)
    return out
  }, [shares])
  const totalSize = useMemo(() => shares.reduce((sum, share) => sum + share.size, 0), [shares])

  const toggleFolder = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const rowStyle = (depth: number): CSSProperties => ({ paddingLeft: 12 + depth * 18 })

  const fileRow = (entry: FileEntry, depth: number): ReactNode => {
    const item = entry.item
    const ext = (item.ext || '').toLowerCase()
    const isDownloaded = downloaded.has(item.title) || downloaded.has(item.url)
    return (
      <div className="netdisk-row netdisk-file" style={rowStyle(depth)} key={entry.item.id}>
        <span className="netdisk-caret spacer" />
        <button
          className={'checkbox small' + (selected.has(item.id) ? ' checked' : '')}
          onClick={() => onToggleSelect(item.id)}
          aria-label={'选择 ' + entry.name}
        >
          {selected.has(item.id) ? <Icon name="check" size={11} /> : null}
        </button>
        <span className="netdisk-file-icon"><Icon name={iconForExt(ext)} size={15} /></span>
        <span className="netdisk-name" title={entry.path}>{entry.name}</span>
        {ext ? <span className="ext-badge">{ext.toUpperCase()}</span> : null}
        {isDownloaded ? <span className="tag-note downloaded-tag">已下载</span> : null}
        <span className="netdisk-meta">{item.size ? formatBytes(item.size) : '大小未知'}</span>
        <button className="icon-btn netdisk-dl" title="下载这个文件" aria-label={'下载 ' + entry.name} onClick={() => onDownload([item])}>
          <Icon name="download" size={15} />
        </button>
      </div>
    )
  }

  const folderRow = (node: FolderNode, depth: number): ReactNode => {
    const open = !collapsed.has(node.key)
    const all = node.stats.ids.length > 0 && node.stats.ids.every((id) => selected.has(id))
    const some = !all && node.stats.ids.some((id) => selected.has(id))
    const fileName = node.files.map((file) => file.name)
    return (
      <div key={node.key}>
        <div className="netdisk-row netdisk-folder" style={rowStyle(depth)} onClick={() => toggleFolder(node.key)}>
          <button className="netdisk-caret" title={open ? '收起' : '展开'}>
            <Icon name="chevron" size={13} className={open ? 'rot-180' : ''} />
          </button>
          <button
            className={'checkbox small' + (all ? ' checked' : '') + (some ? ' partial' : '')}
            title={all ? '取消选择这个文件夹' : '选择这个文件夹里的全部文件'}
            aria-label={'选择文件夹 ' + node.name}
            onClick={(event) => {
              event.stopPropagation()
              if (all) onDeselect(node.stats.ids)
              else onSelectAll([...selected, ...node.stats.ids])
            }}
          >
            {all ? <Icon name="check" size={11} /> : some ? <span className="checkbox-dash" /> : null}
          </button>
          <span className="netdisk-folder-icon"><Icon name="folder" size={15} /></span>
          <span className="netdisk-name" title={fileName.length ? node.name + '\n' + fileName.slice(0, 8).join('\n') : node.name}>{node.name}</span>
          <span className="netdisk-meta">
            {node.stats.ids.length} 个文件{node.stats.size ? ' · ' + formatBytes(node.stats.size) : ''}
          </span>
          <button
            className="icon-btn netdisk-dl"
            title="下载这个文件夹"
            aria-label={'下载文件夹 ' + node.name}
            onClick={(event) => {
              event.stopPropagation()
              onDownload(node.stats.items)
            }}
          >
            <Icon name="download" size={15} />
          </button>
        </div>
        {open
          ? [...node.folders.values()]
              .sort((a, b) => naturalCompare(a.name, b.name))
              .map((child) => folderRow(child, depth + 1))
          : null}
        {open ? [...node.files].sort((a, b) => naturalCompare(a.name, b.name)).map((file) => fileRow(file, depth + 1)) : null}
      </div>
    )
  }

  return (
    <div className="netdisk-tree">
      <div className="netdisk-tree-bar">
        <div className="netdisk-tree-title">
          <Icon name="folder" size={16} /> 网盘目录
          <span className="muted">{items.length} 个文件{totalSize ? ' · ' + formatBytes(totalSize) : ''}</span>
        </div>
        <div className="netdisk-tree-tools">
          <button className="btn btn-ghost btn-sm" onClick={() => setCollapsed(new Set())}>全部展开</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setCollapsed(new Set(folderKeys))}>全部收起</button>
        </div>
      </div>
      {shares.map((share) => (
        <div className="netdisk-share" key={share.key}>
          <div className="netdisk-share-head">
            <span className="netdisk-share-name"><Icon name="cloud" size={15} /> {share.label}</span>
            <span className="netdisk-share-stat">{share.root.stats.ids.length} 个文件{share.size ? ' · ' + formatBytes(share.size) : ''}</span>
            <span className="netdisk-share-actions">
              <button className="btn btn-sm" onClick={() => onOpenPage(share.openUrl)}>
                <Icon name="external" size={13} /> 打开分享页
              </button>
              {share.needLogin ? (
                <button className="btn btn-sm" onClick={() => onLogin(share.loginUrl)}>
                  <Icon name="shield" size={13} /> 登录
                </button>
              ) : null}
            </span>
          </div>
          <div className="netdisk-rows">
            {[...share.root.folders.values()]
              .sort((a, b) => naturalCompare(a.name, b.name))
              .map((child) => folderRow(child, 0))}
            {[...share.root.files].sort((a, b) => naturalCompare(a.name, b.name)).map((file) => fileRow(file, 0))}
          </div>
        </div>
      ))}
    </div>
  )
}
