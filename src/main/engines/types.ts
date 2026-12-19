export interface DownloadRuntime {
  signal: AbortSignal
  progress(received: number, total: number, stage?: string): void
  note?(message: string): void
}

export interface EngineInput {
  taskId: string
  url: string
  /** 同一文件的其他候选直链（不同 CDN 节点）；优先测速选最快，慢连接可换线 */
  candidateUrls?: string[]
  headers?: Record<string, string>
  savePath: string
  tempDir: string
  connections: number
  speedLimitKbps: number
  runtime: DownloadRuntime
  /** HLS: 选中的子播放列表 URL；yt-dlp: format selector；DASH: dash:<videoIndex>:<audioIndex> */
  variantUrl?: string
  formatHint?: string
  pageUrl?: string
  cookiesFile?: string
  baidu?: { fid: string; filename: string; pwd?: string; shareUrl: string }
  /** 网盘资源（engine=netdisk 时使用） */
  netdisk?: import('../../shared/netdisk').NetdiskItemRef
  /** 解析结果已确定为直链文件，跳过 HTML/媒体类型探测 */
  direct?: boolean
  /** 直播任务：HLS 引擎据此进入「持续轮询播放列表」的录制模式 */
  live?: boolean
  /**
   * 直播断流重连时重新解析地址（斗鱼等平台的直链带 5 分钟过期参数）。
   * 返回 null 表示这次没拿到新地址，引擎继续用旧地址重试。
   */
  refreshLiveUrl?: () => Promise<string | null>
  /** merge: 需要一起合并的音频直链 */
  audioUrl?: string
  /** hls: 主清单里分离出来的音频播放列表（EXT-X-MEDIA TYPE=AUDIO） */
  audioPlaylistUrl?: string
  /** 只下载指定片段（秒） */
  clip?: { start: number; end: number }
  /** 磁力 / BT */
  torrent?: { source: string; fileIndex: number; path: string; name: string }
}

export interface EngineOutput {
  file: string
  totalBytes: number
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const err = new Error('ABORTED')
    err.name = 'AbortError'
    throw err
  }
}

export function isAbortError(err: unknown): boolean {
  const e = err as { name?: string; message?: string }
  return e?.name === 'AbortError' || e?.message === 'ABORTED'
}
