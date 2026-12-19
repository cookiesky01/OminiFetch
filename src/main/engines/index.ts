import { EngineInput, EngineOutput } from './types'
import { downloadHttp } from './http'
import { downloadHls } from './hls'
import { downloadDash } from './dash'
import { downloadYtdlp } from './ytdlp'
import { downloadPage } from './page'
import { downloadBaidu } from './baidu'
import { downloadNetdisk } from './netdisk'
import { downloadMerge } from './merge'
import { downloadDanmaku } from './danmaku'
import { downloadTorrent } from './torrent'

export async function runEngine(engine: string, input: EngineInput): Promise<EngineOutput> {
  switch (engine) {
    case 'hls':
      return downloadHls(input)
    case 'dash':
      return downloadDash(input)
    case 'page':
      return downloadPage(input)
    case 'baidu':
      return downloadBaidu(input)
    case 'netdisk':
      return downloadNetdisk(input)
    case 'merge':
      return downloadMerge(input)
    case 'danmaku':
      return downloadDanmaku(input)
    case 'torrent':
      return downloadTorrent(input)
    case 'ytdlp':
      return downloadYtdlp({
        url: input.url,
        formatId: input.formatHint,
        savePath: input.savePath,
        tempDir: input.tempDir,
        cookiesFile: (input as EngineInput & { cookiesFile?: string }).cookiesFile,
        connections: input.connections,
        speedLimitKbps: input.speedLimitKbps,
        clip: input.clip,
        runtime: input.runtime
      })
    case 'http':
    default:
      return downloadHttp(input)
  }
}
