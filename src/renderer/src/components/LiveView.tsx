import { useEffect, useMemo, useState } from 'react'
import type { DownloadTask, LiveRoom } from '../../../shared/types'
import { api } from '../api'
import { Icon } from '../icons'

interface Props {
  onToast: (text: string, kind?: 'ok' | 'err' | 'info') => void
}

const PLATFORM_NAME: Record<LiveRoom['platform'], string> = {
  douyin: '抖音',
  bilibili: 'B站',
  xiaohongshu: '小红书',
  douyu: '斗鱼',
  kuaishou: '快手'
}

export function LiveView({ onToast }: Props) {
  const [rooms, setRooms] = useState<LiveRoom[]>([])
  const [tasks, setTasks] = useState<DownloadTask[]>([])
  const [platform, setPlatform] = useState<LiveRoom['platform']>('douyin')
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchProgress, setBatchProgress] = useState<{ index: number; total: number } | null>(null)
  const [search, setSearch] = useState('')
  const [liveFilter, setLiveFilter] = useState<'all' | 'live' | 'offline' | 'recording'>('all')
  const [platformFilter, setPlatformFilter] = useState<LiveRoom['platform'] | 'all'>('all')

  useEffect(() => {
    void api.liveRooms().then(setRooms)
    void api.tasks().then(setTasks)
    const offUpdate = api.onLiveUpdate(setRooms)
    const offTask = api.onTaskUpdate((task) =>
      setTasks((prev) => {
        const index = prev.findIndex((item) => item.id === task.id)
        if (index < 0) return [task, ...prev]
        const next = [...prev]
        next[index] = task
        return next
      })
    )
    const offTaskRemove = api.onTaskRemove((id) => setTasks((prev) => prev.filter((item) => item.id !== id)))
    const offAuto = api.onLiveAuto((payload) => {
      if (payload.error) onToast('自动录制失败：' + payload.error, 'err')
      else onToast('检测到「' + (payload.room.title || payload.room.roomId) + '」开播，已自动加入下载', 'ok')
    })
    return () => {
      offUpdate()
      offAuto()
      offTask()
      offTaskRemove()
    }
  }, [])

  const friendly = (err: unknown): string =>
    String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '')

  const add = async () => {
    if (!input.trim() || busy) return
    setBusy(true)
    try {
      const next = await api.addLiveRoom(platform, input.trim())
      setRooms(next)
      setInput('')
      onToast('已加入直播监控', 'ok')
    } catch (err) {
      onToast(friendly(err), 'err')
    } finally {
      setBusy(false)
    }
  }

  /** 单个直播间开始录制：解析直播流并建任务，供「开始录制」与「全部录制」复用，自身不弹提示 */
  const recordRoom = async (room: LiveRoom): Promise<{ ok: true } | { ok: false; reason: 'exists' }> => {
    const results = await api.analyze([room.url], { deepSniff: true, useYtdlp: true, liveQuality: room.quality })
    const item = (results[0]?.items ?? []).find((entry) => entry.live)
    if (!item) throw new Error('没有拿到直播流，请确认主播已开播')
    const created = await api.download.add([{ ...item, liveRoomId: room.id, format: room.format || 'mp4' }])
    return created.length ? { ok: true } : { ok: false, reason: 'exists' }
  }

  const startRecord = async (room: LiveRoom) => {
    if (room.platform === 'kuaishou') {
      onToast('快手直播当前仅支持开播监测，暂不提供录制下载', 'info')
      return
    }
    setBusy(true)
    try {
      const outcome = await recordRoom(room)
      if (!outcome.ok) {
        onToast('该直播已有录制任务，请到「下载任务」中继续或停止', 'info')
        return
      }
      onToast('已加入下载队列，正在录制', 'ok')
    } catch (err) {
      onToast(friendly(err), 'err')
    } finally {
      setBusy(false)
    }
  }

  const taskFor = (room: LiveRoom): DownloadTask | undefined =>
    tasks.find(
      (task) =>
        task.liveRoomId === room.id &&
        ['downloading', 'paused', 'merging', 'queued'].includes(task.status)
    )

  const platformCounts = useMemo(() => {
    const map = new Map<LiveRoom['platform'], number>()
    for (const room of rooms) map.set(room.platform, (map.get(room.platform) ?? 0) + 1)
    return [...map.entries()]
  }, [rooms])

  const filteredRooms = useMemo(() => {
    const query = search.trim().toLowerCase()
    return rooms.filter((room) => {
      if (liveFilter === 'live' && !room.live) return false
      if (liveFilter === 'offline' && room.live) return false
      if (liveFilter === 'recording' && !taskFor(room)) return false
      if (platformFilter !== 'all' && room.platform !== platformFilter) return false
      if (!query) return true
      const haystack = [room.title, room.roomId, room.url, PLATFORM_NAME[room.platform]]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [rooms, tasks, search, liveFilter, platformFilter])

  const hasRoomFilter =
    search.trim() !== '' || liveFilter !== 'all' || platformFilter !== 'all'

  /** 一键批量录制：对当前筛选结果里正在直播、且没有录制任务的房间依次开录 */
  const batchRecord = async () => {
    if (batchBusy) return
    const targets = filteredRooms.filter(
      (room) =>
        room.live &&
        room.platform !== 'kuaishou' &&
        !taskFor(room)
    )
    if (!targets.length) {
      onToast('当前没有可录制的直播（已录制的或未开播的不在批量范围内）', 'info')
      return
    }
    setBatchBusy(true)
    setBatchProgress({ index: 1, total: targets.length })
    let started = 0
    let existing = 0
    const failures: string[] = []
    try {
      for (let i = 0; i < targets.length; i++) {
        setBatchProgress({ index: i + 1, total: targets.length })
        const room = targets[i]
        try {
          const outcome = await recordRoom(room)
          if (outcome.ok) started++
          else existing++
        } catch (err) {
          // 单个房间失败不中断批量，汇总时只展示第一条失败原因
          failures.push(friendly(err))
        }
      }
    } finally {
      setBatchBusy(false)
      setBatchProgress(null)
    }
    const parts: string[] = []
    if (started) parts.push('已开始录制 ' + started + ' 个直播间')
    if (existing) parts.push(existing + ' 个已有录制任务')
    if (failures.length) parts.push(failures.length + ' 个失败：' + failures[0])
    onToast(parts.length ? parts.join('，') : '批量录制已结束', failures.length && !started ? 'err' : 'ok')
  }

  const check = async (id: string) => {
    setBusy(true)
    try {
      setRooms(await api.checkLiveRoom(id))
    } catch (err) {
      onToast((err as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="live-view">
      <div className="panel live-add-panel">
        <div className="panel-head">
          <h2 className="panel-title"><Icon name="play" /> 添加直播监控</h2>
        </div>
        <div className="live-add-row">
          <select className="select" value={platform} onChange={(e) => setPlatform(e.target.value as LiveRoom['platform'])}>
            <option value="douyin">抖音直播</option>
            <option value="bilibili">B 站直播</option>
            <option value="xiaohongshu">小红书直播</option>
            <option value="douyu">斗鱼直播</option>
            <option value="kuaishou">快手直播</option>
          </select>
          <input
            className="input"
            value={input}
            onChange={(e) => {
              const value = e.target.value
              setInput(value)
              if (/bilibili\.com/i.test(value)) setPlatform('bilibili')
              else if (/douyin\.com|iesdouyin\.com/i.test(value)) setPlatform('douyin')
              else if (/douyu\.com/i.test(value)) setPlatform('douyu')
              else if (/xiaohongshu\.com|xhslink\.com/i.test(value)) setPlatform('xiaohongshu')
              else if (/kuaishou\.com/i.test(value)) setPlatform('kuaishou')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void add()
            }}
            placeholder={
              platform === 'douyin'
                ? '直播间号或 https://live.douyin.com/…'
                : platform === 'bilibili'
                  ? '直播间号或 https://live.bilibili.com/…'
                  : platform === 'douyu'
                    ? '房间号或 https://www.douyu.com/…'
                    : platform === 'kuaishou'
                      ? '主页号或 https://live.kuaishou.com/u/…'
                      : '直播间链接或 ID'
            }
          />
          <button className="btn btn-primary" disabled={busy || !input.trim()} onClick={() => void add()}>
            <Icon name="plus" /> 添加
          </button>
        </div>
      </div>

      {rooms.length ? (
        <div className="task-toolbar live-toolbar">
          <div className="task-search">
            <Icon name="search" size={15} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索房间标题、房间号或平台…"
              spellCheck={false}
            />
            {search ? (
              <button className="icon-btn" title="清空搜索" onClick={() => setSearch('')}>
                <Icon name="close" size={13} />
              </button>
            ) : null}
          </div>

          <div className="task-chips" role="group" aria-label="按状态筛选">
            <button className={'chip' + (liveFilter === 'all' ? ' active' : '')} onClick={() => setLiveFilter('all')}>
              全部 {rooms.length}
            </button>
            <button className={'chip' + (liveFilter === 'live' ? ' active' : '')} onClick={() => setLiveFilter(liveFilter === 'live' ? 'all' : 'live')}>
              直播中 <span className="chip-count">{rooms.filter((r) => r.live).length}</span>
            </button>
            <button className={'chip' + (liveFilter === 'offline' ? ' active' : '')} onClick={() => setLiveFilter(liveFilter === 'offline' ? 'all' : 'offline')}>
              未开播 <span className="chip-count">{rooms.filter((r) => !r.live).length}</span>
            </button>
            <button className={'chip' + (liveFilter === 'recording' ? ' active' : '')} onClick={() => setLiveFilter(liveFilter === 'recording' ? 'all' : 'recording')}>
              录制中 <span className="chip-count">{rooms.filter((r) => Boolean(taskFor(r))).length}</span>
            </button>
          </div>

          {platformCounts.length > 1 ? (
            <div className="task-chips" role="group" aria-label="按平台筛选">
              <button className={'chip' + (platformFilter === 'all' ? ' active' : '')} onClick={() => setPlatformFilter('all')}>
                全部平台
              </button>
              {platformCounts.map(([key, count]) => (
                <button
                  key={key}
                  className={'chip' + (platformFilter === key ? ' active' : '')}
                  onClick={() => setPlatformFilter(platformFilter === key ? 'all' : key)}
                >
                  {PLATFORM_NAME[key]} <span className="chip-count">{count}</span>
                </button>
              ))}
            </div>
          ) : null}

          <button
            className="btn btn-sm"
            title="按当前筛选结果，为所有正在直播且没有录制任务的房间开始录制"
            onClick={() => void batchRecord()}
            disabled={batchBusy || busy}
          >
            <Icon name="download" size={14} /> {batchBusy && batchProgress ? '录制中 ' + batchProgress.index + '/' + batchProgress.total : '全部录制'}
          </button>
        </div>
      ) : null}

      <div className="live-grid">
        {filteredRooms.map((room) => (
          <div className="panel live-card" key={room.id}>
            <div className="live-card-head">
              <span className={'live-badge' + (room.live ? ' on' : '')}>
                <span className="live-dot" />
                {room.live ? '直播中' : '未开播'}
              </span>
              <span className="platform-tag">{PLATFORM_NAME[room.platform]}</span>
              <span className="live-head-actions">
                <button className="icon-btn" title="打开直播间" aria-label="打开直播间" onClick={() => void api.openExternal(room.url)}>
                  <Icon name="external" />
                </button>
                <button
                  className="icon-btn"
                  title="移除监控"
                  aria-label="移除监控"
                  onClick={() => {
                    if (taskFor(room) && !window.confirm('该直播间正在录制，移除监控会同时停止当前录制并保存，确定移除吗？')) return
                    void api.removeLiveRoom(room.id).then(setRooms)
                  }}
                >
                  <Icon name="trash" />
                </button>
              </span>
            </div>
            <div className="live-title">
              {room.title ||
                ((room.platform === 'douyin'
                  ? '抖音直播'
                  : room.platform === 'douyu'
                    ? '斗鱼直播'
                    : room.platform === 'kuaishou'
                      ? '快手直播'
                      : room.platform === 'xiaohongshu'
                        ? '小红书直播'
                        : 'B站直播') +
                  ' ' +
                  room.roomId)}
            </div>
            <div className="live-meta">
              房间号 {room.roomId}
              {(() => {
                const task = taskFor(room)
                if (!task) return room.lastError ? ' · ' + room.lastError : ''
                const label =
                  task.status === 'paused'
                    ? '已暂停'
                    : task.status === 'merging'
                      ? '正在保存'
                      : task.status === 'queued'
                        ? '排队中'
                        : '录制中'
                return ' · ' + label
              })()}
            </div>
            {room.platform === 'kuaishou' ? (
              <div className="live-note">快手直播当前仅支持开播监测，暂不提供录制下载</div>
            ) : (
            <div className="live-settings">
              <label className="live-setting">
                <span>保存格式</span>
                <select
                  className="select"
                  value={room.format || 'mp4'}
                  disabled={Boolean(taskFor(room))}
                  onChange={(e) => void api.setLiveRoomFormat(room.id, e.target.value).then(setRooms)}
                >
                  <option value="mp4">MP4</option>
                  <option value="mkv">MKV</option>
                  <option value="flv">FLV（原画）</option>
                </select>
              </label>
              <label className="live-setting">
                <span>分辨率</span>
                <select
                  className="select"
                  value={room.quality || ''}
                  disabled={Boolean(taskFor(room))}
                  onChange={(e) => void api.setLiveRoomQuality(room.id, e.target.value).then(setRooms)}
                >
                  <option value="">默认/最高</option>
                  {(room.qualities ?? []).map((quality) => (
                    <option key={quality.id} value={quality.id}>
                      {quality.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            )}
            <div className="live-actions">
              {room.platform !== 'kuaishou' ? (
              <label className="switch-row" title="开播后自动开始录制（检查间隔见设置）">
                <input
                  type="checkbox"
                  checked={room.autoDownload}
                  onChange={(e) => void api.toggleLiveRoom(room.id, e.target.checked).then(setRooms)}
                />
                <span>自动录制</span>
              </label>
              ) : null}
              {taskFor(room) ? null : (
                <button className="btn btn-sm" onClick={() => void check(room.id)} disabled={busy}>
                  立即检查
                </button>
              )}
              {room.platform !== 'kuaishou' ? (() => {
                const task = taskFor(room)
                if (!task) {
                  return (
                    <button className="btn btn-primary btn-sm" onClick={() => void startRecord(room)} disabled={busy || batchBusy}>
                      开始录制
                    </button>
                  )
                }
                return (
                  <>
                    {task.status === 'downloading' ? (
                      <button className="btn btn-sm" onClick={() => void api.download.pause(task.id)}>
                        暂停
                      </button>
                    ) : null}
                    {task.status === 'paused' ? (
                      <button className="btn btn-primary btn-sm" onClick={() => void api.download.resume(task.id)}>
                        继续
                      </button>
                    ) : null}
                    {task.status === 'queued' ? (
                      <button className="btn btn-sm" onClick={() => void api.download.cancel(task.id)}>
                        取消录制
                      </button>
                    ) : null}
                    {task.status === 'merging' ? (
                      <button className="btn btn-sm" disabled>
                        正在保存…
                      </button>
                    ) : task.status !== 'queued' ? (
                      <button className="btn btn-sm" onClick={() => void api.download.stop(task.id)}>
                        停止并保存
                      </button>
                    ) : null}
                  </>
                )
              })() : null}
            </div>
          </div>
        ))}
        {!filteredRooms.length ? (
          <div className="empty-state panel">
            <Icon name="play" size={28} />
            <div>{rooms.length ? '没有符合筛选的直播间' : '还没有监控的直播间'}</div>
            <div className="muted">
              {rooms.length ? '试试更换状态或平台筛选，或清空搜索关键词。' : '添加房间号后，开播会自动录制到下载目录。'}
            </div>
            {rooms.length && hasRoomFilter ? (
              <button
                className="btn btn-sm"
                style={{ marginTop: 12 }}
                onClick={() => {
                  setSearch('')
                  setLiveFilter('all')
                  setPlatformFilter('all')
                }}
              >
                <Icon name="refresh" size={14} /> 清空筛选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
