import { useEffect, useMemo, useState } from 'react'
import type { AnalyzeHistoryEntry } from '../../../shared/types'
import { api } from '../api'
import { Icon } from '../icons'

interface Props {
  onRestore: (entry: AnalyzeHistoryEntry) => void
  onReanalyze: (entry: AnalyzeHistoryEntry) => void
  onToast: (text: string, kind?: 'ok' | 'err' | 'info') => void
}

const PAGE_SIZE = 8

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '')
  } catch {
    return url
  }
}

function timeText(ts: number): string {
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ts)
  }
}

export function HistoryView({ onRestore, onReanalyze, onToast }: Props) {
  const [entries, setEntries] = useState<AnalyzeHistoryEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(0)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const reload = () => {
    void api.history
      .list()
      .then((list) => {
        setEntries(list)
        setSelected((prev) => new Set([...prev].filter((id) => list.some((entry) => entry.id === id))))
        setPage(0)
      })
      .catch(() => setEntries([]))
      .finally(() => setLoading(false))
  }

  useEffect(reload, [])

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    if (!keyword) return entries
    return entries.filter((entry) =>
      entry.urls.join(' ').toLowerCase().includes(keyword) ||
      entry.results.some((result) => (result.pageTitle || '').toLowerCase().includes(keyword))
    )
  }, [entries, query])

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const visible = filtered.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE)

  const remove = async (entry: AnalyzeHistoryEntry) => {
    try {
      setEntries(await api.history.remove(entry.id))
      setSelected((prev) => {
        const next = new Set(prev)
        next.delete(entry.id)
        return next
      })
      onToast('已删除这条解析记录', 'ok')
    } catch (err) {
      onToast('删除失败：' + (err as Error).message, 'err')
    }
  }

  const removeSelected = async () => {
    const ids = [...selected]
    if (!ids.length) return
    if (!window.confirm('删除选中的 ' + ids.length + ' 条解析记录？下载任务和文件不会受影响。')) return
    try {
      let list = entries
      for (const id of ids) list = await api.history.remove(id)
      setEntries(list)
      setSelected(new Set())
      onToast('已删除 ' + ids.length + ' 条解析记录', 'ok')
    } catch (err) {
      onToast('删除失败：' + (err as Error).message, 'err')
      reload()
    }
  }

  const allVisibleSelected = visible.length > 0 && visible.every((entry) => selected.has(entry.id))
  const toggleVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (allVisibleSelected) for (const entry of visible) next.delete(entry.id)
      else for (const entry of visible) next.add(entry.id)
      return next
    })
  }

  const clear = async () => {
    if (!window.confirm('清空全部解析记录？下载任务和文件不会受影响。')) return
    try {
      await api.history.clear()
      setEntries([])
      setSelected(new Set())
      onToast('解析记录已清空', 'ok')
    } catch (err) {
      onToast('清空失败：' + (err as Error).message, 'err')
    }
  }

  return (
    <div className="history-view">
      <div className="history-toolbar">
        <label className="history-search">
          <Icon name="search" size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索链接或页面标题" />
        </label>
        <span className="muted">共 {entries.length} 条</span>
        {selected.size ? <span className="muted">已选 {selected.size} 项</span> : null}
        {visible.length ? (
          <button className="btn btn-sm" onClick={toggleVisible}>
            <Icon name="check" size={14} /> {allVisibleSelected ? '取消本页' : '全选本页'}
          </button>
        ) : null}
        {selected.size ? (
          <button className="btn btn-sm btn-danger" onClick={() => void removeSelected()}>
            <Icon name="trash" size={14} /> 删除选中
          </button>
        ) : null}
        {entries.length ? (
          <button className="btn btn-sm" onClick={() => void clear()}>
            <Icon name="trash" size={14} /> 清空全部
          </button>
        ) : null}
      </div>

      {loading ? (
        <div className="empty-state"><p>读取解析记录…</p></div>
      ) : visible.length === 0 ? (
        <div className="empty-state">
          <Icon name="clock" size={28} />
          <h3>{entries.length ? '没有匹配的记录' : '还没有解析记录'}</h3>
          <p>{entries.length ? '换个关键词试试' : '每次解析完成后会自动保存到这里，可随时恢复结果或重新解析。'}</p>
        </div>
      ) : (
        <div className="history-list">
          {visible.map((entry) => {
            const results = entry.results
            const title = results.find((result) => result.pageTitle)?.pageTitle
            const warnings = results.reduce((sum, result) => sum + (result.warnings?.length ?? 0), 0)
            return (
              <div className={'panel history-item' + (selected.has(entry.id) ? ' selected' : '')} key={entry.id}>
                <button
                  className={'checkbox history-check' + (selected.has(entry.id) ? ' checked' : '')}
                  onClick={() =>
                    setSelected((prev) => {
                      const next = new Set(prev)
                      if (next.has(entry.id)) next.delete(entry.id)
                      else next.add(entry.id)
                      return next
                    })
                  }
                  aria-label="选择这条解析记录"
                >
                  {selected.has(entry.id) ? <Icon name="check" size={12} /> : null}
                </button>
                <div className="history-main">
                  <div className="history-head">
                    <span className="history-host">{hostOf(entry.urls[0] || results[0]?.url || '')}</span>
                    <span className="history-time">{timeText(entry.createdAt)}</span>
                    <span className="chip">{entry.itemCount} 个资源</span>
                    {warnings ? <span className="chip">{warnings} 条提示</span> : null}
                  </div>
                  {title ? <div className="history-title">{title}</div> : null}
                  <div className="history-urls">
                    {entry.urls.slice(0, 2).map((url) => (
                      <span key={url} title={url}>{url}</span>
                    ))}
                    {entry.urls.length > 2 ? <span>等 {entry.urls.length} 个链接</span> : null}
                  </div>
                </div>
                <div className="history-actions">
                  <button className="btn btn-sm btn-primary" onClick={() => onRestore(entry)}>
                    <Icon name="eye" size={14} /> 恢复结果
                  </button>
                  <button className="btn btn-sm" onClick={() => onReanalyze(entry)}>
                    <Icon name="refresh" size={14} /> 重新解析
                  </button>
                  <button className="icon-btn" title="删除这条记录" onClick={() => void remove(entry)}>
                    <Icon name="trash" size={15} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {pages > 1 ? (
        <div className="history-pager">
          <button className="btn btn-sm" disabled={current <= 0} onClick={() => setPage(current - 1)}>上一页</button>
          <span className="muted">{current + 1} / {pages}</span>
          <button className="btn btn-sm" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>下一页</button>
        </div>
      ) : null}
    </div>
  )
}
