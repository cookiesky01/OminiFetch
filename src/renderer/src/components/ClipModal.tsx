import { useEffect, useRef, useState } from 'react'
import type { ResourceItem } from '../../../shared/types'
import { formatClipHms, parseClipRange } from '../../../shared/clip'
import { Icon } from '../icons'

interface Props {
  item: ResourceItem
  onClose: () => void
  onConfirm: (start: number, end: number) => void
}

/** 片段下载输入弹窗：替代 window.prompt（Electron 不支持原生 prompt，点了没反应） */
export function ClipModal({ item, onClose, onConfirm }: Props) {
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    inputRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const parsed = parseClipRange(text)

  const submit = () => {
    const range = parseClipRange(text)
    if (!range) {
      setError('时间格式不对：请用 1:23-2:30 或 83-150（结束要晚于开始）')
      return
    }
    onConfirm(range.start, range.end)
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal clip-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="clip-modal-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-wrap">
            <h3 className="modal-title" id="clip-modal-title">只下载片段</h3>
            <div className="modal-sub" title={item.title}>{item.title}</div>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
            <Icon name="close" size={18} />
          </button>
        </header>
        <div className="modal-body">
          <div className="field">
            <div className="field-info">
              <div className="field-label">起止时间</div>
              <div className="field-hint">
                支持 1:23-2:30（分:秒）、1:02:03-1:05:00（时:分:秒）或 83-150（秒），只下载这一段时间的内容
              </div>
            </div>
            <div className="field-control">
              <input
                ref={inputRef}
                className="input"
                value={text}
                onChange={(event) => {
                  setText(event.target.value)
                  setError('')
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submit()
                  }
                }}
                placeholder="例如 1:23-2:30 或 83-150"
                spellCheck={false}
              />
            </div>
          </div>
          {error ? <div className="clip-error">{error}</div> : null}
          {parsed ? (
            <div className="field-hint">
              将下载 {formatClipHms(parsed.start)} – {formatClipHms(parsed.end)}（{Math.round(parsed.end - parsed.start)} 秒）
            </div>
          ) : null}
        </div>
        <footer className="modal-foot">
          <span className="modal-hint">仅 B 站 / YouTube 等站点解析资源支持片段下载</span>
          <div className="modal-actions">
            <button className="btn btn-sm" onClick={onClose}>取消</button>
            <button className="btn btn-primary btn-sm" onClick={submit}>
              <Icon name="download" size={14} /> 开始下载片段
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
