import { downloadTorrentFile } from '../torrent'
import { EngineInput, EngineOutput } from './types'

export async function downloadTorrent(input: EngineInput): Promise<EngineOutput> {
  if (!input.torrent) throw new Error('缺少种子文件信息')
  return downloadTorrentFile({
    source: input.torrent.source,
    fileIndex: input.torrent.fileIndex,
    savePath: input.savePath,
    tempDir: input.tempDir,
    signal: input.runtime.signal,
    progress: (received, total, stage) => input.runtime.progress(received, total, stage)
  })
}
