// 网盘平台适配器接口：每个平台实现「列出分享里的文件」和「把单个文件解析成直链」。
// 适配器保持纯函数风格（不 import electron），cookie 由调用方传入，便于单元测试。
import type { NetdiskFileRef, NetdiskItemRef, NetdiskProvider } from '../../shared/netdisk'

export interface NetdiskFile extends NetdiskFileRef {
  /** 相对分享根目录的路径（子目录里的文件带「子目录/文件名」），用于界面标题与同名区分 */
  relPath: string
  isDir?: boolean
}

export interface NetdiskListResult {
  /** 分享标题（没有时用第一条文件名） */
  title?: string
  files: NetdiskFile[]
}

export interface NetdiskResolveResult {
  url: string
  headers?: Record<string, string>
  filename?: string
  size?: number
}

export interface NetdiskContext {
  /** 浏览器登录后拿到的 Cookie 头（未登录时为空字符串） */
  cookie?: string
  signal?: AbortSignal
  /** 测试注入的 fetch；生产环境不传，使用全局 fetch */
  fetchImpl?: typeof fetch
  note?: (message: string) => void
  /** 分批返回已读到的文件，便于界面先显示/搜索，不必等整个分享列完 */
  onFiles?: (files: NetdiskFile[]) => void
}

export interface NetdiskAdapter {
  readonly provider: NetdiskProvider
  readonly label: string
  readonly loginUrl: string
  readonly needsLogin: boolean
  /** 列分享文件（大多数平台不需要登录；登录后可看到更多/不触发风控） */
  list(ref: NetdiskItemRef, ctx: NetdiskContext): Promise<NetdiskListResult>
  /** 单个文件 → 可下载直链 */
  resolve(ref: NetdiskItemRef, file: NetdiskFileRef, ctx: NetdiskContext): Promise<NetdiskResolveResult>
}
