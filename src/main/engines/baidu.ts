import fs from 'node:fs'
import { session } from 'electron'
import { BAIDU_UA, resolveBaiduShare, downloadBaiduFile } from '../baidu'
import { downloadHttp } from './http'
import { EngineInput, EngineOutput, throwIfAborted } from './types'

export async function downloadBaidu(input: EngineInput): Promise<EngineOutput> {
  const info = input.baidu
  if (!info) throw new Error('缺少百度网盘文件信息')
  throwIfAborted(input.runtime.signal)
  let cookies = ''
  try {
    const stored = await session.fromPartition('persist:omni').cookies.get({ domain: '.baidu.com' })
    cookies = stored.map((cookie) => cookie.name + '=' + cookie.value).join('; ')
  } catch {
    /* 未登录时为空 */
  }
  input.runtime.note?.('解析百度网盘直链…')
  const resolved = await resolveBaiduShare(info.shareUrl || input.url, info.pwd, cookies, undefined, info.fid, input.runtime.signal)
  throwIfAborted(input.runtime.signal)
  input.runtime.note?.('开始下载 ' + resolved.filename)
  // 直链同样支持 Range：优先走多连接分片引擎（断点续传 + 全局限速 + 自适应块），
  // 失败时回退到单连接的网盘专用下载（个别直链会拒绝 Range）。
  try {
    return await downloadHttp({
      ...input,
      url: resolved.dlink,
      headers: { ...(input.headers ?? {}), 'User-Agent': BAIDU_UA, Referer: 'https://pan.baidu.com/' },
      direct: true
    })
  } catch (err) {
    if (input.runtime.signal.aborted) throw err
    input.runtime.note?.('多连接下载失败，回退单连接：' + (err as Error).message)
  }
  throwIfAborted(input.runtime.signal)
  await downloadBaiduFile(
    resolved.dlink,
    input.savePath,
    (received, total) => input.runtime.progress(received, total, '下载中'),
    input.runtime.signal
  )
  return { file: input.savePath, totalBytes: fs.statSync(input.savePath).size }
}
