import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { HotkeyStatus, Settings } from '../../../shared/types'
import { Icon } from '../icons'
import { api } from '../api'

interface Props {
  settings: Settings
  onSave: (patch: Partial<Settings>) => void
  onReset: () => void
  onToast: (text: string, kind?: 'ok' | 'err') => void
}

const CLIP_TYPES: Array<{ id: string; label: string }> = [
  { id: 'video', label: '视频' },
  { id: 'audio', label: '音频' },
  { id: 'image', label: '图片' },
  { id: 'document', label: '文档' },
  { id: 'archive', label: '压缩包' },
  { id: 'code', label: '代码' },
  { id: 'netdisk', label: '网盘资源' },
  { id: 'page', label: '普通网页' }
]

export function ClipboardSettings({ settings, onSave, onReset, onToast }: Props) {
  const [entry, setEntry] = useState('')
  const [patterns, setPatterns] = useState(settings.clipboardPatterns.join('\n'))
  // 恢复默认 / 导入备份后外部 settings 会变：同步文本域，避免旧规则被再次保存回去
  useEffect(() => {
    setPatterns(settings.clipboardPatterns.join('\n'))
  }, [settings.clipboardPatterns])
  const [shortcut, setShortcut] = useState(settings.searchShortcut || 'Ctrl+K')
  useEffect(() => setShortcut(settings.searchShortcut || 'Ctrl+K'), [settings.searchShortcut])
  const [parseShortcut, setParseShortcut] = useState(settings.parseShortcut || '')
  useEffect(() => setParseShortcut(settings.parseShortcut || ''), [settings.parseShortcut])
  const [hotkey, setHotkey] = useState<HotkeyStatus | null>(null)
  const checkHotkey = () => {
    if (typeof api.hotkeyStatus !== 'function') return
    void api
      .hotkeyStatus()
      .then(setHotkey)
      .catch(() => setHotkey(null))
  }
  useEffect(checkHotkey, [settings.parseShortcut])

  const captureShortcut = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const key = event.key
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return
    if (key === 'Escape') {
      setShortcut('Ctrl+K')
      onSave({ searchShortcut: 'Ctrl+K' })
      return
    }
    const parts: string[] = []
    if (event.ctrlKey) parts.push('Ctrl')
    if (event.altKey) parts.push('Alt')
    if (event.shiftKey) parts.push('Shift')
    if (event.metaKey) parts.push('Meta')
    if (!parts.length) {
      onToast('快捷键至少要带 Ctrl / Alt / Shift 中的一个', 'err')
      return
    }
    const normalized = key === ' ' ? 'Space' : key.length === 1 ? key.toUpperCase() : key
    if (!/^[A-Z0-9]$/.test(normalized) && !/^F([1-9]|1[0-2])$/.test(normalized) && normalized !== 'Space') {
      onToast('这个按键不支持，请用字母、数字、F1–F12 或空格', 'err')
      return
    }
    const value = parts.join('+') + '+' + normalized
    setShortcut(value)
    onSave({ searchShortcut: value })
    onToast('搜索快捷键已改为 ' + value, 'ok')
  }

  const captureParseShortcut = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Backspace' || event.key === 'Delete') {
      setParseShortcut('')
      onSave({ parseShortcut: '' })
      onToast('已关闭解析剪贴板快捷键', 'ok')
      return
    }
    const key = event.key
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) return
    if (key === 'Escape') {
      setParseShortcut('Ctrl+Alt+D')
      onSave({ parseShortcut: 'Ctrl+Alt+D' })
      return
    }
    const parts: string[] = []
    if (event.ctrlKey) parts.push('Ctrl')
    if (event.altKey) parts.push('Alt')
    if (event.shiftKey) parts.push('Shift')
    if (event.metaKey) parts.push('Meta')
    if (!parts.length) {
      onToast('快捷键至少要带 Ctrl / Alt / Shift 中的一个', 'err')
      return
    }
    const normalized = key === ' ' ? 'Space' : key.length === 1 ? key.toUpperCase() : key
    if (!/^[A-Z0-9]$/.test(normalized) && !/^F([1-9]|1[0-2])$/.test(normalized) && normalized !== 'Space') {
      onToast('这个按键不支持，请用字母、数字、F1–F12 或空格', 'err')
      return
    }
    const value = parts.join('+') + '+' + normalized
    setParseShortcut(value)
    onSave({ parseShortcut: value })
    onToast('解析快捷键已改为 ' + value, 'ok')
  }

  const addWhitelist = () => {
    const value = entry.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase()
    if (!value) return
    if (settings.clipboardWhitelist.includes(value)) {
      onToast('该域名已在白名单中', 'err')
      return
    }
    onSave({ clipboardWhitelist: [...settings.clipboardWhitelist, value] })
    setEntry('')
  }

  return (
    <section className="panel" data-section="advanced">
      <h3 className="panel-title"><Icon name="shield" size={16} /> 高级 · 剪贴板监听
        <button className="panel-reset" onClick={onReset}>恢复默认</button>
      </h3>
      <p className="panel-desc">复制链接后自动识别，右下角弹窗询问是否导入解析。</p>

      <div className="field">
        <div className="field-info">
          <div className="field-label">解析剪贴板快捷键</div>
          <div className="field-hint">全局生效：按一下自动读取剪贴板里的链接并解析；Backspace 关闭</div>
          {hotkey ? (
            !settings.parseShortcut ? (
              <div className="hotkey-state">已关闭，点输入框后按组合键可重新开启</div>
            ) : hotkey.registered ? (
              <div className="hotkey-state ok">
                <Icon name="check" size={11} /> 已生效：{hotkey.shortcut}
              </div>
            ) : (
              <div className="hotkey-state bad">
                <Icon name="shield" size={11} /> {hotkey.error ? '未生效：' + hotkey.error : '快捷键未生效'}
                {hotkey.active && hotkey.active !== hotkey.accelerator ? '（仍在用 ' + hotkey.active + '）' : ''}
                <button className="link-btn" onClick={checkHotkey}>重试</button>
                {hotkey.accelerator !== 'Control+Shift+D' ? (
                  <button
                    className="link-btn"
                    onClick={() => {
                      setParseShortcut('Ctrl+Shift+D')
                      onSave({ parseShortcut: 'Ctrl+Shift+D' })
                    }}
                  >
                    改用 Ctrl+Shift+D
                  </button>
                ) : null}
              </div>
            )
          ) : null}
        </div>
        <div className="field-control">
          <input
            className="input input-path"
            value={parseShortcut || '未设置'}
            readOnly
            onKeyDown={captureParseShortcut}
            onFocus={(event) => event.currentTarget.select()}
            title="点击后按新的组合键；Backspace 关闭"
          />
        </div>
      </div>

      <div className="field">
        <div className="field-info">
          <div className="field-label">全局搜索快捷键</div>
          <div className="field-hint">点右侧输入框后直接按组合键（如 Ctrl+K）；Esc 恢复默认</div>
        </div>
        <div className="field-control">
          <input
            className="input input-path"
            value={shortcut}
            readOnly
            onKeyDown={captureShortcut}
            onFocus={(event) => event.currentTarget.select()}
            title="点击后按新的组合键"
          />
        </div>
      </div>

      <div className="field">
        <div className="field-info">
          <div className="field-label">监听剪贴板链接</div>
          <div className="field-hint">开启后复制链接会触发系统通知和应用内提示</div>
        </div>
        <div className="field-control">
          <button
            className={'option-toggle' + (settings.clipboardWatch ? ' on' : '')}
            onClick={() => onSave({ clipboardWatch: !settings.clipboardWatch })}
            style={{ padding: '6px 10px' }}
            role="switch"
            aria-checked={settings.clipboardWatch}
            aria-label="监听剪贴板链接"
            title={'监听剪贴板链接' + (settings.clipboardWatch ? '：已开启' : '：已关闭')}
          >
            <span className="switch" />
          </button>
        </div>
      </div>

      <div className="field">
        <div className="field-info">
          <div className="field-label">新链接提醒方式</div>
          <div className="field-hint">二选一；右下角通知不打断当前操作</div>
        </div>
        <div className="field-control">
          <select
            className="select"
            value={settings.clipboardNotifyStyle ?? 'system'}
            onChange={(e) => onSave({ clipboardNotifyStyle: e.target.value as 'system' | 'inapp' })}
            disabled={!settings.clipboardWatch}
          >
            <option value="system">电脑右下角通知</option>
            <option value="inapp">软件内提示条</option>
          </select>
        </div>
      </div>

      <div className="clipboard-block">
        <div className="field-label">链接白名单</div>
        <div className="field-hint">白名单域名命中时，无论类型都会提示（默认：全民K歌 / B站 / 网易云）</div>
        <div className="whitelist-chips">
          {settings.clipboardWhitelist.map((domain) => (
            <span className="whitelist-chip" key={domain}>
              {domain}
              <button
                className="whitelist-remove"
                title="移除"
                onClick={() => onSave({ clipboardWhitelist: settings.clipboardWhitelist.filter((item) => item !== domain) })}
              >
                <Icon name="close" size={11} />
              </button>
            </span>
          ))}
        </div>
        <div className="whitelist-add">
          <input
            className="input"
            value={entry}
            onChange={(e) => setEntry(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addWhitelist()
            }}
            placeholder="添加域名，例如 kg.qq.com 或 bilibili.com"
          />
          <button className="btn btn-sm" onClick={addWhitelist}>添加</button>
        </div>
      </div>

      <div className="clipboard-block">
        <div className="field-label">其他链接类型</div>
        <div className="field-hint">不在白名单里的链接，按这里勾选的类型提示</div>
        <div className="clip-type-grid">
          {CLIP_TYPES.map((item) => {
            const active = settings.clipboardTypes.includes(item.id)
            return (
              <button
                key={item.id}
                className={'clip-type' + (active ? ' active' : '')}
                onClick={() => {
                  const next = active
                    ? settings.clipboardTypes.filter((id) => id !== item.id)
                    : [...settings.clipboardTypes, item.id]
                  onSave({ clipboardTypes: next })
                }}
              >
                <span className={'mini-check' + (active ? ' checked' : '')}>{active ? <Icon name="check" size={10} /> : null}</span>
                {item.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="clipboard-block">
        <div className="field-label">自定义链接规则</div>
        <div className="field-hint">每行一个正则，命中后也会提示；例如 ^https://example\.com/</div>
        <textarea
          className="input clipboard-patterns"
          value={patterns}
          onChange={(e) => setPatterns(e.target.value)}
          onBlur={() => onSave({ clipboardPatterns: patterns.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) })}
          placeholder="每行一个正则"
        />
      </div>
    </section>
  )
}
