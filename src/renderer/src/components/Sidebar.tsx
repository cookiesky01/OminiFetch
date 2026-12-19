import { useEffect, useState } from 'react'
import type { DownloadTask, Kind, Settings } from '../../../shared/types'
import { Icon } from '../icons'
import { KIND_LABEL, KIND_ORDER, kindIcon, prettyVersion } from '../format'

export type View = 'analyze' | 'history' | 'tasks' | 'live' | 'convert' | 'settings'

interface Props {
  view: View
  onView: (view: View) => void
  counts: Record<Kind, number>
  total: number
  activeTasks: number
  activeKind: Kind | 'all'
  onKind: (kind: Kind | 'all') => void
  settings: Settings | null
  version: string
  onTheme: (theme: Settings['theme']) => void
  onSearch: () => void
  recent: DownloadTask[]
  onReveal: (path: string) => void
}

export function Sidebar({ view, onView, counts, total, activeTasks, activeKind, onKind, settings, version, onTheme, onSearch, recent, onReveal }: Props) {
  const theme = settings?.theme ?? 'system'
  // 资源分类条目多，默认在解析出结果后展开；空闲时收起，侧栏只保留主导航
  const [catsOpen, setCatsOpen] = useState(total > 0)
  useEffect(() => {
    if (total > 0) setCatsOpen(true)
  }, [total > 0])
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="logo">
          <img className="logo-img" src="./icon.png" alt="OmniFetch" />
        </div>
        <div>
          <div className="brand-title">OmniFetch</div>
          <div className="brand-sub">多元下载器</div>
        </div>
      </div>

      {settings?.nickname || settings?.avatar ? (
        <div className="sidebar-profile" title="头像与称呼只保存在本机">
          <span className="avatar-preview">
            {settings.avatar ? <img src={settings.avatar} alt="头像" /> : <span className="avatar-letter">{(settings.nickname || '本').slice(0, 1)}</span>}
          </span>
          <div className="sidebar-profile-info">
            <div className="sidebar-profile-name">{settings.nickname || '本地用户'}</div>
            <div className="sidebar-profile-sub">本地资料</div>
          </div>
        </div>
      ) : null}

      <div className="sidebar-scroll">
      <div className="nav-group">
        <div className="nav-label">工作台</div>
        <button className={'nav-item' + (view === 'analyze' ? ' active' : '')} onClick={() => onView('analyze')}>
          <span className="nav-icon"><Icon name="globe" /></span>
          <span className="nav-text">解析下载</span>
        </button>
        <button className={'nav-item' + (view === 'history' ? ' active' : '')} onClick={() => onView('history')}>
          <span className="nav-icon"><Icon name="clock" /></span>
          <span className="nav-text">解析记录</span>
        </button>
        <button className="nav-item" onClick={onSearch}>
          <span className="nav-icon"><Icon name="search" /></span>
          <span className="nav-text">搜索</span>
          <span className="nav-kbd">{settings?.searchShortcut || 'Ctrl+K'}</span>
        </button>
        <button className={'nav-item' + (view === 'tasks' ? ' active' : '')} onClick={() => onView('tasks')}>
          <span className="nav-icon"><Icon name="layers" /></span>
          <span className="nav-text">下载任务</span>
          {activeTasks > 0 ? <span className="nav-count">{activeTasks}</span> : null}
        </button>
        <button className={'nav-item' + (view === 'live' ? ' active' : '')} onClick={() => onView('live')}>
          <span className="nav-icon"><Icon name="play" /></span>
          <span className="nav-text">直播录制</span>
        </button>
        <button className={'nav-item' + (view === 'convert' ? ' active' : '')} onClick={() => onView('convert')}>
          <span className="nav-icon"><Icon name="refresh" /></span>
          <span className="nav-text">格式转换</span>
        </button>
        <button className={'nav-item' + (view === 'settings' ? ' active' : '')} onClick={() => onView('settings')}>
          <span className="nav-icon"><Icon name="settings" /></span>
          <span className="nav-text">设置</span>
        </button>
      </div>

      <div className="nav-group">
        <button className="nav-label nav-label-btn" onClick={() => setCatsOpen((value) => !value)}>
          <span>资源分类{total > 0 ? ' · ' + total : ''}</span>
          <Icon name="chevron" size={13} className={catsOpen ? 'rot-180' : ''} />
        </button>
        {total === 0 ? <div className="nav-empty">解析后在这里按类型筛选</div> : null}
        {catsOpen && total > 0 ? (
          <>
            <button
              className={'nav-item nav-item-sub' + (view === 'analyze' && activeKind === 'all' ? ' sub-active' : '')}
              onClick={() => {
                onKind('all')
                onView('analyze')
              }}
            >
              <span className="nav-icon"><Icon name="layers" /></span>
              <span className="nav-text">全部资源</span>
              <span className="nav-count">{total}</span>
            </button>
            {KIND_ORDER.map((kind) => (
              <button
                key={kind}
                className={'nav-item nav-item-sub' + (view === 'analyze' && activeKind === kind ? ' sub-active' : '')}
                onClick={() => {
                  onKind(kind)
                  onView('analyze')
                }}
                title={'在解析结果中筛选 ' + KIND_LABEL[kind]}
              >
                <span className="nav-icon"><Icon name={kindIcon(kind)} /></span>
                <span className="nav-text">{KIND_LABEL[kind]}</span>
                {counts[kind] ? <span className="nav-count">{counts[kind]}</span> : null}
              </button>
            ))}
          </>
        ) : null}
      </div>

      </div>

      {recent.length ? (
        <div className="nav-group recent-group">
          <div className="nav-label">最近下载</div>
          {recent.map((task) => (
            <button
              key={task.id}
              className="nav-item nav-item-sub recent-item"
              title={task.savePath || task.title}
              onClick={() => task.savePath && onReveal(task.savePath)}
            >
              <span className="nav-icon"><Icon name="folder" /></span>
              <span className="nav-text">{task.title}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="sidebar-footer">
        <div className="theme-switch" role="group" aria-label="主题切换">
          <button className={'theme-btn' + (theme === 'light' ? ' active' : '')} onClick={() => onTheme('light')} title="亮色主题">
            <Icon name="sun" size={14} /> 亮
          </button>
          <button className={'theme-btn' + (theme === 'dark' ? ' active' : '')} onClick={() => onTheme('dark')} title="暗色主题">
            <Icon name="moon" size={14} /> 暗
          </button>
          <button className={'theme-btn' + (theme === 'system' ? ' active' : '')} onClick={() => onTheme('system')} title="跟随系统">
            <Icon name="monitor" size={14} /> 自动
          </button>
        </div>
        <div className="sidebar-meta">
          <span className="meta-version">v{prettyVersion(version)} · GPL-3.0 License</span>
          <span className="meta-local">本地运行 · 数据不出设备</span>
        </div>
      </div>
    </aside>
  )
}
