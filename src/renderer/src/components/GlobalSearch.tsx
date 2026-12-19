import { useEffect, useMemo, useRef, useState } from 'react'
import type { AnalyzeHistoryEntry, DownloadTask } from '../../../shared/types'
import { api } from '../api'
import { Icon } from '../icons'

interface Props {
  open: boolean
  shortcut: string
  onClose: () => void
  onRestoreHistory: (entry: AnalyzeHistoryEntry) => void
  onReanalyzeHistory: (entry: AnalyzeHistoryEntry) => void
  onOpenTasks: () => void
  onReveal: (path: string) => void
}

type Row =
  | { type: 'history'; id: string; title: string; meta: string; entry: AnalyzeHistoryEntry }
  | { type: 'task'; id: string; title: string; meta: string; task: DownloadTask }

const STATUS_LABEL: Record<string, string> = {
  queued: '等待中',
  downloading: '下载中',
  paused: '已暂停',
  merging: '合并中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '')
  } catch {
    return url
  }
}

export function GlobalSearch({
  open,
  shortcut,
  onClose,
  onRestoreHistory,
  onReanalyzeHistory,
  onOpenTasks,
  onReveal
}: Props) {
  const [query, setQuery] = useState('')
  const [history, setHistory] = useState<AnalyzeHistoryEntry[]>([])
  const [tasks, setTasks] = useState<DownloadTask[]>([])
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelected(0)
    void api.history.list().then(setHistory).catch(() => setHistory([]))
    void api.tasks().then(setTasks).catch(() => setTasks([]))
    const timer = setTimeout(() => inputRef.current?.focus(), 30)
    return () => clearTimeout(timer)
  }, [open])

  const rows = useMemo<Row[]>(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return []
    const out: Row[] = []
    for (const entry of history) {
      const title =
        entry.results.find((result) => result.pageTitle)?.pageTitle ||
        entry.results.flatMap((result) => result.items).find((item) => item.title)?.title ||
        entry.urls[0] ||
        '解析记录'
      const haystack = [
        title,
        entry.urls.join(' '),
        entry.results.map((result) => result.pageTitle || '').join(' '),
        entry.results.flatMap((result) => result.items.map((item) => item.title)).join(' ')
      ]
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(keyword)) continue
      out.push({
        type: 'history',
        id: entry.id,
        title,
        meta: entry.itemCount + ' 个资源 · ' + hostOf(entry.urls[0] || ''),
        entry
      })
    }
    for (const task of tasks) {
      const haystack = [task.title, task.url, task.savePath || '', task.site || ''].join(' ').toLowerCase()
      if (!haystack.includes(keyword)) continue
      out.push({
        type: 'task',
        id: task.id,
        title: task.title,
        meta: (STATUS_LABEL[task.status] || task.status) + (task.savePath ? ' · ' + task.savePath : ''),
        task
      })
    }
    return out.slice(0, 60)
  }, [query, history, tasks])

  useEffect(() => {
    setSelected((value) => Math.max(0, Math.min(value, Math.max(0, rows.length - 1))))
  }, [rows.length])

  if (!open) return null

  const run = (row: Row) => {
    onClose()
    if (row.type === 'history') onRestoreHistory(row.entry)
    else if (row.task.savePath) onReveal(row.task.savePath)
    else onOpenTasks()
  }

  return (
    <div className="search-overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="search-panel" role="dialog" aria-label="全局搜索">
        <div className="search-top">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setSelected(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') onClose()
              else if (event.key === 'ArrowDown') {
                event.preventDefault()
                setSelected((value) => Math.max(0, Math.min(rows.length - 1, value + 1)))
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSelected((value) => Math.max(0, value - 1))
              } else if (event.key === 'Enter' && rows[selected]) {
                event.preventDefault()
                run(rows[selected])
              }
            }}
            placeholder="搜索解析记录、下载任务…（Esc 关闭）"
          />
          <kbd>{shortcut}</kbd>
        </div>
        <div className="search-list">
          {query.trim() === '' ? (
            <div className="search-empty">输入关键词，搜索解析记录和下载任务</div>
          ) : rows.length === 0 ? (
            <div className="search-empty">没有匹配结果</div>
          ) : (
            rows.map((row, index) => (
              <button
                key={row.type + row.id}
                className={'search-row' + (index === selected ? ' active' : '')}
                onMouseEnter={() => setSelected(index)}
                onClick={() => run(row)}
              >
                <span className="search-row-icon">
                  <Icon name={row.type === 'history' ? 'clock' : 'download'} size={16} />
                </span>
                <span className="search-row-main">
                  <span className="search-row-title">{row.title}</span>
                  <span className="search-row-meta">{row.meta}</span>
                </span>
                {row.type === 'history' ? (
                  <span
                    className="search-row-action"
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose()
                      onReanalyzeHistory(row.entry)
                    }}
                  >
                    重新解析
                  </span>
                ) : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
