import { useEffect, useRef, useState } from 'react'
import type { MediaSessionInfo } from '../../../shared/types'
import { api } from '../api'
import { Icon } from '../icons'

interface Props {
  onClose: () => void
  onToast: (text: string, kind?: 'ok' | 'err' | 'info') => void
  onImport: (url: string) => void
}

export function NowPlayingModal({ onClose, onToast, onImport }: Props) {
  const [sessions, setSessions] = useState<MediaSessionInfo[] | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    void api.nowPlaying().then((list) => setSessions(list)).catch(() => setSessions([]))
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal now-playing-modal" onMouseDown={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div className="modal-title-wrap">
            <h3 className="modal-title">监测正在播放</h3>
            <div className="modal-sub">读取 Windows 媒体会话（SMTC），列出当前正在播放的软件与标题</div>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <Icon name="close" size={18} />
          </button>
        </header>
        <div className="modal-body now-playing-body">
          {sessions === null ? <div className="empty"><p>正在读取媒体会话…</p></div> : null}
          {sessions && sessions.length === 0 ? (
            <div className="empty">
              <div className="empty-icon"><Icon name="play" size={24} /></div>
              <h3>没有检测到正在播放的媒体</h3>
              <p>请先在 QQ 音乐、浏览器或微信视频号里开始播放，再点开监测。</p>
            </div>
          ) : null}
          {sessions?.map((session) => (
            <div className="now-playing-item" key={session.app + session.title}>
              <div className="now-playing-app">{session.app}</div>
              <div className="now-playing-title">{session.title || '未命名'}</div>
              <div className="now-playing-meta">
                {session.artist ? <span>{session.artist}</span> : null}
                <span>{session.status}</span>
              </div>
              {session.url ? (
                <div className="now-playing-url" title={session.url}>{session.url}</div>
              ) : (
                <div className="now-playing-url muted">该应用没有可读取的页面链接（可能是客户端内部播放）</div>
              )}
              <div className="now-playing-actions">
                {session.url ? (
                  <button className="btn btn-primary btn-sm" onClick={() => { onImport(session.url!); onClose() }}>
                    <Icon name="download" size={13} /> 导入并解析
                  </button>
                ) : null}
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(session.title)
                    onToast('标题已复制', 'ok')
                  }}
                >
                  <Icon name="copy" size={13} /> 复制标题
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => void api.openExternal('https://www.bing.com/search?q=' + encodeURIComponent(session.title))}
                >
                  <Icon name="search" size={13} /> 搜索标题
                </button>
              </div>
            </div>
          ))}
          <p className="now-playing-hint">
            说明：第三方 App（微信视频号、QQ 音乐等）的视频/音频地址通常被加密或只在播放器内部使用，无法直接读取。
            可以把标题复制出来搜索对应页面后粘贴解析，或使用「深度嗅探」并在页面中播放。
          </p>
        </div>
      </div>
    </div>
  )
}
