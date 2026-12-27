import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../icons'

const SITES: Array<{ name: string; url: string; tag: string }> = [
  { name: 'Bilibili', url: 'https://www.bilibili.com', tag: '视频' },
  { name: '知网 CNKI', url: 'https://kns.cnki.net', tag: '论文' },
  { name: '万方数据', url: 'https://www.wanfangdata.com.cn', tag: '论文' },
  { name: '维普期刊', url: 'https://www.cqvip.com', tag: '论文' },
  { name: '百度', url: 'https://www.baidu.com', tag: '综合' },
  { name: '微博', url: 'https://weibo.com', tag: '社交' },
  { name: '抖音', url: 'https://www.douyin.com', tag: '视频' },
  { name: '小红书', url: 'https://www.xiaohongshu.com', tag: '社交' },
  { name: 'QQ 音乐', url: 'https://y.qq.com', tag: '音乐' },
  { name: 'YouTube', url: 'https://www.youtube.com', tag: '视频' },
  { name: 'Google Scholar', url: 'https://scholar.google.com', tag: '论文' },
  { name: 'GitHub', url: 'https://github.com', tag: '代码' },
  { name: '学习通', url: 'https://passport2.chaoxing.com', tag: '教育' }
]

interface Props {
  initialUrl?: string
  onClose: () => void
  onOpen: (url: string) => void
}

function normalize(input: string): string {
  const value = input.trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  return 'https://' + value.replace(/^\/+/, '')
}

export function LoginSiteModal({ initialUrl, onClose, onOpen }: Props) {
  const [custom, setCustom] = useState(initialUrl ?? 'https://www.bilibili.com')
  const normalized = useMemo(() => normalize(custom), [custom])
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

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
      <div className="modal site-modal" onMouseDown={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div className="modal-title-wrap">
            <h3 className="modal-title">选择要登录的站点</h3>
            <div className="modal-sub">登录状态保存在本机；解析与下载会自动复用 Cookie，关闭登录窗口即完成</div>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="modal-body site-body">
          <div className="site-grid">
            {SITES.map((site) => (
              <button key={site.url} className="site-chip" onClick={() => onOpen(site.url)}>
                <span className="site-name">{site.name}</span>
                <span className="site-tag">{site.tag}</span>
              </button>
            ))}
          </div>

          <div className="site-custom">
            <label className="field-label">其他网站</label>
            <div className="site-custom-row">
              <input
                className="input site-input"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                placeholder="https://example.com/login"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && normalized) onOpen(normalized)
                }}
              />
              <button className="btn btn-primary" disabled={!normalized} onClick={() => onOpen(normalized)}>
                <Icon name="globe" size={15} /> 打开并登录
              </button>
            </div>
            <div className="field-hint">支持任意网站：输入登录页地址，在内置浏览器里登录后关闭窗口即可。</div>
          </div>
        </div>
      </div>
    </div>
  )
}
