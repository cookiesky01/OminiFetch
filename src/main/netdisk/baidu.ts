// 百度网盘适配器：复用现有 src/main/baidu.ts 的分享解析逻辑（页面解析 + 提取码 + 直链签名）
import type { NetdiskFileRef, NetdiskItemRef } from '../../shared/netdisk'
import { BAIDU_UA, listBaiduShare, resolveBaiduShare } from '../baidu'
import type { NetdiskAdapter, NetdiskContext, NetdiskListResult, NetdiskResolveResult } from './types'

function shareUrlOf(ref: NetdiskItemRef): string {
  return /pan\.baidu\.com\/s\//i.test(ref.shareUrl) ? ref.shareUrl : 'https://pan.baidu.com/s/1' + ref.shareId
}

export const baiduAdapter: NetdiskAdapter = {
  provider: 'baidu',
  label: '百度网盘',
  loginUrl: 'https://pan.baidu.com',
  needsLogin: true,

  async list(ref: NetdiskItemRef, ctx: NetdiskContext): Promise<NetdiskListResult> {
    const mapEntry = (entry: { fid: string; filename: string; path: string; size: number }) => {
      const dir = String(entry.path || '/').replace(/^\/+|\/+$/g, '')
      return {
        fileId: entry.fid,
        name: entry.filename,
        relPath: dir ? dir + '/' + entry.filename : entry.filename,
        size: entry.size || undefined
      }
    }
    // skipOld=false：这里是「网盘资源」分类，分享里的 old 历史版本目录也要列出来（更新场景的跳过逻辑不适用）
    const entries = await listBaiduShare(shareUrlOf(ref), ref.pwd, {
      skipOld: false,
      cookies: ctx.cookie,
      signal: ctx.signal,
      onEntries: (batch) => ctx.onFiles?.(batch.map(mapEntry))
    })
    return {
      title: undefined,
      files: entries.map(mapEntry)
    }
  },

  async resolve(ref: NetdiskItemRef, file: NetdiskFileRef, ctx: NetdiskContext): Promise<NetdiskResolveResult> {
    if (!file.fileId) throw new Error('百度网盘文件信息缺失，请重新解析分享链接')
    const resolved = await resolveBaiduShare(shareUrlOf(ref), ref.pwd, ctx.cookie, undefined, file.fileId, ctx.signal)
    ctx.note?.('已获取百度网盘下载地址')
    return {
      url: resolved.dlink,
      filename: resolved.filename,
      size: resolved.size,
      headers: { 'User-Agent': BAIDU_UA, Referer: 'https://pan.baidu.com/' }
    }
  }
}
