import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { app, shell } from 'electron'
import type { PluginInfo, ResourceItem } from '../shared/types'
import { extOf, filenameFromUrl, kindFromExt, siteOf } from './util/classify'
import { requestBuffer } from './util/net'
import { ytdlpProbe, ytdlpProbeDetailed } from './engines/ytdlp'
import { exportCookiesFor } from './util/cookies'
import { sniffPage } from './sniff'
import { parseM3u8 } from './media/m3u8'
import { getSettings } from './settings'

interface Manifest {
  id?: string
  name?: string
  version?: string
  description?: string
  author?: string
  match?: string
  entry?: string
  official?: boolean
  /** 技能执行超时（毫秒），默认 120000，最大 180000 */
  timeoutMs?: number
  /** 技能能力声明（仅用于文档/提示）：video/audio/gallery/document */
  capabilities?: string[]
}

function pluginRoot(): string {
  const dir = path.join(app.getPath('userData'), 'plugins')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function configPath(): string {
  return path.join(app.getPath('userData'), 'plugins.json')
}

const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PLUGIN_MATCH_MAX = 300
const PLUGIN_ENTRY_MAX_BYTES = 2 * 1024 * 1024

/**
 * 插件 id 白名单校验：只允许安全字符，且解析后的目录必须位于 plugins 根目录下。
 * 防的是 id='..' / '../..' 这类让 rmSync 递归删掉用户数据目录的路径穿越。
 */
function safePluginId(raw: unknown): string {
  const id = String(raw ?? '').trim()
  if (!PLUGIN_ID_RE.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw new Error('插件 id 不合法：' + id.slice(0, 64))
  }
  const root = path.resolve(pluginRoot())
  const target = path.resolve(root, id)
  if (!target.startsWith(root + path.sep)) throw new Error('插件路径越界')
  return id
}

/** 只在 plugins 根目录内递归删除，防止调用方拼出越界路径 */
function removePluginDir(dir: string): void {
  const root = path.resolve(pluginRoot())
  const target = path.resolve(dir)
  if (target === root || !target.startsWith(root + path.sep)) return
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/**
 * manifest.match 校验：限制长度并拒绝 (a+)+ / (a*)* 这类嵌套量词，
 * 否则恶意正则会每次匹配都卡死主线程（ReDoS）。
 */
function validateMatch(match: string): void {
  if (match.length > PLUGIN_MATCH_MAX) throw new Error('manifest.match 过长（上限 ' + PLUGIN_MATCH_MAX + ' 字符）')
  if (/\([^()]*[+*][^()]*\)[+*{]/.test(match)) {
    throw new Error('manifest.match 包含高风险的嵌套量词（如 (a+)+）')
  }
  new RegExp(match)
}

/** entry 必须落在插件目录内，且体积有上限（避免读入超大文件） */
function pluginEntryPath(dir: string, entry: unknown): string {
  const root = path.resolve(dir)
  const full = path.resolve(root, String(entry || 'index.js'))
  if (!full.startsWith(root + path.sep)) throw new Error('manifest.entry 越界')
  if (!fs.existsSync(full)) throw new Error('入口文件不存在')
  if (fs.statSync(full).size > PLUGIN_ENTRY_MAX_BYTES) throw new Error('插件入口文件过大')
  return full
}

/** 插件返回的请求头直接进 net.request 会被 CRLF 注入，这里只保留可打印 ASCII */
function sanitizeHeaders(input: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input || typeof input !== 'object') return out
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/.test(key)) continue
    const text = String(value ?? '')
    if (!text || text.length > 1024 || /[\r\n\0]/.test(text)) continue
    out[key] = text
  }
  return out
}

function readConfig(): Record<string, boolean> {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8')) as Record<string, boolean>
  } catch {
    return {}
  }
}

function writeConfig(config: Record<string, boolean>): void {
  const file = configPath()
  const tmp = file + '.tmp'
  // 原子写：写到临时文件再改名，避免强退/断电留下半截 JSON（设置会静默回默认）
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest
  } catch {
    return null
  }
}

const OFFICIAL_DOUYIN_ID = 'douyin-official'

const OFFICIAL_DOUYIN_MANIFEST = {
  id: OFFICIAL_DOUYIN_ID,
  name: '抖音视频下载',
  version: '1.1.0',
  description: '官方技能：优先使用本机浏览器（Chrome/Edge）抖音 Cookie，失败会显示具体原因并尝试页面嗅探',
  author: 'cookiesky',
  match: 'douyin\\.com|iesdouyin\\.com',
  entry: 'index.js',
  official: true
}

const OFFICIAL_DOUYIN_CODE = `module.exports = {
  async analyze(url, api) {
    const normalized = (function (value) {
      const m = /[?&]modal_id=(\\d+)/.exec(value)
      return m ? 'https://www.douyin.com/video/' + m[1] : value
    })(url)
    const sources = [undefined, 'edge', 'chrome']
    const errors = []
    for (const browser of sources) {
      try {
        const result = await api.ytdlpDetailed(normalized, browser ? { browser, timeoutMs: 20000 } : { timeoutMs: 20000 })
        if (result && result.error) errors.push((browser || '应用内Cookie') + '：' + result.error)
        const info = result && result.info
        if (!info) continue
        const formats = (info.formats || []).filter((f) => f.url)
        // 图集：多张图片直接返回，交给资源列表逐张下载
        const entries = Array.isArray(info.entries) ? info.entries.filter((e) => e && e.url) : []
        if (entries.length) {
          return entries.slice(0, 30).map(function (entry, index) {
            return {
              url: entry.url,
              title: (info.title || '抖音图集') + ' · 第 ' + (index + 1) + ' 张',
              kind: 'image',
              ext: 'jpg',
              headers: { Referer: 'https://www.douyin.com/' },
              note: '抖音图文'
            }
          })
        }
        // 多清晰度：挑出带高度的纯视频流，按分辨率从高到低
        const variants = formats
          .filter(function (f) { return f.vcodec && f.vcodec !== 'none' && f.height })
          .sort(function (a, b) { return (b.height || 0) - (a.height || 0) })
          .slice(0, 6)
          .map(function (f, index) {
            return {
              id: 'h' + (f.height || index),
              label: (f.height ? f.height + 'P' : '线路 ' + (index + 1)) + (f.format_note ? ' · ' + f.format_note : ''),
              url: f.url,
              height: f.height || undefined,
              bandwidth: f.tbr ? Math.round(f.tbr * 1000) : undefined,
              size: f.filesize || undefined,
              codec: f.vcodec
            }
          })
        const best =
          formats.find((f) => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none' && f.height) ||
          formats.find((f) => f.vcodec && f.vcodec !== 'none') ||
          formats[0]
        const target = info.url || (best && best.url)
        if (target) {
          return [{
            url: variants[0] ? variants[0].url : target,
            title: info.title || '抖音视频',
            kind: 'video',
            ext: info.ext || 'mp4',
            size: (variants[0] && variants[0].size) || info.filesize || undefined,
            duration: info.duration || undefined,
            thumbnail: info.thumbnail || undefined,
            headers: { Referer: 'https://www.douyin.com/' },
            variants: variants.length ? variants : undefined,
            note: '抖音' + (info.uploader ? ' · ' + info.uploader : ''),
            format: 'mp4'
          }]
        }
      } catch (e) {}
    }
    // 兜底 1：用内置浏览器加载页面并读取媒体请求（需要应用内已登录抖音）
    try {
      const outcome = await api.sniff(normalized, { waitMs: 4500 })
      const candidates = [].concat(outcome.domUrls || [], (outcome.captures || []).map(function (c) { return c.url }))
      const video = candidates.find(function (u) {
        return /douyinvod\\.com|\\.mp4(\\?|$)|mime_type=video|video\\/mp4/i.test(String(u))
      })
      if (video) {
        return [{
          url: video,
          title: outcome.pageTitle || '抖音视频',
          kind: 'video',
          ext: 'mp4',
          headers: { Referer: 'https://www.douyin.com/' }
        }]
      }
    } catch (e) {}
    // 兜底 2：公共解析接口（第三方服务，可能不稳定）
    try {
      const endpoint = 'https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(normalized)
      const data = await api.fetchJson(endpoint)
      const item = (data && data.data) || {}
      const play = item.hdplay || item.play || item.wmplay
      if (play) {
        return [{
          url: play,
          title: item.title || '抖音视频',
          kind: 'video',
          ext: 'mp4',
          size: item.size || undefined,
          headers: { Referer: 'https://www.douyin.com/' }
        }]
      }
    } catch (e) {}
    throw new Error(
      '抖音解析失败' +
        (errors.length ? '：' + errors.join('；').slice(0, 500) : '') +
        '；如果提示 Cookie 数据库被占用，请完全关闭 Edge/Chrome 后重试'
    )
  }
}
`

function dirHasManifest(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, 'manifest.json'))
  } catch {
    return false
  }
}

/** 首次运行安装官方技能；用户卸载后不再自动恢复 */
export function ensureOfficialSkills(): void {
  const config = readConfig()
  if (config['__removed_' + OFFICIAL_DOUYIN_ID]) return
  const target = path.join(pluginRoot(), OFFICIAL_DOUYIN_ID)
  const existing = dirHasManifest(target) ? readManifest(target) : null
  if (existing && String(existing.version || '0') === OFFICIAL_DOUYIN_MANIFEST.version) return
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(OFFICIAL_DOUYIN_MANIFEST, null, 2), 'utf8')
  fs.writeFileSync(path.join(target, 'index.js'), OFFICIAL_DOUYIN_CODE, 'utf8')
  config[OFFICIAL_DOUYIN_ID] = true
  writeConfig(config)
}

export function uninstallPlugin(id: string): PluginInfo[] {
  const safeId = safePluginId(id)
  const config = readConfig()
  if (safeId === OFFICIAL_DOUYIN_ID) config['__removed_' + safeId] = true
  delete config[safeId]
  writeConfig(config)
  removePluginDir(path.join(pluginRoot(), safeId))
  return listPlugins()
}

export function listPlugins(): PluginInfo[] {
  ensureOfficialSkills()
  const config = readConfig()
  const rootDir = pluginRoot()
  const out: PluginInfo[] = []
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(rootDir, entry.name)
    const manifest = readManifest(dir)
    if (!manifest) continue
    // manifest.id 不合法时退回目录名；两者都不合法就跳过，避免前端拿到可穿越的 id
    let id: string
    try {
      id = safePluginId(manifest.id || entry.name)
    } catch {
      try {
        id = safePluginId(entry.name)
      } catch {
        continue
      }
    }
    out.push({
      id,
      name: String(manifest.name || id),
      version: String(manifest.version || '0.0.0'),
      description: manifest.description,
      author: manifest.author,
      match: String(manifest.match || '.*'),
      enabled: config[id] !== false,
      dir,
      official: Boolean(manifest.official)
    })
  }
  return out
}

/** 从文件夹安装插件（复制到用户数据目录） */
export function installPlugin(sourceDir: string): PluginInfo {
  const manifest = readManifest(sourceDir)
  if (!manifest) throw new Error('所选文件夹缺少 manifest.json')
  // 不再“静默清洗”成合法 id：'..' 清洗后仍是 '..'，会变成删用户数据目录
  const rawId = String(manifest.id || path.basename(sourceDir)).trim()
  const id = safePluginId(rawId)
  if (manifest.match) {
    try {
      validateMatch(String(manifest.match))
    } catch (err) {
      throw new Error((err as Error).message || 'manifest.match 不是合法正则')
    }
  }
  const target = path.join(pluginRoot(), id)
  // 先确认入口存在且不越界，再复制，避免装进来一个连运行都会越界的插件
  pluginEntryPath(sourceDir, manifest.entry)
  removePluginDir(target)
  fs.cpSync(sourceDir, target, { recursive: true })
  return {
    id,
    name: String(manifest.name || id),
    version: String(manifest.version || '0.0.0'),
    description: manifest.description,
    author: manifest.author,
    match: String(manifest.match || '.*'),
    enabled: true,
    dir: target,
    official: Boolean(manifest.official)
  }
}

/** 恢复被卸载/覆盖的官方技能（清掉“已移除”标记后重新部署） */
export function restoreOfficialSkills(): PluginInfo[] {
  const config = readConfig()
  delete config['__removed_' + OFFICIAL_DOUYIN_ID]
  delete config[OFFICIAL_DOUYIN_ID]
  writeConfig(config)
  removePluginDir(path.join(pluginRoot(), OFFICIAL_DOUYIN_ID))
  ensureOfficialSkills()
  return listPlugins()
}

/** 在文件管理器中打开某个技能目录 */
export function revealPlugin(id: string): Promise<string> {
  const dir = path.join(pluginRoot(), safePluginId(id))
  return shell.openPath(dir)
}

export function togglePlugin(id: string, enabled: boolean): PluginInfo[] {
  const safeId = safePluginId(id)
  const config = readConfig()
  // 保留字段（__removed_*）只能由内部逻辑维护，不允许渲染层随意改写
  if (safeId.startsWith('__')) throw new Error('非法插件 id')
  config[safeId] = enabled
  writeConfig(config)
  return listPlugins()
}

/** 导出技能启用状态（只导出已安装技能的 id → enabled） */
export function pluginStates(): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const plugin of listPlugins()) out[plugin.id] = plugin.enabled
  return out
}

/** 导入备份：只应用本地已安装技能的启用状态，不会安装未知技能 */
export function applyPluginStates(input: unknown): PluginInfo[] {
  if (!input || typeof input !== 'object') return listPlugins()
  const config = readConfig()
  for (const [rawId, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value !== 'boolean') continue
    let id: string
    try {
      id = safePluginId(rawId)
    } catch {
      continue
    }
    if (id.startsWith('__')) continue
    config[id] = value
    if (id === OFFICIAL_DOUYIN_ID && value) delete config['__removed_' + id]
  }
  writeConfig(config)
  return listPlugins()
}

export function openPluginFolder(): Promise<string> {
  return shell.openPath(pluginRoot())
}

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('插件执行超时')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/** 运行匹配当前 URL 的插件，返回可直接下载的资源项 */
export async function runPluginsForUrl(url: string, warnings?: string[]): Promise<ResourceItem[]> {
  const items: ResourceItem[] = []
  for (const plugin of listPlugins()) {
    if (!plugin.enabled) continue
    try {
      let matcher: RegExp
      try {
        validateMatch(plugin.match)
        matcher = new RegExp(plugin.match, 'i')
      } catch {
        warnings?.push('技能「' + plugin.name + '」的匹配规则非法，已跳过')
        continue
      }
      if (!matcher.test(url)) continue
      const manifest = readManifest(plugin.dir)
      const entry = pluginEntryPath(plugin.dir, manifest?.entry)
      const code = fs.readFileSync(entry, 'utf8')
      // vm 不是安全边界：只做最小暴露，并禁用上下文内的 eval/new Function 作为基础加固；
      // 插件本身仍视为“用户信任的本地代码”（彻底隔离需要子进程，见已知限制）。
      const module = { exports: {} as Record<string, unknown> }
      const sandbox = {
        module,
        exports: module.exports,
        console: {
          log: (...args: unknown[]) => console.log('[plugin:' + plugin.id + ']', ...args),
          info: (...args: unknown[]) => console.info('[plugin:' + plugin.id + ']', ...args),
          warn: (...args: unknown[]) => console.warn('[plugin:' + plugin.id + ']', ...args),
          error: (...args: unknown[]) => console.error('[plugin:' + plugin.id + ']', ...args)
        },
        URL,
        URLSearchParams,
        TextDecoder,
        TextEncoder,
        setTimeout,
        clearTimeout
      }
      const context = vm.createContext(sandbox, {
        name: 'plugin:' + plugin.id,
        codeGeneration: { strings: false, wasm: false }
      })
      vm.runInContext(code, context, { timeout: 5000, displayErrors: true })
      const exported = module.exports as { analyze?: (url: string, api: unknown) => Promise<unknown> }
      if (typeof exported.analyze !== 'function') continue

      const api = {
        fetchText: async (target: string, options?: { headers?: Record<string, string> }) => {
          const response = await requestBuffer(target, {
            timeoutMs: 20000,
            maxBytes: 8 * 1024 * 1024,
            headers: options?.headers
          })
          return response.body.toString('utf8')
        },
        fetchJson: async (target: string, options?: { headers?: Record<string, string> }) => {
          const text = await api.fetchText(target, options)
          return JSON.parse(text) as unknown
        },
        sniff: async (target: string, options?: { waitMs?: number; visible?: boolean }) =>
          sniffPage(target, {
            waitMs: options?.waitMs ?? 3500,
            visible: options?.visible ?? false,
            timeoutMs: 45000
          }),
        ytdlpDetailed: async (target: string, options?: { browser?: string; timeoutMs?: number }) => {
          let cookiesFile: string | undefined
          if (!options?.browser) {
            try {
              cookiesFile = (await exportCookiesFor(target)) ?? undefined
            } catch {
              /* ignore */
            }
          }
          return ytdlpProbeDetailed(
            target,
            cookiesFile,
            Math.min(options?.timeoutMs ?? 20000, 60000),
            undefined,
            options?.browser
          )
        },
        ytdlp: async (target: string, options?: { browser?: string }) => {
          let cookiesFile: string | undefined
          if (!options?.browser) {
            try {
              cookiesFile = (await exportCookiesFor(target)) ?? undefined
            } catch {
              /* ignore */
            }
          }
          return ytdlpProbe(target, cookiesFile, 60000, undefined, options?.browser)
        },
        /** 下载二进制内容（图片、分片等），返回 Buffer */
        fetchBuffer: async (target: string, options?: { headers?: Record<string, string> }) => {
          const response = await requestBuffer(target, {
            timeoutMs: 30000,
            maxBytes: 64 * 1024 * 1024,
            headers: options?.headers
          })
          return response.body
        },
        /** 探测文件大小、类型与是否支持 Range */
        head: async (target: string, options?: { headers?: Record<string, string> }) => {
          const response = await requestBuffer(target, {
            method: 'HEAD',
            timeoutMs: 15000,
            maxBytes: 4096,
            headers: options?.headers
          })
          const headers = (response.headers || {}) as Record<string, string>
          const pick = (name: string) => {
            const key = Object.keys(headers).find((k) => k.toLowerCase() === name)
            return key ? String(headers[key]) : ''
          }
          return {
            size: Number(pick('content-length')) || 0,
            contentType: pick('content-type'),
            acceptRanges: /bytes/i.test(pick('accept-ranges'))
          }
        },
        /** 解析 HLS 播放列表：master 返回清晰度列表，media 返回分片 */
        parseM3u8: async (target: string, options?: { headers?: Record<string, string> }) => {
          const text = await api.fetchText(target, options)
          const parsed = parseM3u8(text, target)
          if (parsed.type === 'master') {
            return {
              type: 'master',
              variants: parsed.variants.map((variant) => ({
                url: variant.url,
                bandwidth: variant.bandwidth,
                width: variant.width,
                height: variant.height,
                codec: variant.codecs
              }))
            }
          }
          return {
            type: 'media',
            segments: parsed.media.segments.map((segment) => ({ url: segment.url, duration: segment.duration })),
            endList: parsed.media.endList
          }
        },
        /** 只读设置（例如默认下载目录） */
        settings: () => ({ downloadDir: getSettings().downloadDir }),
        log: (...args: unknown[]) => console.log('[plugin:' + plugin.id + ']', ...args)
      }

      const limit = Math.min(Math.max(Number(manifest?.timeoutMs) || 120000, 5000), 180000)
      const result = await timeout(Promise.resolve(exported.analyze(url, api)), limit)
      if (!Array.isArray(result)) continue
      for (const raw of result.slice(0, 50)) {
        const data = raw as Record<string, unknown>
        if (!data || typeof data.url !== 'string') continue
        const target = data.url
        const ext = String(data.ext || extOf(target) || 'bin').toLowerCase()
        const kindRaw = String(data.kind || '')
        const kind =
          ['video', 'audio', 'image', 'document', 'code', 'archive', 'subtitle', 'other'].includes(kindRaw)
            ? (kindRaw as ResourceItem['kind'])
            : kindFromExt(ext)

        // 技能可以返回多条清晰度/线路，交由资源卡片上的清晰度选择器切换
        const variantsRaw = Array.isArray(data.variants) ? (data.variants as Record<string, unknown>[]) : []
        const variants = variantsRaw
          .filter((entry) => typeof entry?.url === 'string' && entry.url)
          .map((entry, index) => ({
            id: String(entry.id || 'v' + index),
            label: String(
              entry.label ||
                (typeof entry.height === 'number' ? entry.height + 'P' : '线路 ' + (index + 1))
            ),
            url: String(entry.url),
            ext: entry.ext ? String(entry.ext).toLowerCase() : undefined,
            size: typeof entry.size === 'number' ? entry.size : undefined,
            height: typeof entry.height === 'number' ? entry.height : undefined,
            bandwidth: typeof entry.bandwidth === 'number' ? entry.bandwidth : undefined,
            codec: entry.codec ? String(entry.codec) : undefined,
            note: entry.note ? String(entry.note) : undefined,
            formatId: entry.formatId ? String(entry.formatId) : undefined
          }))

        const engineRaw = String(data.engine || '')
        const engine: ResourceItem['engine'] =
          engineRaw === 'hls' || engineRaw === 'dash' || engineRaw === 'http'
            ? (engineRaw as ResourceItem['engine'])
            : variants.some((variant) => /\.m3u8(\?|$)/i.test(variant.url))
              ? 'hls'
              : 'http'

        const title = String(data.title || data.filename || filenameFromUrl(target))
        items.push({
          id: randomUUID(),
          url: variants[0]?.url || target,
          kind,
          title,
          ext,
          size: typeof data.size === 'number' ? data.size : variants[0]?.size,
          contentType: typeof data.contentType === 'string' ? data.contentType : undefined,
          width: typeof data.width === 'number' ? data.width : undefined,
          height: typeof data.height === 'number' ? data.height : variants[0]?.height,
          duration: typeof data.duration === 'number' ? data.duration : undefined,
          site: siteOf(target),
          pageUrl: typeof data.pageUrl === 'string' ? data.pageUrl : url,
          headers: (() => {
            const headers = sanitizeHeaders(data.headers)
            if (!Object.keys(headers).length && url) headers.Referer = url
            return headers
          })(),
          engine,
          source: 'page',
          downloadable: data.downloadable === false ? false : true,
          thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : undefined,
          format: typeof data.format === 'string' ? data.format : undefined,
          variants: variants.length ? variants : undefined,
          selectedVariantId: variants[0]?.id,
          note: typeof data.note === 'string' ? data.note : '技能：' + plugin.name
        })
      }
    } catch (err) {
      warnings?.push('技能「' + plugin.name + '」执行失败：' + (err as Error).message)
      console.warn('[plugin] 运行失败', plugin.id, err)
    }
  }
  return items
}
