import { useEffect, useState, type ChangeEvent } from 'react'
import type { AppInfo, CoreUpdateInfo, EngineStatus, Kind, PluginInfo, Settings, SettingsScope, UpdateInfo } from '../../../shared/types'
import { prettyVersion } from '../format'
import { Icon } from '../icons'
import { ClipboardSettings } from './ClipboardSettings'
import { Changelog } from './Changelog'
import { KIND_LABEL } from '../format'
import { api } from '../api'

/** 数字输入：编辑期间保留原始文本，失焦/回车才 clamp 并保存，避免逐字输入被中途改写（如 30 变 15 再变 150） */
function NumberInput({
  value,
  min,
  max,
  step,
  onChange
}: {
  value: number
  min: number
  max: number
  step?: number
  onChange: (value: number) => void
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    setText(String(value))
  }, [value])
  const commit = () => {
    const parsed = Number(text)
    if (!Number.isFinite(parsed)) {
      setText(String(value))
      return
    }
    const clamped = Math.min(max, Math.max(min, Math.round(parsed)))
    setText(String(clamped))
    if (clamped !== value) onChange(clamped)
  }
  return (
    <input
      className="input number-input"
      type="number"
      min={min}
      max={max}
      step={step}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
      }}
    />
  )
}

interface Props {
  settings: Settings
  engines: EngineStatus | null
  info: AppInfo | null
  onSave: (patch: Partial<Settings>) => void
  onPickDir: () => void
  onRefreshEngines: () => void
  onOpen: (url: string) => void
  onLogin: () => void
  onToast: (text: string, kind?: 'ok' | 'err') => void
  updateInfo: UpdateInfo | null
  updateCheckError: string | null
  checkingUpdate: boolean
  /** 正在下载或安装更新：此时不允许再次触发检查 */
  updateBusy: boolean
  onCheckUpdate: () => void
  onReset: (scope: SettingsScope) => void
  onImportedSettings: (settings: Settings) => void
}

function greetingText(): string {
  const hour = new Date().getHours()
  if (hour < 6) return '夜深了'
  if (hour < 11) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

function Switch({ on, onClick, label }: { on: boolean; onClick: () => void; label: string }) {  return (
    <button
      type="button"
      className={'option-toggle' + (on ? ' on' : '')}
      onClick={onClick}
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label + (on ? '：已开启' : '：已关闭')}
    >
      <span className="switch" />
    </button>
  )
}

export function SettingsView({
  settings,
  engines,
  info,
  onSave,
  onPickDir,
  onRefreshEngines,
  onOpen,
  onLogin,
  onToast,
  updateInfo,
  updateCheckError,
  checkingUpdate,
  updateBusy,
  onCheckUpdate,
  onReset,
  onImportedSettings
}: Props) {
  const [proxyText, setProxyText] = useState(settings.proxy ?? '')
  const [section, setSection] = useState<'all' | 'download' | 'parse' | 'priority' | 'core' | 'notify' | 'advanced' | 'plugins' | 'backup' | 'appearance' | 'about' | 'changelog'>('download')
  const [coreInfo, setCoreInfo] = useState<CoreUpdateInfo | null>(null)
  const [denoInfo, setDenoInfo] = useState<{ installed: boolean; version?: string } | null>(null)
  const [denoBusy, setDenoBusy] = useState(false)
  const [denoPercent, setDenoPercent] = useState(0)
  const [nickname, setNickname] = useState(settings.nickname || '')
  useEffect(() => setNickname(settings.nickname || ''), [settings.nickname])
  const [coreChecking, setCoreChecking] = useState(false)
  const [coreDownloading, setCoreDownloading] = useState(false)
  const [coreProgress, setCoreProgress] = useState(0)
  const [pluginQuery, setPluginQuery] = useState('')
  const [pluginFilter, setPluginFilter] = useState<'all' | 'on' | 'off'>('all')

  useEffect(() => {
    setProxyText(settings.proxy ?? '')
  }, [settings.proxy])


  const refreshCore = () => {
    void api.coreStatus().then(async (status) => {
      const current = status.current || status.bundled
      setCoreInfo({ current, latest: current, hasUpdate: false, channel: settings.coreChannel, activeOverride: status.activeOverride, pending: status.pending })
    }).catch(() => undefined)
  }
  useEffect(() => { refreshCore() }, [settings.coreChannel])
  useEffect(() => api.onCoreProgress((p) => setCoreProgress(p.percent)), [])
  useEffect(() => {
    void api.denoStatus().then(setDenoInfo).catch(() => setDenoInfo({ installed: false }))
  }, [])
  useEffect(() => api.onDenoProgress((p) => setDenoPercent(p.percent)), [])

  const installDenoRuntime = async () => {
    if (denoBusy) return
    setDenoBusy(true)
    setDenoPercent(0)
    try {
      const res = await api.installDeno()
      if (res.ok) {
        onToast('YouTube 组件已安装' + (res.version ? '（Deno ' + res.version + '）' : ''), 'ok')
        setDenoInfo(await api.denoStatus())
      } else {
        onToast('YouTube 组件安装失败：' + (res.error || '未知错误'), 'err')
      }
    } catch (err) {
      onToast('YouTube 组件安装失败：' + (err as Error).message, 'err')
    } finally {
      setDenoBusy(false)
    }
  }

  const pickAvatar = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!/^image\//.test(file.type)) {
      onToast('请选择图片文件', 'err')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const image = new Image()
      image.onload = () => {
        const size = 256
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        const scale = Math.max(size / image.width, size / image.height)
        const width = image.width * scale
        const height = image.height * scale
        ctx.drawImage(image, (size - width) / 2, (size - height) / 2, width, height)
        onSave({ avatar: canvas.toDataURL('image/jpeg', 0.86) })
        onToast('头像已更新', 'ok')
      }
      image.src = String(reader.result || '')
    }
    reader.readAsDataURL(file)
  }

  const doCoreCheck = async (force = false) => {
    setCoreChecking(true)
    try {
      const info = await api.coreCheck(settings.coreChannel, force)
      setCoreInfo(info)
      onToast(info.checkFailed ? (info.notes || '检查内核更新失败') : info.hasUpdate ? `发现内核新版本 ${info.latest}` : '内核已是最新版本', info.checkFailed ? 'err' : 'ok')
    } catch (err) {
      onToast('检查内核更新失败：' + (err as Error).message, 'err')
    } finally {
      setCoreChecking(false)
    }
  }
  const doCoreDownload = async () => {
    if (!coreInfo?.hasUpdate) return
    setCoreDownloading(true)
    setCoreProgress(0)
    try {
      const res = await api.coreDownload(coreInfo)
      if (res.ok) {
        onToast(res.alreadyUpToDate ? '内核已是最新版本' : `内核 ${res.version} 已下载并生效`, 'ok')
        refreshCore()
      } else onToast('内核下载失败：' + res.error, 'err')
    } catch (err) {
      onToast('内核下载失败：' + (err as Error).message, 'err')
    } finally {
      setCoreDownloading(false)
    }
  }
  const doCoreReset = async () => {
    await api.coreReset()
    onToast('已恢复内置内核', 'ok')
    refreshCore()
  }
  const [backupBusy, setBackupBusy] = useState(false)
  const doExportBackup = async () => {
    if (backupBusy) return
    setBackupBusy(true)
    try {
      const res = await api.exportBackup()
      if (res.ok) {
        onToast(
          '已导出：设置、' + (res.liveRooms ?? 0) + ' 个直播间、' + (res.history ?? 0) + ' 条解析记录、' + (res.tasks ?? 0) + ' 条下载历史',
          'ok'
        )
      }
    } catch (err) {
      onToast('导出失败：' + (err as Error).message, 'err')
    } finally {
      setBackupBusy(false)
    }
  }
  const doImportBackup = async () => {
    if (backupBusy) return
    if (!window.confirm('导入会覆盖当前设置、直播监控、解析记录、下载任务历史和技能开关；登录态与已下载文件不受影响。继续吗？')) return
    setBackupBusy(true)
    try {
      const res = await api.importBackup()
      if (!res.ok) {
        if (!res.canceled) onToast('导入失败：备份文件无法识别', 'err')
        return
      }
      if (res.settings) onImportedSettings(res.settings)
      // 导入会覆盖技能启停状态，刷新列表避免界面显示旧状态后又被写回
      void api.pluginsList().then(setPlugins).catch(() => undefined)
      const warn = res.warnings?.length ? '；' + res.warnings.join('；') : ''
      onToast(
        '已导入：设置、' +
          (res.roomCount ?? 0) +
          ' 个直播间、' +
          (res.historyCount ?? 0) +
          ' 条解析记录、' +
          (res.taskCount ?? 0) +
          ' 条下载历史' +
          warn,
        warn ? 'err' : 'ok'
      )
    } catch (err) {
      onToast('导入失败：' + (err as Error).message, 'err')
    } finally {
      setBackupBusy(false)
    }
  }
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const filteredPlugins = plugins.filter((plugin) => {
    if (pluginFilter === 'on' && !plugin.enabled) return false
    if (pluginFilter === 'off' && plugin.enabled) return false
    const query = pluginQuery.trim().toLowerCase()
    if (!query) return true
    return [plugin.name, plugin.id, plugin.description, plugin.match, plugin.author]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(query)
  })
  useEffect(() => {
    void api.pluginsList().then(setPlugins).catch(() => setPlugins([]))
  }, [])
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
  const movePriority = (index: number, delta: number) => {
    movePriorityTo(index, index + delta)
  }

  const movePriorityTo = (from: number, to: number) => {
    const next = [...settings.kindPriority]
    if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    onSave({ kindPriority: next })
  }

  return (
    <div className="settings-layout">
      <nav className="settings-subnav">
        {([
          ['download', '下载', 'download'],
          ['parse', '解析', 'globe'],
          ['priority', '文件优先级', 'layers'],
          ['core', '解析内核', 'cpu'],
          ['notify', '通知', 'sparkles'],
          ['advanced', '高级', 'shield'],
          ['plugins', '技能', 'cpu'],
          ['backup', '备份', 'box'],
          ['appearance', '外观', 'sun'],
          ['changelog', '更新日志', 'clock'],
          ['about', '关于', 'settings']
        ] as Array<[typeof section, string, string]>).map(([id, label, icon]) => (
          <button key={id} className={section === id ? 'active' : ''} onClick={() => setSection(id)}>
            <Icon name={icon as never} size={14} /> {label}
          </button>
        ))}
      </nav>
      <div className="settings-grid" data-active={section}>
      <div>
        <section className="panel" data-section="download">
          <h3 className="panel-title"><Icon name="download" size={16} /> 下载
            <button className="panel-reset" onClick={() => onReset('download')}>恢复默认</button>
          </h3>
          <p className="panel-desc">保存位置与并发策略，全部保存在本地配置文件中。</p>

          <div className="field">
            <div className="field-info">
              <div className="field-label">下载目录</div>
              <div className="field-hint">所有任务默认保存到该目录</div>
            </div>
            <div className="field-control">
              <input className="input input-path" value={settings.downloadDir} readOnly title={settings.downloadDir} />
              <button className="btn btn-sm" onClick={onPickDir}>
                <Icon name="folder" size={14} /> 选择
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">自动分文件夹</div>
              <div className="field-hint">下载目录下按平台或「平台/作者」建子文件夹，网盘按网盘名分</div>
            </div>
            <div className="field-control">
              <select
                className="variant-select"
                value={settings.autoFolder || 'none'}
                onChange={(event) => onSave({ autoFolder: event.target.value as Settings['autoFolder'] })}
              >
                <option value="none">不分类</option>
                <option value="platform">按平台</option>
                <option value="author">按平台 + 作者</option>
              </select>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">封面写入视频</div>
              <div className="field-hint">下载完成后把封面写进 MP4，资源管理器缩略图和播放器里直接显示</div>
            </div>
            <div className="field-control">
              <Switch on={settings.writeCover} onClick={() => onSave({ writeCover: !settings.writeCover })} label="把封面写入视频文件" />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">同时下载任务数</div>
              <div className="field-hint">建议 2 - 4，过高可能被目标站点限速</div>
            </div>
            <div className="field-control">
              <NumberInput value={settings.maxConcurrent} min={1} max={12} onChange={(value) => onSave({ maxConcurrent: value })} />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">单文件连接数</div>
              <div className="field-hint">分片并行数，默认 16；站点限流时可降到 8</div>
            </div>
            <div className="field-control">
              <NumberInput value={settings.connections} min={1} max={32} onChange={(value) => onSave({ connections: value })} />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">全局限速</div>
              <div className="field-hint">单位 KB/s，填 0 表示不限速</div>
            </div>
            <div className="field-control">
              <NumberInput value={settings.speedLimitKbps} min={0} max={1048576} step={128} onChange={(value) => onSave({ speedLimitKbps: value })} />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">直播检查间隔</div>
              <div className="field-hint">每隔多少秒检查一次直播间是否开播，开播后自动录制；默认 30 秒</div>
            </div>
            <div className="field-control">
              <NumberInput
                value={settings.liveCheckIntervalSec ?? 30}
                min={15}
                max={300}
                step={5}
                onChange={(value) => onSave({ liveCheckIntervalSec: value })}
              />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">网络代理</div>
              <div className="field-hint">
                应用内解析、下载、预览都会走这里；留空即直连。支持 <code>127.0.0.1:7890</code>、<code>socks5://127.0.0.1:1080</code>，回车保存
              </div>
            </div>
            <div className="field-control">
              <input
                className="input input-path"
                value={proxyText}
                placeholder="留空 = 直连"
                spellCheck={false}
                onChange={(event) => setProxyText(event.target.value)}
                onBlur={() => {
                  const next = proxyText.trim()
                  if (next !== (settings.proxy ?? '')) onSave({ proxy: next })
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
                }}
              />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">下载后自动打开目录</div>
              <div className="field-hint">每个任务成功结束时自动打开所在文件夹</div>
            </div>
            <div className="field-control">
              <Switch on={settings.openFolderAfter} onClick={() => onSave({ openFolderAfter: !settings.openFolderAfter })} label="下载完成后打开所在文件夹" />
            </div>
          </div>
        </section>

        <section className="panel" data-section="parse">
          <h3 className="panel-title"><Icon name="globe" size={16} /> 解析
            <button className="panel-reset" onClick={() => onReset('parse')}>恢复默认</button>
          </h3>
          <p className="panel-desc">决定每次解析时默认启用的能力，可在解析页临时覆盖。</p>

          <div className="field">
            <div className="field-info">
              <div className="field-label">深度嗅探</div>
              <div className="field-hint">使用内置浏览器加载页面并捕获真实请求，适合动态加载与加密播放页</div>
            </div>
            <div className="field-control">
              <Switch on={settings.deepSniff} onClick={() => onSave({ deepSniff: !settings.deepSniff })} label="深度嗅探页面请求" />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">站点解析引擎</div>
              <div className="field-hint">调用内置 yt-dlp 解析 B 站 / YouTube 等站点，音视频自动合并</div>
            </div>
            <div className="field-control">
              <Switch on={settings.useYtdlp} onClick={() => onSave({ useYtdlp: !settings.useYtdlp })} label="使用内置 yt-dlp 解析" />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">B站弹幕</div>
              <div className="field-hint">解析 B 站视频时额外列出弹幕条目，下载为同名 .ass 字幕</div>
            </div>
            <div className="field-control">
              <Switch on={settings.bilibiliDanmaku} onClick={() => onSave({ bilibiliDanmaku: !settings.bilibiliDanmaku })} label="下载 B 站弹幕" />
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">登录态</div>
              <div className="field-hint">在解析页打开内置浏览器登录一次，后续嗅探与下载复用该会话 Cookie</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={onLogin}>
                <Icon name="globe" size={14} /> 内置浏览器登录
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">局域网预览</div>
              <div className="field-hint">允许预览 NAS / 本机 / 内网服务器中的文件；关闭时只允许公网地址，避免恶意网页借预览代理访问内网</div>
            </div>
            <div className="field-control">
              <Switch
                on={settings.allowPrivatePreview}
                onClick={() => {
                  if (
                    !settings.allowPrivatePreview &&
                    !window.confirm('开启后预览代理可访问本机与局域网地址，请仅在信任所预览内容时使用。确定开启吗？')
                  ) {
                    return
                  }
                  onSave({ allowPrivatePreview: !settings.allowPrivatePreview })
                }}
                label="允许预览本机与局域网地址"
              />
            </div>
          </div>
        </section>

        <ClipboardSettings settings={settings} onSave={onSave} onReset={() => onReset('advanced')} onToast={onToast} />

        <section className="panel" data-section="plugins">
          <h3 className="panel-title"><Icon name="layers" size={16} /> 技能
            <button className="panel-reset" onClick={() => api.openPluginDir()} title="打开技能目录">目录</button>
          </h3>
          <p className="panel-desc">技能为特定网站补充解析能力，启用后按匹配规则自动生效。</p>

          <div className="plugin-toolbar">
            <div className="plugin-search">
              <Icon name="search" size={15} />
              <input
                value={pluginQuery}
                onChange={(e) => setPluginQuery(e.target.value)}
                placeholder="搜索技能名称、作者或匹配规则…"
                spellCheck={false}
              />
              {pluginQuery ? (
                <button className="icon-btn" title="清空搜索" onClick={() => setPluginQuery('')}>
                  <Icon name="close" size={13} />
                </button>
              ) : null}
            </div>
            <div className="task-chips">
              <button className={'chip' + (pluginFilter === 'all' ? ' active' : '')} onClick={() => setPluginFilter('all')}>
                全部 {plugins.length}
              </button>
              <button className={'chip' + (pluginFilter === 'on' ? ' active' : '')} onClick={() => setPluginFilter(pluginFilter === 'on' ? 'all' : 'on')}>
                已启用 {plugins.filter((p) => p.enabled).length}
              </button>
              <button className={'chip' + (pluginFilter === 'off' ? ' active' : '')} onClick={() => setPluginFilter(pluginFilter === 'off' ? 'all' : 'off')}>
                已禁用 {plugins.filter((p) => !p.enabled).length}
              </button>
            </div>
            <button
              className="btn btn-sm"
              title="重新读取技能目录"
              onClick={() => void api.pluginsList().then((list) => { setPlugins(list); onToast('技能列表已刷新', 'ok') })}
            >
              <Icon name="refresh" size={14} /> 刷新
            </button>
          </div>

          <div className="plugin-list">
            {!filteredPlugins.length ? (
              <div className="field-hint">{plugins.length ? '没有符合筛选的技能' : '还没有安装技能'}</div>
            ) : null}
            {filteredPlugins.map((plugin) => (
              <div className={'plugin-row' + (plugin.enabled ? '' : ' off')} key={plugin.id}>
                <div className="plugin-info">
                  <div className="plugin-name">
                    {plugin.name}
                    <span className="plugin-ver">v{plugin.version}</span>
                    {plugin.official ? <span className="plugin-official">官方</span> : null}
                    <span className={'plugin-state' + (plugin.enabled ? ' on' : '')}>{plugin.enabled ? '已启用' : '已禁用'}</span>
                  </div>
                  <div className="plugin-desc">{plugin.description || plugin.match}</div>
                  <div className="plugin-meta">
                    <span title="匹配规则">匹配 <code>{plugin.match}</code></span>
                    {plugin.author ? <span>作者 {plugin.author}</span> : null}
                  </div>
                </div>
                <div className="plugin-actions-inline">
                  <Switch on={plugin.enabled} onClick={() => void api.togglePlugin(plugin.id, !plugin.enabled).then(setPlugins)} label="启用技能" />
                  <button className="icon-btn" title="打开技能目录" onClick={() => void api.revealPlugin(plugin.id)}>
                    <Icon name="folder" size={15} />
                  </button>
                  <button
                    className="icon-btn danger"
                    title="卸载技能"
                    onClick={() => {
                      if (!window.confirm('确定卸载“' + plugin.name + '”吗？')) return
                      void api.uninstallPlugin(plugin.id).then((list) => {
                        setPlugins(list)
                        onToast('已卸载：' + plugin.name, 'ok')
                      })
                    }}
                  >
                    <Icon name="trash" size={15} />
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div className="plugin-actions">
            <button
              className="btn btn-sm btn-primary"
              onClick={() => {
                void api.installPlugin().then((res) => {
                  if (res.ok && res.plugin) {
                    onToast('技能已安装：' + res.plugin.name, 'ok')
                    setPlugins((prev) => [...prev.filter((p) => p.id !== res.plugin!.id), res.plugin!])
                  } else if (res.error) onToast('安装失败：' + res.error, 'err')
                })
              }}
            >
              <Icon name="plus" size={14} /> 安装技能文件夹
            </button>
            <button
              className="btn btn-sm"
              onClick={() => {
                if (!window.confirm('恢复官方技能会重新写入官方技能目录（不影响你自己安装的技能），继续吗？')) return
                void api.restoreOfficialSkills().then((list) => {
                  setPlugins(list)
                  onToast('官方技能已恢复', 'ok')
                })
              }}
            >
              <Icon name="shield" size={14} /> 恢复官方技能
            </button>
            <button className="btn btn-sm" onClick={() => api.openPluginDir().then((msg) => msg && onToast(msg, 'err'))}>
              <Icon name="folder" size={14} /> 打开技能目录
            </button>
            <button className="link-btn" onClick={() => onOpen('https://github.com/cookiesky01/OminiFetch/blob/main/docs/PLUGINS.md')}>
              开发文档
            </button>
          </div>
        </section>

        <section className="panel" data-section="backup">
          <h3 className="panel-title"><Icon name="box" size={16} /> 数据备份</h3>
          <p className="panel-desc">
            换电脑时用它一次搬走个人配置。导出包含：全部设置（下载、解析、通知、外观、快捷键、剪贴板规则）、直播监控列表、解析记录、下载任务历史和技能开关；不包含登录 Cookie 与已下载的文件。
          </p>
          <div className="field">
            <div className="field-info">
              <div className="field-label">导出配置</div>
              <div className="field-hint">保存为一个 JSON 文件，可拷到另一台电脑再导入</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm btn-primary" disabled={backupBusy} onClick={() => void doExportBackup()}>
                <Icon name="download" size={14} /> 导出配置
              </button>
            </div>
          </div>
          <div className="field">
            <div className="field-info">
              <div className="field-label">导入配置</div>
              <div className="field-hint">覆盖当前配置与记录；原下载目录不存在时会自动改回本机默认目录</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" disabled={backupBusy} onClick={() => void doImportBackup()}>
                <Icon name="arrowUp" size={14} /> 导入配置
              </button>
            </div>
          </div>
        </section>

        <section className="panel" data-section="core">
          <h3 className="panel-title"><Icon name="cpu" size={16} /> 解析内核（yt-dlp）</h3>
          <p className="panel-desc">当前版本 {coreInfo?.current || engines?.ytdlpVersion || '加载中…'}{coreInfo?.activeOverride ? '（在线更新版本）' : ''}。网站改版导致解析失败时，更新内核通常能恢复；下载完成后立即生效，无需重启。</p>
          <div className="field">
            <div><div className="field-label">检查并更新</div><div className="field-hint">从官方 GitHub 下载最新 yt-dlp，校验 SHA-256 后安装</div></div>
            <button className="btn btn-sm btn-primary" disabled={coreChecking || coreDownloading} onClick={() => void doCoreCheck(true)}>
              <Icon name="refresh" size={14} /> {coreChecking ? '检查中…' : '检查并更新'}
            </button>
          </div>
          {coreInfo?.hasUpdate && !coreDownloading ? (
            <div className="update-banner">
              发现新版本 {coreInfo.latest}
              <button className="btn btn-sm btn-primary" onClick={() => void doCoreDownload()}>下载并更新</button>
            </div>
          ) : null}
          {coreDownloading ? (
            <div className="panel-desc">正在下载内核… {Math.round(coreProgress * 100)}%</div>
          ) : null}
          <div className="field">
            <div><div className="field-label">更新通道</div><div className="field-hint">稳定版适合日常使用；预览版每天更新，修得最快但偶有问题</div></div>
            <select className="variant-select" value={settings.coreChannel} onChange={(e) => onSave({ coreChannel: e.target.value as 'stable' | 'nightly' })}>
              <option value="stable">稳定版</option>
              <option value="nightly">预览版</option>
            </select>
          </div>
          <div className="field">
            <div><div className="field-label">启动时检查新内核</div><div className="field-hint">解析失败、看起来像内核过期时也会提示</div></div>
            <Switch on={settings.coreAutoCheck} onClick={() => onSave({ coreAutoCheck: !settings.coreAutoCheck })} label="自动检查内核更新" />
          </div>
          <div className="field">
            <div><div className="field-label">自动下载新内核</div><div className="field-hint">发现新版就后台下载，下载完成立即生效</div></div>
            <Switch on={settings.coreAutoDownload} onClick={() => onSave({ coreAutoDownload: !settings.coreAutoDownload })} label="自动下载内核更新" />
          </div>
          <div className="field">
            <div><div className="field-label">恢复为内置版本</div><div className="field-hint">在线更新后出问题（或版本回退）时使用，立即切回内置内核</div></div>
            <button className="btn btn-sm" onClick={() => void doCoreReset()} disabled={!coreInfo?.activeOverride}>恢复</button>
          </div>
          <div className="field">
            <div>
              <div className="field-label">YouTube 组件（Deno）</div>
              <div className="field-hint">
                YouTube 验证脚本需要 JS 运行时。安装后自动走 Deno；已装 Node.js 时也可直接解析。
              </div>
            </div>
            {denoInfo?.installed ? (
              <span className="tag-note">已安装{denoInfo.version ? ' · ' + denoInfo.version : ''}</span>
            ) : (
              <button className="btn btn-sm" disabled={denoBusy} onClick={() => void installDenoRuntime()}>
                <Icon name="download" size={14} /> {denoBusy ? '下载中 ' + Math.round(denoPercent * 100) + '%' : '下载组件'}
              </button>
            )}
          </div>
        </section>

        <section className="panel" data-section="notify">
          <h3 className="panel-title"><Icon name="sparkles" size={16} /> 通知</h3>
          <p className="panel-desc">下载完成后的提醒方式。</p>
          <div className="field">
            <div><div className="field-label">系统通知</div><div className="field-hint">窗口不在前台时，在屏幕右下角弹出通知</div></div>
            <Switch on={settings.notifyOnComplete} onClick={() => onSave({ notifyOnComplete: !settings.notifyOnComplete })} label="下载完成时发送通知" />
          </div>
          <div className="field">
            <div><div className="field-label">提示音</div><div className="field-hint">一批任务全部完成时响一声</div></div>
            <Switch on={settings.playSoundOnComplete} onClick={() => onSave({ playSoundOnComplete: !settings.playSoundOnComplete })} label="下载完成时播放提示音" />
          </div>
          <div className="field">
            <div><div className="field-label">启动时检查软件新版本</div><div className="field-hint">有新版本时在顶部提示；强制更新仍会静默检查</div></div>
            <Switch on={settings.checkUpdateOnStart} onClick={() => onSave({ checkUpdateOnStart: !settings.checkUpdateOnStart })} label="启动时检查更新" />
          </div>
        </section>

        <section className="panel" data-section="priority">
          <h3 className="panel-title"><Icon name="layers" size={16} /> 文件优先级
            <button className="panel-reset" onClick={() => onReset('priority')}>恢复默认</button>
          </h3>
          <p className="panel-desc">解析结果默认按此顺序显示，越靠前越优先；可在解析页临时切换大小/时长排序。</p>
          <div className="priority-list">
            {settings.kindPriority.map((kind, index) => (
              <div
                className="priority-row"
                key={kind}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData('text/plain', String(index))
                  event.dataTransfer.effectAllowed = 'move'
                }}
                onDragOver={(event) => {
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  const from = Number(event.dataTransfer.getData('text/plain'))
                  if (Number.isFinite(from)) movePriorityTo(from, index)
                }}
              >
                <span className="drag-handle" title="拖拽排序">⋮⋮</span>
                <input
                  className="input priority-input"
                  type="number"
                  min={1}
                  max={settings.kindPriority.length}
                  value={index + 1}
                  title="输入编号直接排序"
                  onChange={(event) => {
                    const value = Number(event.target.value)
                    if (Number.isInteger(value) && value >= 1 && value <= settings.kindPriority.length) {
                      movePriorityTo(index, value - 1)
                    }
                  }}
                />
                <span className="priority-name">{KIND_LABEL[kind]}</span>
                <div className="priority-actions">
                  <button className="icon-btn" disabled={index === 0} onClick={() => movePriority(index, -1)} title="上移">↑</button>
                  <button className="icon-btn" disabled={index === settings.kindPriority.length - 1} onClick={() => movePriority(index, 1)} title="下移">↓</button>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="panel" data-section="appearance">
          <h3 className="panel-title"><Icon name="sun" size={16} /> 外观
            <button className="panel-reset" onClick={() => onReset('appearance')}>恢复默认</button>
          </h3>
          <p className="panel-desc">蓝白亮色与蓝黑暗色两套主题，可跟随系统自动切换。</p>

          <div className="field">
            <div className="field-info">
              <div className="field-label">头像与称呼</div>
              <div className="field-hint">只保存在本机：头像显示在侧栏和首页问候，称呼用于首页「早上好，xx」</div>
            </div>
            <div className="field-control profile-control">
              <div className="profile-row">
                <span className="avatar-preview">
                  {settings.avatar ? <img src={settings.avatar} alt="头像" /> : <Icon name="image" size={18} />}
                </span>
                <label className="btn btn-sm">
                  <Icon name="folder" size={14} /> 选择头像
                  <input type="file" accept="image/*" hidden onChange={pickAvatar} />
                </label>
                {settings.avatar ? (
                  <button className="btn btn-sm" onClick={() => onSave({ avatar: '' })}>移除</button>
                ) : null}
              </div>
              <input
                className="input"
                style={{ maxWidth: 200 }}
                value={nickname}
                placeholder="怎么称呼你"
                maxLength={40}
                onChange={(event) => setNickname(event.target.value)}
                onBlur={() => onSave({ nickname: nickname.trim() })}
              />
            </div>
          </div>
          <div className="appearance-preview">
            <span className="avatar-preview">
              {settings.avatar ? <img src={settings.avatar} alt="" /> : <span className="avatar-letter">{(settings.nickname || '本').slice(0, 1)}</span>}
            </span>
            <div>
              <div className="appearance-preview-title">{greetingText()}{settings.nickname ? '，' + settings.nickname : ''}</div>
              <div className="appearance-preview-sub">这是首页问候的预览；侧栏也会显示头像与称呼</div>
            </div>
          </div>
          <div className="theme-switch" style={{ maxWidth: 380 }}>
            <button className={'theme-btn' + (settings.theme === 'light' ? ' active' : '')} onClick={() => onSave({ theme: 'light' })}>
              <Icon name="sun" size={15} /> 蓝白亮色
            </button>
            <button className={'theme-btn' + (settings.theme === 'dark' ? ' active' : '')} onClick={() => onSave({ theme: 'dark' })}>
              <Icon name="moon" size={15} /> 蓝黑暗色
            </button>
            <button className={'theme-btn' + (settings.theme === 'system' ? ' active' : '')} onClick={() => onSave({ theme: 'system' })}>
              <Icon name="monitor" size={15} /> 跟随系统
            </button>
          </div>
          <div className="field">
            <div className="field-info">
              <div className="field-label">关闭窗口时隐藏到托盘</div>
              <div className="field-hint">下载或直播监控继续运行；从托盘菜单可以退出</div>
            </div>
            <div className="field-control">
              <Switch on={settings.closeToTray} onClick={() => onSave({ closeToTray: !settings.closeToTray })} label="关闭窗口时最小化到托盘" />
            </div>
          </div>
        </section>
      </div>

      <div>
        <section className="panel" data-section="about">
          <h3 className="panel-title"><Icon name="cpu" size={16} /> 内置引擎</h3>
          <p className="panel-desc">随安装包一起分发，无需额外配置环境。</p>

          <div className="engine-item">
            <span className={'engine-dot' + (engines?.ffmpeg ? ' ok' : '')} />
            <span className="engine-name">ffmpeg</span>
            <span className="engine-ver">{engines?.ffmpeg ? engines.ffmpegVersion || '已就绪' : '未找到'}</span>
          </div>
          <div className="engine-item" style={{ marginBottom: 0 }}>
            <span className={'engine-dot' + (engines?.ytdlp ? ' ok' : '')} />
            <span className="engine-name">yt-dlp</span>
            <span className="engine-ver">{engines?.ytdlp ? engines.ytdlpVersion || '已就绪' : '未找到'}</span>
          </div>

          <button className="btn btn-sm" style={{ marginTop: 12 }} onClick={onRefreshEngines}>
            <Icon name="refresh" size={14} /> 重新检测
          </button>
          {engines && !engines.ffmpeg ? (
            <div className="legal" style={{ marginTop: 12 }}>
              <Icon name="shield" size={15} />
              未找到 ffmpeg，HLS / DASH 合并将退化为原始分片拼接。请确认安装目录下的 bin 文件夹包含 ffmpeg.exe。
            </div>
          ) : null}
        </section>

        <section className="panel" data-section="about">
          <h3 className="panel-title"><Icon name="shield" size={16} /> 关于 OmniFetch</h3>
          <p className="panel-desc">开源 · GPL-3.0 License · 本地运行，不上传任何数据。</p>

          <div className="field">
            <div className="field-info">
              <div className="field-label">版本</div>
              <div className="field-hint">OmniFetch {prettyVersion(info?.version) || '1.0.0'}</div>
            </div>
            <div className="field-control">
              <span className="engine-ver">Electron {info?.electron ?? '-'}</span>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">作者</div>
              <div className="field-hint">cookiesky · cookiesky.cn</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={() => onOpen('https://cookiesky.cn')}>
                <Icon name="external" size={14} /> 访问主页
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">检查更新</div>
              <div className="field-hint">
                {updateCheckError
                  ? '检查更新失败：' + updateCheckError
                  : updateInfo
                    ? updateInfo.checkFailed
                      ? '更新源暂不可达，可手动下载最新版'
                      : updateInfo.hasUpdate
                        ? '发现新版本 ' + updateInfo.latest + '，可前往下载'
                        : '当前已是最新版本（' + updateInfo.current + '）'
                    : '启动时自动检查 · 优先读取 GitHub Releases 最新版本'}
              </div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={onCheckUpdate} disabled={checkingUpdate || updateBusy}>
                <Icon name="refresh" size={14} /> {checkingUpdate ? '检查中…' : updateBusy ? '更新进行中…' : '检查更新'}
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">手动下载</div>
              <div className="field-hint">自动更新不可用时可前往网盘下载最新安装包（提取码 2026）</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={() => onOpen('https://pan.baidu.com/s/1kwmaVx1uF_gL2PbgaaHgLw?pwd=2026')}>
                <Icon name="external" size={14} /> 打开网盘
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">数据文件夹</div>
              <div className="field-hint">设置、下载记录、登录状态、插件都在这里，覆盖安装 / 升级不会丢失：{info?.userData || '—'}</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={() => { if (info?.userData) void api.openPath(info.userData) }}>
                <Icon name="folder" size={14} /> 打开
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">更新日志</div>
              <div className="field-hint">查看每个版本的新功能、改进与修复</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={() => setSection('changelog')}>
                <Icon name="clock" size={14} /> 查看
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">项目官网</div>
              <div className="field-hint">功能说明、更新日志与最新下载</div>
            </div>
            <div className="field-control">
              <button className="btn btn-sm" onClick={() => onOpen('https://ominifetch.readthedocs.io/')}>
                <Icon name="external" size={14} /> 访问官网
              </button>
            </div>
          </div>

          <div className="field">
            <div className="field-info">
              <div className="field-label">恢复默认</div>
              <div className="field-hint">重置全部设置（下载目录、解析、外观、文件优先级）</div>
            </div>
            <div className="field-control">
              <button
                className="btn btn-sm btn-danger"
                onClick={() => {
                  if (window.confirm('确定要恢复全部默认设置吗？下载目录会重置为「下载/OmniFetch」。')) onReset('all')
                }}
              >
                <Icon name="refresh" size={14} /> 全部恢复默认
              </button>
            </div>
          </div>

          <div className="about-links">
            <a onClick={(e) => { e.preventDefault(); onOpen('https://cookiesky.cn') }} href="#">cookiesky.cn</a>
            <a onClick={(e) => { e.preventDefault(); onOpen('https://github.com/cookiesky01/OminiFetch') }} href="#">GitHub</a>
            <a onClick={(e) => { e.preventDefault(); onOpen('https://github.com/yt-dlp/yt-dlp') }} href="#">yt-dlp 项目</a>
            <a onClick={(e) => { e.preventDefault(); onOpen('https://ffmpeg.org/') }} href="#">FFmpeg</a>
            <a onClick={(e) => { e.preventDefault(); onOpen('https://www.gnu.org/licenses/gpl-3.0.html') }} href="#">GPL-3.0 License</a>
          </div>

          <div className="legal">
            <Icon name="shield" size={15} />
            <span>
              仅供下载你本人有权访问的公开内容或已登录账号可见内容。本软件不包含 DRM 破解、付费墙绕过能力；请遵守目标站点条款与当地法律。
            </span>
          </div>
        </section>

        <section className="panel" data-section="changelog">
          <h3 className="panel-title"><Icon name="clock" size={16} /> 更新日志</h3>
          <p className="panel-desc">默认展开最新版本，点击版本号可展开或收起。</p>
          <Changelog onOpen={onOpen} />
        </section>
      </div>
    </div>
      </div>
  )
}
