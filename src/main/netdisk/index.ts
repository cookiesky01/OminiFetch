// 网盘适配器注册表：analyze（列文件）和下载引擎（解析直链）都通过这里取平台实现
import type { NetdiskProvider } from '../../shared/netdisk'
import type { NetdiskAdapter } from './types'
import { baiduAdapter } from './baidu'
import { quarkAdapter } from './quark'
import { pan123Adapter } from './pan123'
import { megaAdapter } from './mega'

const ADAPTERS: Record<NetdiskProvider, NetdiskAdapter> = {
  baidu: baiduAdapter,
  quark: quarkAdapter,
  pan123: pan123Adapter,
  mega: megaAdapter
}

export function getNetdiskAdapter(provider: NetdiskProvider): NetdiskAdapter | undefined {
  return ADAPTERS[provider]
}

export function isSupportedNetdisk(provider: string): provider is NetdiskProvider {
  return provider === 'baidu' || provider === 'quark' || provider === 'pan123' || provider === 'mega'
}

export { baiduAdapter, quarkAdapter, pan123Adapter, megaAdapter }
