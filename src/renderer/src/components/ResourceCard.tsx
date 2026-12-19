import type { ResourceItem } from '../../../shared/types'
import { netdiskProviderMeta } from '../../../shared/netdisk'
import { Icon } from '../icons'
import {
  formatBytes,
  formatDuration,
  kindBadge,
  kindIcon,
  KIND_LABEL,
  shortHost
} from '../format'

interface Props {
  item: ResourceItem
  checked: boolean
  downloaded?: boolean
  onToggle: () => void
  onDownload: () => void
  onVariant: (variantId: string) => void
  onFormat: (format: string) => void
  onCopy: () => void
  onPreview: () => void
  onOpenPage: () => void
  onLogin?: () => void
  onClip?: () => void
  onCover?: () => void
  onDanmakuBurn?: () => void
}

export function ResourceCard({ item, checked, downloaded, onToggle, onDownload, onVariant, onFormat, onCopy, onPreview, onOpenPage, onLogin, onClip, onCover, onDanmakuBurn }: Props) {
  const variant = item.variants?.find((v) => v.id === item.selectedVariantId) ?? item.variants?.[0]
  const resolution = variant?.height ? variant.height + 'p' : item.height ? item.height + 'p' : ''
  const size = variant?.size ?? item.size
  const actualExt = (item.ext || '').trim().toLowerCase()
  const chosenExt = item.format && item.format !== 'original' ? item.format.toLowerCase() : ''
  const extLabel = chosenExt && chosenExt !== actualExt ? actualExt.toUpperCase() + ' → ' + chosenExt.toUpperCase() : actualExt.toUpperCase()
  // 网盘资源按平台判断是否需要登录（旧的 engine=baidu 任务也继续显示登录按钮）
  const netdiskMeta = item.netdisk ? netdiskProviderMeta(item.netdisk.provider) : undefined
  const needLogin = netdiskMeta?.needsLogin ?? item.engine === 'baidu'
  const loginLabel = netdiskMeta?.label ?? '百度网盘'
  // 123 云盘只认扫码令牌，点「登录」会弹出应用内二维码
  const loginIsQr = item.netdisk?.provider === 'pan123'
  const loginTitle = loginIsQr ? '打开扫码登录窗口，登录后即可下载' : '打开' + loginLabel + '登录窗口，登录后即可下载'
  return (
    <div className={'resource-card' + (checked ? ' selected' : '')}>
      <div className="card-check">
        <button className={'checkbox' + (checked ? ' checked' : '')} onClick={onToggle} aria-label="选择资源">
          {checked ? <Icon name="check" size={13} /> : null}
        </button>
      </div>
      <div className="card-body">
        <div className="card-top">
          <div className="card-kind-icon">
            <Icon name={kindIcon(item.kind)} size={17} />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 className="card-title" title={item.title}>{item.title}</h3>
            <div className="card-meta" style={{ marginTop: 5 }}>
              <span className={kindBadge(item.kind)}>{KIND_LABEL[item.kind]}</span>
              {extLabel ? <span className="ext-badge" title="文件格式">{extLabel}</span> : null}
              <span>{size ? formatBytes(size) : '大小未知'}</span>
              {item.duration ? <span className="meta-dot">{formatDuration(item.duration)}</span> : null}
              {resolution ? <span className="meta-dot">{resolution}</span> : null}
              {item.kind === 'netdisk' ? (
                <span className="meta-dot">{item.site}</span>
              ) : shortHost(item.url) ? (
                <span className="meta-dot">{shortHost(item.url)}</span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="card-url" title={item.url}>{item.url}</div>

        <div className="card-foot">
          <div className="card-selects">
            {item.variants && item.variants.length > 0 ? (
              <select className="variant-select" value={item.selectedVariantId ?? item.variants[0].id} onChange={(e) => onVariant(e.target.value)}>
                {item.variants.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            ) : null}
            {item.kind === 'video' || item.kind === 'audio' ? (
              <select
                className="variant-select format-select"
                value={item.format ?? 'original'}
                onChange={(e) => onFormat(e.target.value)}
                title="输出格式"
              >
                <option value="original">原始格式</option>
                {item.kind === 'video' ? (
                  <>
                    <option value="mp4">MP4</option>
                    <option value="mkv">MKV</option>
                  </>
                ) : (
                  <>
                    <option value="mp3">MP3</option>
                    <option value="m4a">M4A</option>
                    <option value="flac">FLAC</option>
                    <option value="wav">WAV</option>
                  </>
                )}
              </select>
            ) : null}
            {needLogin ? <span className="tag-note need-login">需登录{loginLabel}</span> : null}
            {downloaded ? <span className="tag-note downloaded-tag">已下载</span> : null}
            {item.encrypted ? <span className="tag-note encrypted-tag">AES 加密</span> : null}
            {item.note ? <span className="tag-note" title={item.note}>{item.note}</span> : null}
          </div>
          <div className="card-actions">
            {item.kind === 'netdisk' || item.engine === 'torrent' ? null : (
              <>
                <button className="icon-btn" title="预览" aria-label={'预览 ' + item.title} onClick={onPreview}>
                  <Icon name="eye" size={15} />
                </button>
                <button className="icon-btn" title="复制直链" aria-label="复制直链" onClick={onCopy}>
                  <Icon name="link" size={15} />
                </button>
                {onClip && (item.kind === 'video' || item.kind === 'audio') ? (
                  <button className="icon-btn" title="只下载片段" aria-label="只下载片段" onClick={onClip}>
                    <Icon name="scissors" size={15} />
                  </button>
                ) : null}
                {onCover ? (
                  <button className="icon-btn" title="保存封面" aria-label="保存封面" onClick={onCover}>
                    <Icon name="image" size={15} />
                  </button>
                ) : null}
                {onDanmakuBurn ? (
                  <button className="icon-btn" title="生成弹幕版（把弹幕烧进视频）" aria-label="生成弹幕版" onClick={onDanmakuBurn}>
                    <Icon name="subtitle" size={15} />
                  </button>
                ) : null}
              </>
            )}
            {item.engine === 'torrent' ? null : (
              <button className="icon-btn" title={item.kind === 'netdisk' ? '在浏览器中打开分享页' : '在浏览器中打开'} aria-label={item.kind === 'netdisk' ? '打开分享页' : '在浏览器中打开'} onClick={onOpenPage}>
                <Icon name="external" size={15} />
              </button>
            )}
            {needLogin && onLogin ? (
              <button className="btn btn-sm" onClick={onLogin} title={loginTitle}>
                <Icon name="shield" size={14} /> {loginIsQr ? '扫码登录' : '登录'}
              </button>
            ) : null}
            <button className="btn btn-primary btn-sm" onClick={onDownload} title="下载">
              <Icon name="download" size={14} /> 下载
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
