import { useMemo, useState } from 'react'
import type { Settings } from '../../../shared/types'
import { Icon } from '../icons'
import { api } from '../api'

const IMAGE_FORMATS = ['jpg', 'png', 'webp', 'bmp']
const AUDIO_FORMATS = ['mp3', 'm4a', 'flac', 'wav']
const VIDEO_FORMATS = ['mp4', 'mkv', 'webm', 'gif']

interface Props {
  settings: Settings | null
  onToast: (text: string, kind?: 'ok' | 'err' | 'info') => void
}

function kindOf(file: string): 'image' | 'audio' | 'video' | 'other' {
  const ext = file.split('.').pop()?.toLowerCase() ?? ''
  if (IMAGE_FORMATS.includes(ext)) return 'image'
  if (AUDIO_FORMATS.includes(ext)) return 'audio'
  if (['mp4', 'mkv', 'mov', 'avi', 'flv', 'webm', 'm4v'].includes(ext)) return 'video'
  return 'other'
}

export function ConvertView({ settings, onToast }: Props) {
  const [files, setFiles] = useState<string[]>([])
  const [format, setFormat] = useState('mp4')
  const [outDir, setOutDir] = useState(settings?.downloadDir ?? '')
  const [sameAsInput, setSameAsInput] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ outputs: string[]; errors: string[] } | null>(null)
  const [dragOver, setDragOver] = useState(false)

  const formats = useMemo(() => {
    const kinds = new Set(files.map(kindOf))
    const options: string[] = []
    if (kinds.has('video') || kinds.has('other')) options.push(...VIDEO_FORMATS)
    if (kinds.has('audio') || kinds.has('other')) options.push(...AUDIO_FORMATS)
    if (kinds.has('image') || kinds.has('other')) options.push(...IMAGE_FORMATS)
    const result = [...new Set(options)]
    return result.length ? result : VIDEO_FORMATS
  }, [files])

  const addPaths = (picked: string[]) => {
    if (!picked.length) return
    setFiles((prev) => [...new Set([...prev, ...picked])])
    const first = kindOf(picked[0])
    const next = first === 'image' ? 'png' : first === 'audio' ? 'mp3' : 'mp4'
    setFormat(next)
    onToast('已选择 ' + picked.length + ' 个文件', 'ok')
  }

  const pick = async () => {
    addPaths(await api.pickConvertFiles())
  }

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault()
    setDragOver(false)
    const paths = [...event.dataTransfer.files]
      .map((file) => api.getPathForFile(file))
      .filter((value): value is string => Boolean(value))
    addPaths(paths)
  }

  const openOutput = async () => {
    const first = result?.outputs[0]
    let dir = ''
    if (first) dir = first.slice(0, Math.max(first.lastIndexOf('\\'), first.lastIndexOf('/')))
    if (!dir) {
      if (sameAsInput && files[0]) dir = files[0].slice(0, Math.max(files[0].lastIndexOf('\\'), files[0].lastIndexOf('/')))
      else dir = outDir || settings?.downloadDir || ''
    }
    if (dir) {
      const error = await api.openPath(dir)
      if (error) onToast(error, 'err')
    }
  }

  const run = async () => {
    if (!files.length) {
      onToast('请先选择要转换的文件', 'err')
      return
    }
    setBusy(true)
    setResult(null)
    try {
      const res = await api.convertFiles(files, format, outDir || settings?.downloadDir || '', sameAsInput)
      setResult(res)
      onToast('转换完成：' + res.outputs.length + ' 个成功' + (res.errors.length ? '，' + res.errors.length + ' 个失败' : ''), res.errors.length ? 'err' : 'ok')
    } catch (err) {
      onToast('转换失败：' + (err as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="convert-view">
      <div
        className={'panel' + (dragOver ? ' drop-active' : '')}
        onDragOver={(event) => {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <h3 className="panel-title"><Icon name="refresh" size={16} /> 格式转换</h3>
        <p className="panel-desc">图片、音频、视频本地转码，使用内置 ffmpeg，不上传文件。</p>
        <div className="field">
          <div className="field-info">
            <div className="field-label">文件</div>
            <div className="field-hint">支持 MP4 / MKV / MOV / MP3 / M4A / WAV / FLAC / JPG / PNG / WEBP 等</div>
          </div>
          <div className="field-control">
            <button className="btn btn-sm" onClick={() => void pick()} disabled={busy}>
              <Icon name="plus" size={14} /> 选择文件
            </button>
          </div>
        </div>

        {files.length ? (
          <div className="convert-files">
            {files.map((file) => (
              <div className="convert-file" key={file}>
                <span className="convert-file-name" title={file}>{file.split(/[\\/]/).pop()}</span>
                <button className="icon-btn" title="移除" onClick={() => setFiles(files.filter((f) => f !== file))}>
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="convert-empty">
            <Icon name="refresh" size={26} />
            <p>{dragOver ? '松开鼠标添加文件' : '把文件拖到这里，或点击「选择文件」'}</p>
          </div>
        )}

        <div className="field">
          <div className="field-info">
            <div className="field-label">输出格式</div>
            <div className="field-hint">图片可转 PNG / JPG / WEBP；音频 MP3 / M4A / FLAC / WAV；视频 MP4 / MKV / WEBM / GIF</div>
          </div>
          <div className="field-control">
            <select className="select" value={format} onChange={(e) => setFormat(e.target.value)}>
              {formats.map((item) => (
                <option value={item} key={item}>{item.toUpperCase()}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="field">
          <div className="field-info">
            <div className="field-label">输出位置</div>
            <div className="field-hint">
              {sameAsInput ? '保存到每个源文件所在目录' : outDir || settings?.downloadDir || '默认下载目录'}
              {settings?.openFolderAfter ? ' · 完成后自动打开目录' : ''}
            </div>
          </div>
          <div className="field-control" style={{ gap: 8 }}>
            <select className="select" value={sameAsInput ? 'same' : 'dir'} onChange={(e) => setSameAsInput(e.target.value === 'same')}>
              <option value="dir">下载目录</option>
              <option value="same">与输入目录一致</option>
            </select>
          </div>
        </div>

        <div className="convert-actions">
          <button className="btn btn-primary" disabled={busy || !files.length} onClick={() => void run()}>
            <Icon name="refresh" size={15} /> {busy ? '转换中…' : '开始转换'}
          </button>
          {files.length ? <button className="btn btn-sm" onClick={() => setFiles([])} disabled={busy}>清空</button> : null}
          <button className="btn btn-sm" onClick={() => void openOutput()} disabled={!files.length && !result?.outputs.length}>
            <Icon name="folder" size={14} /> 打开输出目录
          </button>
        </div>

        {result ? (
          <div className="convert-result">
            {result.outputs.map((output) => (
              <div key={output} className="convert-result-row">
                <Icon name="check" size={14} /> <span title={output}>{output}</span>
              </div>
            ))}
            {result.errors.map((error) => (
              <div key={error} className="convert-result-row error">
                <Icon name="close" size={14} /> <span>{error}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
