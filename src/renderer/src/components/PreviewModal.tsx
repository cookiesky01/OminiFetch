import { useEffect, useMemo, useRef, useState } from 'react'
import Hls from 'hls.js'
import hljs from 'highlight.js/lib/core'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import cssLang from 'highlight.js/lib/languages/css'
import xmlLang from 'highlight.js/lib/languages/xml'
import jsonLang from 'highlight.js/lib/languages/json'
import markdownLang from 'highlight.js/lib/languages/markdown'
import bashLang from 'highlight.js/lib/languages/bash'
import plaintextLang from 'highlight.js/lib/languages/plaintext'
import type { PreviewInfo } from '../../../shared/types'
import { Icon } from '../icons'
import { api } from '../api'

hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('css', cssLang)
hljs.registerLanguage('xml', xmlLang)
hljs.registerLanguage('json', jsonLang)
hljs.registerLanguage('markdown', markdownLang)
hljs.registerLanguage('bash', bashLang)
hljs.registerLanguage('plaintext', plaintextLang)

const LANG: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  css: 'css',
  scss: 'css',
  less: 'css',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  vue: 'xml',
  svelte: 'xml',
  json: 'json',
  map: 'json',
  md: 'markdown',
  markdown: 'markdown',
  sh: 'bash'
}

export interface WatermarkRegion {
  x: number
  y: number
  w: number
  h: number
}

interface Props {
  info: PreviewInfo
  onClose: () => void
  onDownload: (watermark?: WatermarkRegion) => void
}

export function PreviewModal({ info, onClose, onDownload }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [wmMode, setWmMode] = useState(false)
  const [region, setRegion] = useState({ x: 72, y: 82, w: 24, h: 12 })

  useEffect(() => {
    const video = videoRef.current
    if (!video || !info.src || info.type !== 'hls') return
    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true, lowLatencyMode: false })
      hls.loadSource(info.src)
      hls.attachMedia(video)
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) console.warn('[preview] hls fatal error', data.type)
      })
      return () => hls.destroy()
    }
    if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = info.src
    return undefined
  }, [info])

  const modalRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  // 父组件每次重渲染都会传新的 onClose；放进 ref 避免 effect 重跑把焦点抢回关闭按钮
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const modal = modalRef.current
    // 打开后把焦点移进弹窗，键盘用户不会继续在背景里 Tab
    closeBtnRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab' || !modal) return
      const focusable = Array.from(
        modal.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
      ).filter((el) => !el.hasAttribute('disabled'))
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [])

  const highlighted = useMemo(() => {
    if (info.type !== 'text' || !info.text) return ''
    const language = LANG[(info.ext ?? '').toLowerCase()]
    if (!language) return ''
    try {
      return hljs.highlight(info.text.slice(0, 200000), { language }).value
    } catch {
      return ''
    }
  }, [info])

  const [mediaError, setMediaError] = useState(false)
  useEffect(() => setMediaError(false), [info.src])

  const canWatermark = info.type === 'image' || info.type === 'video'
  const wmStyle = {
    left: region.x + '%',
    top: region.y + '%',
    width: region.w + '%',
    height: region.h + '%'
  }

  const updateRegion = (key: 'x' | 'y' | 'w' | 'h', value: number) => {
    const next = { ...region, [key]: Math.min(100, Math.max(0, Math.round(value))) }
    setRegion(next)
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="preview-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-wrap">
            <h3 className="modal-title" id="preview-modal-title" title={info.title}>{info.title}</h3>
            <div className="modal-sub">
              {info.note}
              {info.externalUrl ? <span className="modal-host">{safeHost(info.externalUrl)}</span> : null}
            </div>
          </div>
          <button ref={closeBtnRef} className="icon-btn" onClick={onClose} title="关闭 (Esc)" aria-label="关闭预览">
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="modal-body">
          {canWatermark ? (
            <div className="preview-media-wrap">
              {info.type === 'image' && info.src ? (
                <img className="preview-image" src={info.src} alt={info.title} />
              ) : null}
              {info.type === 'video' && info.src ? (
                <video className="preview-video" src={info.src} controls autoPlay playsInline onError={() => setMediaError(true)} />
              ) : null}
              {wmMode ? (
                <div className="wm-box" style={wmStyle}>
                  <span>水印区域</span>
                </div>
              ) : null}
            </div>
          ) : null}

          {!canWatermark && info.type === 'image' && info.src ? (
            <img className="preview-image" src={info.src} alt={info.title} />
          ) : null}
          {!canWatermark && info.type === 'video' && info.src ? (
            <video className="preview-video" src={info.src} controls autoPlay playsInline onError={() => setMediaError(true)} />
          ) : null}
          {info.type === 'hls' ? <video ref={videoRef} className="preview-video" controls autoPlay playsInline /> : null}
          {info.type === 'audio' && info.src ? (
            <div className="preview-audio-wrap">
              <div className="preview-audio-icon"><Icon name="music" size={34} /></div>
              <audio className="preview-audio" src={info.src} controls autoPlay />
            </div>
          ) : null}
          {info.type === 'text' && highlighted ? (
            <pre className="preview-text code-preview"><code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} /></pre>
          ) : null}
          {info.type === 'text' && !highlighted ? <pre className="preview-text">{info.text}</pre> : null}
          {mediaError ? (
            <div className="preview-error">
              <Icon name="eye" size={20} />
              <div className="preview-error-text">
                <b>无法在应用内播放</b>
                <p>可能是编码不受支持（如 HEVC）或链接需要登录。可改用浏览器播放。</p>
              </div>
              <button
                className="btn btn-sm"
                onClick={() => {
                  const target = info.externalUrl || info.downloadUrl
                  if (target) void api.openExternal(target)
                }}
              >
                <Icon name="external" size={14} /> 用浏览器打开
              </button>
            </div>
          ) : null}
          {info.type === 'pdf' && info.src ? <iframe className="preview-frame" src={info.src} title={info.title} /> : null}
          {info.type === 'unsupported' ? (
            <div className="empty" style={{ padding: '48px 20px' }}>
              <div className="empty-icon"><Icon name="eye" size={26} /></div>
              <h3>暂不支持在线预览</h3>
              <p>{info.note ?? '该资源需要下载后查看。'}</p>
            </div>
          ) : null}
        </div>

        {canWatermark && wmMode ? (
          <div className="wm-panel">
            <span className="wm-hint">框选水印区域（相对百分比），下载后用 ffmpeg 模糊覆盖</span>
            <label>X <input className="input wm-input" type="number" min={0} max={100} value={region.x} onChange={(e) => updateRegion('x', Number(e.target.value))} /></label>
            <label>Y <input className="input wm-input" type="number" min={0} max={100} value={region.y} onChange={(e) => updateRegion('y', Number(e.target.value))} /></label>
            <label>宽 <input className="input wm-input" type="number" min={1} max={100} value={region.w} onChange={(e) => updateRegion('w', Number(e.target.value))} /></label>
            <label>高 <input className="input wm-input" type="number" min={1} max={100} value={region.h} onChange={(e) => updateRegion('h', Number(e.target.value))} /></label>
          </div>
        ) : null}

        <footer className="modal-foot">
          <span className="modal-hint">预览通过本地代理加载，登录态与下载共用</span>
          <div className="modal-actions">
            {canWatermark ? (
              <button className={'btn btn-sm' + (wmMode ? ' btn-danger' : '')} onClick={() => setWmMode(!wmMode)}>
                <Icon name="sparkles" size={14} /> {wmMode ? '取消去水印' : '去水印'}
              </button>
            ) : null}
            {info.externalUrl ? (
              <button className="btn btn-sm" onClick={() => void api.openExternal(info.externalUrl!)}>
                <Icon name="external" size={14} /> 原网页
              </button>
            ) : null}
            <button
              className="btn btn-primary btn-sm"
              onClick={() => onDownload(wmMode ? { x: region.x / 100, y: region.y / 100, w: region.w / 100, h: region.h / 100 } : undefined)}
            >
              <Icon name="download" size={14} /> {wmMode ? '去水印下载' : '下载该资源'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}
