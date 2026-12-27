import { useEffect, useMemo, useRef, useState } from 'react'
import type { DownloadTask, Kind } from '../../../shared/types'
import { Icon } from '../icons'
import { ContextMenu, type MenuItem } from './ContextMenu'
import {
  formatBytes,
  formatSpeed,
  formatEta,
  statusClass,
  statusLabel,
  kindIcon,
  KIND_LABEL,
  KIND_ORDER
} from '../format'
import { useTasks } from '../taskStore'

type StatusFilter = 'all' | 'active' | 'queued' | 'paused' | 'completed' | 'failed'

interface Props {
  onPause: (id: string) => void
  onResume: (id: string) => void
  onCancel: (id: string) => void
  onStop: (id: string) => void
  onRemove: (id: string) => void
  onReveal: (task: DownloadTask) => void
  onOpenFile: (task: DownloadTask) => void
  onCopy: (text: string) => void
  onClearFinished: () => void
  onOpenFolder: () => void
  onPauseMany: (ids: string[]) => void
  onResumeMany: (ids: string[]) => void
  onCancelMany: (ids: string[]) => void
  onRemoveMany: (ids: string[]) => void
}

const SPEED_HISTORY_POINTS = 40

/** 轻量速度曲线：只画折线，不依赖图表库，任务卡里一眼能看出速度是否稳定 */
function SpeedSpark({ points }: { points: number[] }) {
  if (points.length < 2) return null
  const max = Math.max(...points, 1)
  const width = 84
  const height = 22
  const step = width / (points.length - 1)
  const path = points
    .map((value, index) => {
      const x = index * step
      const y = height - Math.max(1, (value / max) * (height - 3)) - 1
      return (index === 0 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1)
    })
    .join(' ')
  return (
    <svg className="speed-spark" viewBox={'0 0 ' + width + ' ' + height} width={width} height={height} aria-hidden="true">
      <path d={path + ' L ' + width + ' ' + height + ' L 0 ' + height + ' Z'} className="speed-spark-area" />
      <path d={path} className="speed-spark-line" />
    </svg>
  )
}

export function TasksView(props: Props) {
  const tasks = useTasks()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [kindFilter, setKindFilter] = useState<Kind | 'all'>('all')
  const [siteFilter, setSiteFilter] = useState<string | 'all'>('all')
  const [search, setSearch] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; task: DownloadTask } | null>(null)
  // 每秒采样一次在跑任务的速度，画成卡片里的迷你曲线（参考 Mister Download Manager 的速度感）
  const [speedHistory, setSpeedHistory] = useState<Record<string, number[]>>({})
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  useEffect(() => {
    const timer = setInterval(() => {
      setSpeedHistory((prev) => {
        const next: Record<string, number[]> = {}
        for (const task of tasksRef.current) {
          if (task.status !== 'downloading' && task.status !== 'merging') continue
          next[task.id] = (prev[task.id] ?? []).concat(Math.max(0, task.speed || 0)).slice(-SPEED_HISTORY_POINTS)
        }
        const prevIds = Object.keys(prev)
        const nextIds = Object.keys(next)
        // 必须比较实际速度值：只比长度时采样填满 40 点后曲线会永久冻结
        if (
          prevIds.length === nextIds.length &&
          nextIds.every((id) => {
            const before = prev[id]
            const after = next[id]
            if (!before || before.length !== after.length) return false
            for (let i = 0; i < after.length; i += 1) if (before[i] !== after[i]) return false
            return true
          })
        ) {
          return prev
        }
        return next
      })
    }, 1000)
    return () => clearInterval(timer)
  }, [])

  const menuItems = (task: DownloadTask): MenuItem[] => {
    const items: MenuItem[] = []
    if (task.status === 'completed') {
      items.push({ label: '打开文件', icon: 'file', onClick: () => props.onOpenFile(task) })
      items.push({ label: '打开所在文件夹', icon: 'folder', onClick: () => props.onReveal(task) })
      items.push({ label: '', separator: true, onClick: () => undefined })
    }
    items.push({ label: '复制下载链接', icon: 'link', onClick: () => props.onCopy(task.url) })
    items.push({ label: '复制文件名', icon: 'copy', onClick: () => props.onCopy(task.title + '.' + task.ext) })
    items.push({ label: '复制保存路径', icon: 'copy', onClick: () => props.onCopy(task.savePath) })
    items.push({ label: '', separator: true, onClick: () => undefined })

    if (task.status === 'downloading') {
      items.push({ label: task.live ? '暂停录制' : '暂停', icon: 'pause', onClick: () => props.onPause(task.id) })
    }
    if (task.live && (task.status === 'downloading' || task.status === 'paused')) {
      items.push({ label: '停止并保存', icon: 'stop', onClick: () => props.onStop(task.id) })
    }
    if (task.status === 'downloading' && !task.live) {
      items.push({ label: '取消', icon: 'stop', onClick: () => props.onCancel(task.id) })
    }
    if (['paused', 'failed', 'cancelled', 'queued'].includes(task.status)) {
      items.push({
        label: task.status === 'queued' ? '立即开始' : task.status === 'failed' ? '重试' : '继续',
        icon: 'play',
        onClick: () => props.onResume(task.id)
      })
    }
    if (task.status !== 'downloading' && task.status !== 'merging') {
      items.push({ label: '', separator: true, onClick: () => undefined })
      items.push({ label: '移除记录', icon: 'trash', danger: true, onClick: () => props.onRemove(task.id) })
    }
    return items
  }

  const totalSpeed = tasks.reduce((sum, t) => sum + (t.status === 'downloading' ? t.speed || 0 : 0), 0)
  const active = tasks.filter((t) => t.status === 'downloading' || t.status === 'merging').length
  const queued = tasks.filter((t) => t.status === 'queued').length
  const completed = tasks.filter((t) => t.status === 'completed').length
  const failed = tasks.filter((t) => t.status === 'failed').length
  const paused = tasks.filter((t) => t.status === 'paused').length

  // 分类：按资源类型、来源站点，只展示当前确实存在的分类
  const kindCounts = useMemo(() => {
    const map = new Map<Kind, number>()
    for (const task of tasks) map.set(task.kind, (map.get(task.kind) ?? 0) + 1)
    return KIND_ORDER.filter((kind) => (map.get(kind) ?? 0) > 0).map(
      (kind) => [kind, map.get(kind) ?? 0] as const
    )
  }, [tasks])

  const siteCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const task of tasks) {
      const site = (task.site || '').trim()
      if (!site) continue
      map.set(site, (map.get(site) ?? 0) + 1)
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
  }, [tasks])

  const hasFilter =
    statusFilter !== 'all' || kindFilter !== 'all' || siteFilter !== 'all' || search.trim() !== ''

  const filteredTasks = useMemo(() => {
    const query = search.trim().toLowerCase()
    return tasks.filter((task) => {
      if (statusFilter !== 'all') {
        if (statusFilter === 'active') {
          if (task.status !== 'downloading' && task.status !== 'merging') return false
        } else if (task.status !== statusFilter) {
          return false
        }
      }
      if (kindFilter !== 'all' && task.kind !== kindFilter) return false
      if (siteFilter !== 'all' && (task.site || '') !== siteFilter) return false
      if (!query) return true
      const haystack = [task.title, task.savePath, task.url, task.site, task.ext, statusLabel(task.status)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [tasks, statusFilter, kindFilter, siteFilter, search])

  const toggleFilter = (next: Exclude<StatusFilter, 'all'>) =>
    setStatusFilter((current) => (current === next ? 'all' : next))

  const clearFilters = () => {
    setStatusFilter('all')
    setKindFilter('all')
    setSiteFilter('all')
    setSearch('')
  }

  const ids = useMemo(() => filteredTasks.map((t) => t.id), [filteredTasks])
  const selectedIds = useMemo(() => [...selected].filter((id) => ids.includes(id)), [selected, ids])
  const allSelected = ids.length > 0 && selectedIds.length === ids.length

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(ids))

  const runMany = (action: (ids: string[]) => void) => {
    if (!selectedIds.length) return
    action(selectedIds)
    setSelected(new Set())
  }

  return (
    <div>
      <div className="stats-row">
        <div
          className={'stat-card clickable' + (statusFilter === 'active' ? ' active' : '')}
          onClick={() => toggleFilter('active')}
          title={statusFilter === 'active' ? '再次点击取消筛选' : '点击筛选进行中'}
        >
          <div className="stat-icon"><Icon name="download" size={18} /></div>
          <div>
            <div className="stat-value">{active}</div>
            <div className="stat-label">进行中</div>
          </div>
        </div>
        <div
          className={'stat-card clickable' + (statusFilter === 'queued' ? ' active' : '')}
          onClick={() => toggleFilter('queued')}
          title={statusFilter === 'queued' ? '再次点击取消筛选' : '点击筛选排队中'}
        >
          <div className="stat-icon"><Icon name="clock" size={18} /></div>
          <div>
            <div className="stat-value">{queued}</div>
            <div className="stat-label">排队中</div>
          </div>
        </div>
        <div
          className={'stat-card clickable' + (statusFilter === 'completed' ? ' active' : '')}
          onClick={() => toggleFilter('completed')}
          title={statusFilter === 'completed' ? '再次点击取消筛选' : '点击筛选已完成'}
        >
          <div className="stat-icon" style={{ color: 'var(--success)' }}><Icon name="check" size={18} /></div>
          <div>
            <div className="stat-value">{completed}</div>
            <div className="stat-label">已完成</div>
          </div>
        </div>
        <div
          className={'stat-card clickable' + (statusFilter === 'paused' ? ' active' : '')}
          onClick={() => toggleFilter('paused')}
          title={statusFilter === 'paused' ? '再次点击取消筛选' : '点击筛选已暂停'}
        >
          <div className="stat-icon" style={{ color: 'var(--warning)' }}><Icon name="pause" size={18} /></div>
          <div>
            <div className="stat-value">{paused}</div>
            <div className="stat-label">已暂停</div>
          </div>
        </div>
        <div
          className={'stat-card clickable' + (statusFilter === 'failed' ? ' active' : '')}
          onClick={() => toggleFilter('failed')}
          title={statusFilter === 'failed' ? '再次点击取消筛选' : '点击筛选失败'}
        >
          <div className="stat-icon" style={{ color: 'var(--danger)' }}><Icon name="close" size={18} /></div>
          <div>
            <div className="stat-value">{failed}</div>
            <div className="stat-label">失败</div>
          </div>
        </div>
      </div>

      {tasks.length ? (
        <div className="task-toolbar">
          <div className="task-search">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索标题、文件名、站点或链接…"
              spellCheck={false}
            />
            {search ? (
              <button className="icon-btn" title="清空搜索" onClick={() => setSearch('')}>
                <Icon name="close" size={13} />
              </button>
            ) : null}
          </div>

          <div className="task-chips" role="group" aria-label="按类型筛选">
            <button className={'chip' + (kindFilter === 'all' ? ' active' : '')} onClick={() => setKindFilter('all')}>
              全部类型
            </button>
            {kindCounts.map(([kind, count]) => (
              <button
                key={kind}
                className={'chip' + (kindFilter === kind ? ' active' : '')}
                onClick={() => setKindFilter(kindFilter === kind ? 'all' : kind)}
                title={'只看' + KIND_LABEL[kind]}
              >
                <Icon name={kindIcon(kind)} size={13} /> {KIND_LABEL[kind]}
                <span className="chip-count">{count}</span>
              </button>
            ))}
          </div>

          {siteCounts.length > 1 ? (
            <div className="task-chips" role="group" aria-label="按来源筛选">
              <button className={'chip' + (siteFilter === 'all' ? ' active' : '')} onClick={() => setSiteFilter('all')}>
                全部来源
              </button>
              {siteCounts.map(([site, count]) => (
                <button
                  key={site}
                  className={'chip' + (siteFilter === site ? ' active' : '')}
                  onClick={() => setSiteFilter(siteFilter === site ? 'all' : site)}
                  title={site}
                >
                  {site}
                  <span className="chip-count">{count}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="task-bulk">
            <button
              className="btn btn-sm"
              disabled={!tasks.some((task) => task.status === 'downloading' || task.status === 'queued')}
              onClick={() => {
                tasks
                  .filter((task) => task.status === 'downloading' || task.status === 'queued')
                  .forEach((task) => props.onPause(task.id))
              }}
            >
              <Icon name="pause" size={13} /> 全部暂停
            </button>
            <button
              className="btn btn-sm"
              disabled={!tasks.some((task) => ['queued', 'paused', 'failed', 'cancelled'].includes(task.status))}
              onClick={() => {
                tasks
                  .filter((task) => ['queued', 'paused', 'failed', 'cancelled'].includes(task.status))
                  .forEach((task) => props.onResume(task.id))
              }}
            >
              <Icon name="play" size={13} /> 全部继续
            </button>
          </div>
        </div>
      ) : null}

      <div className="result-head">
        <div className="result-title">
          <Icon name="list" size={17} /> 下载队列
          <span className="count">
            {hasFilter ? filteredTasks.length + ' / ' + tasks.length : tasks.length}
          </span>
          {totalSpeed > 0 ? (
            <span className="total-speed" title="所有进行中任务的合计速度">
              <Icon name="download" size={12} /> {formatSpeed(totalSpeed)}
            </span>
          ) : null}
          <button className="btn btn-ghost btn-sm" onClick={toggleAll} disabled={!ids.length}>
            <span className={'checkbox small' + (allSelected ? ' checked' : '')} style={{ pointerEvents: 'none' }}>
              {allSelected ? <Icon name="check" size={11} /> : null}
            </span>
            {allSelected ? '取消全选' : '全选'}
          </button>
          {hasFilter ? (
            <button className="btn btn-ghost btn-sm" onClick={clearFilters}>
              <Icon name="close" size={13} /> 清空筛选
            </button>
          ) : null}
        </div>
        <div className="toolbar">
          <button className="btn btn-sm" onClick={props.onOpenFolder}>
            <Icon name="folder" size={14} /> 打开下载目录
          </button>
          <button className="btn btn-sm" onClick={props.onClearFinished} disabled={!completed && !failed}>
            <Icon name="trash" size={14} /> 清除已完成
          </button>
        </div>
      </div>

      {filteredTasks.length ? (
        <div className="task-list">
          {filteredTasks.map((task) => {
            const indeterminate = (task.status === 'downloading' || task.status === 'merging') && !task.totalBytes
            const barClass =
              'progress-bar' +
              (task.status === 'completed' ? ' done' : '') +
              (task.status === 'paused' ? ' paused' : '') +
              (task.status === 'failed' ? ' failed' : '') +
              (indeterminate ? ' indeterminate' : '')
            return (
              <div
                className={'task-row' + (selected.has(task.id) ? ' selected' : '')}
                key={task.id}
                onContextMenu={(event) => {
                  event.preventDefault()
                  // 右键只弹菜单，不动勾选，避免同时冒出底部批量操作条
                  setMenu({ x: event.clientX, y: event.clientY, task })
                }}
              >
                <button
                  className={'checkbox task-check' + (selected.has(task.id) ? ' checked' : '')}
                  onClick={() => toggle(task.id)}
                  title="选择任务"
                >
                  {selected.has(task.id) ? <Icon name="check" size={12} /> : null}
                </button>
                <div className="task-icon">
                  <Icon name={kindIcon(task.kind)} size={18} />
                </div>
                <div className="task-main">
                  <div className="task-title-row">
                    <span className="task-title" title={task.title}>{task.title}</span>
                    {task.live ? <span className="live-task-tag">直播</span> : null}
                    {task.site ? <span className="task-site">{task.site}</span> : null}
                    <span className={statusClass(task.status)}>{statusLabel(task.status)}</span>
                  </div>
                  <div className="progress">
                    <div
                      className={barClass}
                      style={{ width: indeterminate ? '35%' : Math.round((task.progress ?? 0) * 100) + '%' }}
                    />
                  </div>
                  <div className="task-sub">
                    <span>{task.stage ?? ''}</span>
                    <span>
                      {formatBytes(task.receivedBytes)} / {task.totalBytes ? formatBytes(task.totalBytes) : '未知'}
                    </span>
                    {task.speed > 0 ? (
                      <>
                        <span className="task-speed">{formatSpeed(task.speed)}</span>
                        <SpeedSpark points={speedHistory[task.id] ?? []} />
                      </>
                    ) : null}
                    {task.eta > 0 ? <span>剩余 {formatEta(task.eta)}</span> : null}
                    {task.error ? <span style={{ color: 'var(--danger)' }}>{task.error}</span> : null}
                  </div>
                </div>
                <div className="task-actions">
                  {task.status === 'downloading' ? (
                    <button className="icon-btn" title={task.live ? '暂停并保存' : '暂停'} onClick={() => props.onPause(task.id)}>
                      <Icon name="pause" size={16} />
                    </button>
                  ) : null}
                  {task.status === 'downloading' && task.live ? (
                    <button className="icon-btn" title="停止并保存" onClick={() => props.onStop(task.id)}>
                      <Icon name="stop" size={16} />
                    </button>
                  ) : null}
                  {task.status === 'downloading' && !task.live ? (
                    <button className="icon-btn" title="取消" onClick={() => props.onCancel(task.id)}>
                      <Icon name="stop" size={16} />
                    </button>
                  ) : null}
                  {task.status === 'merging' ? (
                    <span className="task-busy" title="正在停止并保存">保存中…</span>
                  ) : null}
                  {task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'queued' ? (
                    <button className="icon-btn" title={task.status === 'queued' ? '立即开始' : '继续'} onClick={() => props.onResume(task.id)}>
                      <Icon name="play" size={16} />
                    </button>
                  ) : null}
                  {task.status === 'paused' && task.live ? (
                    <button className="icon-btn" title="停止并保存" onClick={() => props.onStop(task.id)}>
                      <Icon name="stop" size={16} />
                    </button>
                  ) : null}
                  {task.status === 'completed' ? (
                    <button className="icon-btn" title="打开所在文件夹" onClick={() => props.onReveal(task)}>
                      <Icon name="folder" size={16} />
                    </button>
                  ) : null}
                  {task.status !== 'downloading' && task.status !== 'merging' ? (
                    <button className="icon-btn" title="移除记录" onClick={() => props.onRemove(task.id)}>
                      <Icon name="trash" size={16} />
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <div className="empty">
          <div className="empty-icon"><Icon name="layers" size={28} /></div>
          <h3>{tasks.length ? '没有符合筛选的任务' : '下载队列是空的'}</h3>
          <p>
            {tasks.length
              ? '试试更换类型 / 来源筛选，或清空搜索关键词。'
              : '在「解析下载」中选择资源并点击下载，任务会出现在这里，支持并发、暂停与断点续传。'}
          </p>
          {tasks.length && hasFilter ? (
            <button className="btn btn-sm" style={{ marginTop: 12 }} onClick={clearFilters}>
              <Icon name="refresh" size={14} /> 清空筛选
            </button>
          ) : null}
        </div>
      )}

      {menu ? (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.task)} onClose={() => setMenu(null)} />
      ) : null}

      {selectedIds.length > 0 ? (
        <div className="selection-dock">
          <div className="grow">
            已选择 <b>{selectedIds.length}</b> 个任务
          </div>
          <button className="btn btn-sm" onClick={() => setSelected(new Set())}>清空选择</button>
          <button className="btn btn-sm" onClick={() => runMany(props.onPauseMany)}>
            <Icon name="pause" size={14} /> 暂停
          </button>
          <button className="btn btn-sm" onClick={() => runMany(props.onResumeMany)}>
            <Icon name="play" size={14} /> 继续
          </button>
          <button className="btn btn-sm" onClick={() => runMany(props.onCancelMany)}>
            <Icon name="stop" size={14} /> 取消
          </button>
          <button className="btn btn-sm" onClick={() => runMany(props.onRemoveMany)}>
            <Icon name="trash" size={14} /> 删除
          </button>
        </div>
      ) : null}
    </div>
  )
}
