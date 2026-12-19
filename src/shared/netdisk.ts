// 网盘资源的公共类型与平台信息（主进程 / 渲染进程 / 单元测试共用，不能引入 node 或 electron）

export type NetdiskProvider = 'baidu' | 'quark' | 'pan123' | 'mega'

export interface NetdiskProviderMeta {
  id: NetdiskProvider
  /** 界面显示名 */
  label: string
  /** 内置浏览器登录地址（下载前需要登录的平台） */
  loginUrl: string
  /** 下载是否需要先登录 */
  needsLogin: boolean
  /** 分享链接的域名（用于登录地址匹配 / 文案） */
  hosts: string[]
}

export const NETDISK_PROVIDERS: NetdiskProviderMeta[] = [
  { id: 'baidu', label: '百度网盘', loginUrl: 'https://pan.baidu.com', needsLogin: true, hosts: ['pan.baidu.com', 'yun.baidu.com'] },
  { id: 'quark', label: '夸克网盘', loginUrl: 'https://pan.quark.cn', needsLogin: true, hosts: ['pan.quark.cn'] },
  {
    id: 'pan123',
    label: '123云盘',
    loginUrl: 'https://www.123pan.com',
    needsLogin: true,
    hosts: ['123pan.com', '123pan.cn', '123684.com', '123865.com', '123912.com', '123592.com', 'share.123pan.cn']
  },
  { id: 'mega', label: 'Mega', loginUrl: 'https://mega.nz', needsLogin: false, hosts: ['mega.nz', 'mega.co.nz', 'mega.io'] }
]

const PROVIDER_MAP = new Map<NetdiskProvider, NetdiskProviderMeta>(NETDISK_PROVIDERS.map((item) => [item.id, item]))

export function netdiskProviderMeta(id: NetdiskProvider): NetdiskProviderMeta | undefined {
  return PROVIDER_MAP.get(id)
}

export function netdiskProviderLabel(id: NetdiskProvider): string {
  return PROVIDER_MAP.get(id)?.label ?? '网盘'
}

/** 平台私有参数（解析下载地址需要，随任务一起持久化；全部是可 JSON 序列化的标量） */
export interface NetdiskFileData {
  [key: string]: string | number | boolean | undefined
}

/** 网盘里的一个文件（用于界面展示 / 下载任务） */
export interface NetdiskFileRef {
  fileId: string
  name: string
  /** 相对分享根目录的路径（含子目录），用于界面还原文件夹层级 */
  path?: string
  size?: number
  data?: NetdiskFileData
}

/** ResourceItem.netdisk：这条资源来自哪个网盘分享的哪个文件 */
export interface NetdiskItemRef {
  provider: NetdiskProvider
  shareId: string
  shareUrl: string
  pwd?: string
  extra?: NetdiskFileData
  file: NetdiskFileRef
}

// ---------------------------------------------------------------------------
// 网盘登录（渲染进程 / preload 共用，只描述界面需要的结构）
// ---------------------------------------------------------------------------

/** 支持的「应用内登录」方式：目前只有 123 云盘需要扫码换令牌 */
export type NetdiskLoginProvider = 'pan123'

/** 登录二维码（qrImage 是可直接放进 <img src> 的 data URL） */
export interface NetdiskLoginQr {
  provider: NetdiskLoginProvider
  uniId: string
  qrImage: string
  hint: string
}

/** 登录后可展示的账号信息 */
export interface NetdiskAccount {
  uid: string
  nickname: string
  vip: boolean
  vipLabel: string
}

/** 扫码轮询结果 */
export type NetdiskLoginPoll =
  | { status: 'waiting' | 'scanned' | 'rejected' | 'expired' }
  | { status: 'confirmed'; account: NetdiskAccount }

/** 当前登录态（应用启动时读取本地保存的令牌） */
export interface NetdiskLoginState {
  provider: NetdiskLoginProvider
  loggedIn: boolean
  account?: NetdiskAccount
}

