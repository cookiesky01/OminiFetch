// Mega 网盘适配器：匿名解析公共分享，列出文件并换取下载直链。
//
// 逻辑逐行对照 link-downloader 2.7.0 的 Go 实现移植：
//   pan/internal/provider/mega/mega.go   （分享打开、目录树、任务参数、下载地址）
//   pan/internal/provider/mega/api.go    （g.api.mega.co.nz 的 JSON-RPC 风格接口、重试与错误码）
//   pan/internal/provider/mega/crypto.go （base64url、AES-CBC 属性、AES-ECB 节点密钥、CTR）
//   pan/internal/share/detect.go         （链接里的 kind / key / sub，本项目的 detect.ts 已与之对齐）
//
// 约束：不 import electron，不 import node 原生网络模块；HTTP 只通过 ./http 的 fetchJson 发出。
// 只使用 node:crypto / node:buffer。Mega 的分享密钥只在本地使用，不会发给服务器。
import { createDecipheriv } from 'node:crypto'
import { Buffer } from 'node:buffer'
import type { NetdiskFileData, NetdiskFileRef, NetdiskItemRef } from '../../shared/netdisk'
import { fetchJson } from './http'
import type { NetdiskAdapter, NetdiskContext, NetdiskFile, NetdiskListResult, NetdiskResolveResult } from './types'

/** Mega 公共接口地址（参考 api.go:24） */
const MEGA_API_BASE = 'https://g.api.mega.co.nz/cs'
/** 接口重试次数（参考 api.go:59 的 6 次尝试） */
const MEGA_MAX_ATTEMPTS = 6
/** 单次列目录最多返回的文件数，超出则通过 ctx.note 提示截断 */
const MEGA_MAX_LIST_FILES = 500

/** 仅供单元测试替换成假的 g.api 服务器（参考 api.go:26 的可替换 apiURL）。生产环境不要调用。 */
let megaApiBase = MEGA_API_BASE

export function setMegaApiBaseUrl(base: string): void {
  megaApiBase = String(base || MEGA_API_BASE).replace(/\/+$/, '')
}

export function getMegaApiBaseUrl(): string {
  return megaApiBase
}

// ---------------------------------------------------------------------------
// 基础类型
// ---------------------------------------------------------------------------

/** 32 字节文件密钥拆出的三部分（参考 crypto.go:30-45） */
export interface MegaFileKey {
  /** AES-128 内容密钥 = k[0:16] XOR k[16:32] */
  aesKey: Buffer
  /** CTR 初始计数器 = k[16:24] 后接 8 个 0 字节 */
  iv: Buffer
  /** 元 MAC = k[24:32] */
  metaMac: Buffer
}

/** 接口返回的原始节点（参考 mega.go:127-137 的匿名结构体） */
export interface MegaRawNode {
  /** 节点 handle */
  h: string
  /** 父节点 handle */
  p: string
  /** 0=文件 1=目录 */
  t: number
  /** 加密的节点属性（base64url） */
  a: string
  /** 节点密钥，形如 "handle:密文/handle:密文" */
  k?: string
  /** 文件大小（目录为 -1） */
  s?: number
  /** 修改时间戳 */
  ts?: number
}

/** 解密后的节点（参考 mega.go:117-123 的 node） */
export interface MegaNode {
  handle: string
  parent: string
  name: string
  isDir: boolean
  size: number
  /** 文件 32 字节、文件夹 16 字节；密钥缺失/解密失败时 undefined */
  key?: Buffer
  /** 文件名是否成功解密（false 时 name 是 "无法解密_<handle>" 占位） */
  decrypted: boolean
  modTime?: number
}

/** 展平后的一项（relPath 相对分享根目录，不含根目录名） */
export interface MegaFlattenedFile {
  node: MegaNode
  relPath: string
}

export interface MegaFlattenResult {
  /** 分享/子目录标题 */
  title: string
  files: MegaFlattenedFile[]
  /** 解压出的文件总数（含被忽略的 .part 等文件，也含截断后的） */
  totalFiles: number
  /** 是否因为超过 maxFiles 被截断 */
  truncated: boolean
}

// ---------------------------------------------------------------------------
// base64url（参考 crypto.go:19-27）
// ---------------------------------------------------------------------------

/** Mega 使用的 base64url 解码：无填充，兼容标准 base64 的 + / 以及偶尔出现的逗号。 */
function decodeMegaBase64(value: string): Buffer {
  let raw = String(value || '').trim()
  raw = raw.replace(/=+$/, '').replace(/,/g, '')
  if (!raw) return Buffer.alloc(0)
  if (!/^[A-Za-z0-9+/_-]+$/.test(raw)) return Buffer.alloc(0)
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/')
  return Buffer.from(normalized, 'base64')
}

/** base64url 编码（参考 crypto.go:27） */
export function encodeMegaKey(key: Buffer): string {
  return key.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * 解析链接 # 后面的分享密钥，返回 16 或 32 字节。
 * 16 字节是文件夹分享密钥，32 字节是单文件分享密钥（参考 mega.go:46-60）。
 */
export function decodeMegaKey(value: string): Buffer {
  const text = String(value || '').trim().replace(/^#+/, '')
  if (!text) {
    throw new Error('Mega 分享缺少解密密钥（链接 # 后面的部分），请复制完整链接后重试')
  }
  const bytes = decodeMegaBase64(text)
  if (bytes.length !== 16 && bytes.length !== 32) {
    throw new Error('Mega 解密密钥长度不正确（应为 16 或 32 字节），请确认复制了完整分享链接（包含 # 后面的密钥）')
  }
  return bytes
}

// ---------------------------------------------------------------------------
// AES 纯函数：内容密钥拆分、属性解密、节点密钥解密、内容/直链解密
// ---------------------------------------------------------------------------

function aesDecrypt(algorithm: string, key: Buffer, iv: Buffer | null, data: Buffer): Buffer {
  const decipher = createDecipheriv(algorithm, key, iv)
  // Mega 的属性数据用 0 字节补齐而不是 PKCS#7，必须关掉自动去填充
  decipher.setAutoPadding(false)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

/** 拆分 32 字节文件密钥（参考 crypto.go:30-45） */
export function splitFileKey(key: Buffer): MegaFileKey {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('Mega 文件密钥必须是 32 字节，当前为 ' + String(key ? key.length : 0) + ' 字节')
  }
  const aesKey = Buffer.alloc(16)
  for (let i = 0; i < 16; i++) aesKey[i] = key[i] ^ key[i + 16]
  const iv = Buffer.alloc(16)
  key.copy(iv, 0, 16, 24)
  const metaMac = Buffer.from(key.subarray(24, 32))
  return { aesKey, iv, metaMac }
}

/**
 * 解密节点属性得到文件名（参考 crypto.go:48-72）：
 * base64url 解码 → AES-128-CBC（IV 全 0、无填充）→ 明文必须以 "MEGA{" 开头 → 去掉尾部 0 字节后是 JSON {"n":文件名}。
 */
export function decryptAttrs(at: string, key: Buffer): string {
  if (!Buffer.isBuffer(key) || key.length !== 16) {
    throw new Error('Mega 文件名解密失败：属性密钥必须是 16 字节')
  }
  const data = decodeMegaBase64(at)
  if (data.length === 0 || data.length % 16 !== 0) {
    throw new Error('Mega 文件名解密失败：加密的属性数据不完整（解密密钥可能不正确）')
  }
  let plain: Buffer
  try {
    plain = aesDecrypt('aes-128-cbc', key, Buffer.alloc(16), data)
  } catch {
    throw new Error('Mega 文件名解密失败（解密密钥可能不正确）')
  }
  if (plain.length < 5 || plain.toString('latin1', 0, 5) !== 'MEGA{') {
    throw new Error('Mega 文件名解密失败：分享密钥可能不正确')
  }
  let end = plain.length
  while (end > 4 && plain[end - 1] === 0) end--
  let parsed: unknown
  try {
    parsed = JSON.parse(plain.toString('utf8', 4, end))
  } catch {
    throw new Error('Mega 文件名解密失败：属性内容无法解析（分享密钥可能不正确）')
  }
  const name = parsed && typeof parsed === 'object' ? (parsed as { n?: unknown }).n : undefined
  if (typeof name !== 'string' || !name) {
    throw new Error('Mega 文件名解密失败：属性里没有文件名字段')
  }
  return name
}

/**
 * 从 "handle:密文/handle:密文" 中取出用分享文件夹密钥加密的那一段并解密（参考 mega.go:195-212）。
 * 文件夹节点解密后是 16 字节，文件节点是 32 字节。
 */
export function decryptNodeKey(kField: string, folderHandle: string, folderKey: Buffer): Buffer {
  const parts = String(kField || '').split('/')
  let encrypted = ''
  let matched = false
  for (const part of parts) {
    const cut = part.indexOf(':')
    if (cut < 0) continue
    const handle = part.slice(0, cut)
    const value = part.slice(cut + 1)
    if (!encrypted || handle === folderHandle) {
      encrypted = value
      matched = matched || handle === folderHandle
    }
  }
  // 与 Go 一致：优先取 handle 命中分享 ID 的那一段，否则退回第一段（参考 mega.go:195-206）
  if (!matched && encrypted === '') {
    throw new Error('Mega 节点缺少加密密钥，无法解密分享目录（分享可能已损坏）')
  }
  const raw = decodeMegaBase64(encrypted)
  if (raw.length === 0 || raw.length % 16 !== 0) {
    throw new Error('Mega 节点密钥数据不完整，无法解密分享目录（解密密钥可能不正确）')
  }
  const key = folderKey.length === 16 ? folderKey : folderKey.subarray(0, 16)
  const decrypted = aesDecrypt('aes-128-ecb', key, null, raw)
  if (decrypted.length !== 16 && decrypted.length !== 32) {
    throw new Error('Mega 节点密钥解密失败（分享密钥可能不正确）')
  }
  return decrypted
}

function addCounter(counter: Buffer, blocks: number): Buffer {
  const out = Buffer.from(counter)
  let carry = Math.floor(blocks)
  for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
    const sum = out[i] + (carry % 256)
    out[i] = sum & 0xff
    carry = Math.floor(carry / 256) + (sum >>> 8)
  }
  return out
}

/** 按位置解密文件内容（AES-128-CTR，参考 engine.NewCTRAt；供下载引擎后续接入，当前引擎未调用） */
export function decryptMegaContent(fileKey: Buffer, ciphertext: Buffer, offset = 0): Buffer {
  const { aesKey, iv } = splitFileKey(fileKey)
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('Mega 解密偏移量不合法')
  }
  const blocks = Math.floor(offset / 16)
  const skip = offset % 16
  const counter = addCounter(iv, blocks)
  if (skip === 0) {
    return aesDecrypt('aes-128-ctr', aesKey, counter, ciphertext)
  }
  // 先补 skip 字节零再解密，解出的前 skip 字节丢弃，等价于从 offset 处开始解
  const padded = Buffer.concat([Buffer.alloc(skip), ciphertext])
  return aesDecrypt('aes-128-ctr', aesKey, counter, padded).subarray(skip)
}

/**
 * 解密下载直链（参考任务约定与 crypto.go 的密钥规则）。
 * Go 实现（mega.go:302-330）直接使用接口返回的明文 g 字段；这里兼容旧式
 * "https://g.api.mega.co.nz/" + 加密路径 的形式：把前缀之后的路径用文件密钥按 AES-128-CTR 解开。
 * 普通 http(s) 直链原样返回；解密失败也原样返回，避免把可用地址改坏。
 */
export function decryptDownloadUrl(downloadUrl: string, fileKey: Buffer): string {
  const raw = String(downloadUrl || '').trim()
  if (!raw) {
    throw new Error('Mega 没有返回下载地址，请稍后重试')
  }
  const prefix = 'https://g.api.mega.co.nz/'
  if (!raw.startsWith(prefix)) return raw
  const tail = raw.slice(prefix.length)
  if (!tail || !/^[A-Za-z0-9+/_-]+$/.test(tail)) return raw
  const encrypted = decodeMegaBase64(tail)
  if (encrypted.length === 0 || encrypted.length % 16 !== 0) return raw
  let decrypted: string
  try {
    const { aesKey, iv } = splitFileKey(fileKey)
    decrypted = aesDecrypt('aes-128-ctr', aesKey, iv, encrypted).toString('utf8')
  } catch {
    return raw
  }
  let printable = decrypted.length > 0 && decrypted.length <= 4096
  for (let i = 0; i < decrypted.length && printable; i++) {
    const code = decrypted.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) printable = false
  }
  if (!printable) return raw
  if (/^https?:\/\//i.test(decrypted)) return decrypted
  return prefix + decrypted.replace(/^\/+/, '')
}

// ---------------------------------------------------------------------------
// 目录树纯函数（参考 mega.go:137-235）
// ---------------------------------------------------------------------------

/** 加密属性解不开时的占位名（与 Go 的 "无法解密_" 前缀保持一致，参考 mega.go:173） */
const UNDECRYPTED_PREFIX = '无法解密_'

function decryptNodeAttrs(raw: MegaRawNode, nodeKey: Buffer | undefined, isDir: boolean): string | undefined {
  if (!nodeKey) return undefined
  try {
    const attrKey = isDir ? nodeKey.subarray(0, 16) : splitFileKey(nodeKey).aesKey
    return decryptAttrs(typeof raw.a === 'string' ? raw.a : '', attrKey)
  } catch {
    return undefined
  }
}

/** 把接口返回的节点数组解密成节点列表（参考 mega.go:147-178） */
export function decryptNodeList(rawNodes: readonly MegaRawNode[], shareHandle: string, folderKey: Buffer): MegaNode[] {
  if (!Buffer.isBuffer(folderKey) || folderKey.length !== 16) {
    throw new Error('Mega 文件夹密钥必须是 16 字节，请确认复制了完整的文件夹分享链接')
  }
  const nodes: MegaNode[] = []
  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object') continue
    const type = typeof raw.t === 'number' ? raw.t : 0
    // 与 Go 一致：只处理文件(0)和目录(1)，其余类型跳过（参考 mega.go:148-151）
    if (type !== 0 && type !== 1) continue
    const handle = typeof raw.h === 'string' ? raw.h : ''
    if (!handle) continue
    const isDir = type === 1
    let nodeKey: Buffer | undefined
    try {
      if (typeof raw.k === 'string' && raw.k) {
        nodeKey = decryptNodeKey(raw.k, shareHandle, folderKey)
      }
    } catch {
      nodeKey = undefined
    }
    const name = decryptNodeAttrs(raw, nodeKey, isDir)
    nodes.push({
      handle,
      parent: typeof raw.p === 'string' ? raw.p : '',
      name: name || UNDECRYPTED_PREFIX + handle,
      isDir,
      size: isDir ? -1 : typeof raw.s === 'number' ? raw.s : 0,
      key: nodeKey,
      decrypted: Boolean(name),
      ...(typeof raw.ts === 'number' ? { modTime: raw.ts } : {})
    })
  }
  return nodes
}

/**
 * 找分享根节点（参考 mega.go:179-190）：优先链接里 sub 指向的节点，其次分享 ID 本身，
 * 最后取「父节点不在列表里」的那个。找不到说明分享为空或已失效。
 */
export function findMegaRoot(nodes: readonly MegaNode[], shareHandle: string, subId?: string): MegaNode {
  if (nodes.length === 0) {
    throw new Error('Mega 分享文件夹是空的，或分享链接已失效')
  }
  const map = new Map<string, MegaNode>()
  for (const node of nodes) map.set(node.handle, node)
  if (subId) {
    const sub = map.get(subId)
    if (sub) return sub
  }
  const direct = map.get(shareHandle)
  if (direct) return direct
  for (const node of nodes) {
    if (!map.has(node.parent)) return node
  }
  throw new Error('Mega 分享里没有找到根目录，分享可能已被取消或链接不完整')
}

function compareMegaNodes(a: MegaNode, b: MegaNode): number {
  // 与 Go 一致：目录在前，再按名字排序（参考 mega.go:250-256）
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  if (a.handle < b.handle) return -1
  if (a.handle > b.handle) return 1
  return 0
}

/** 忽略常见的下载临时文件（.part / .crdownload 等），避免把半成品列给用户 */
export function isIgnoredMegaName(name: string): boolean {
  const base = String(name || '').trim().toLowerCase()
  if (!base) return true
  if (base === '.ds_store' || base === 'thumbs.db' || base === 'desktop.ini') return true
  if (base.startsWith('._')) return true
  if (base.endsWith('~')) return true
  return /\.(part|partial|tmp|temp|crdownload|download|opdownload|aria2|!ut|td|bc!)$/.test(base)
}

/**
 * 从 rootId 开始广度优先展开整棵目录树，只返回文件，relPath 相对 rootId 目录（不含根目录名）。
 * 目录在前、文件按名字排序；最多返回 maxFiles 个文件，超出的文件只计数不返回。
 */
export function flattenMegaNodes(nodes: readonly MegaNode[], rootId: string, maxFiles = MEGA_MAX_LIST_FILES): MegaFlattenResult {
  const map = new Map<string, MegaNode>()
  const children = new Map<string, MegaNode[]>()
  for (const node of nodes) {
    map.set(node.handle, node)
    if (node.handle === rootId) continue
    const list = children.get(node.parent)
    if (list) list.push(node)
    else children.set(node.parent, [node])
  }
  const root = map.get(rootId)
  if (!root) {
    throw new Error('Mega 分享里没有找到要列出的目录，分享可能已被取消')
  }
  for (const list of children.values()) list.sort(compareMegaNodes)
  const limit = Math.max(1, Math.floor(maxFiles))

  // 链接直接指向单个文件时，返回它自己
  if (!root.isDir) {
    return { title: root.name, files: [{ node: root, relPath: root.name }], totalFiles: 1, truncated: false }
  }

  const files: MegaFlattenedFile[] = []
  let totalFiles = 0
  let truncated = false
  // 用显式栈避免超深目录递归爆栈；压栈时反序，弹出即目录优先、名字升序
  const stack: Array<{ node: MegaNode; base: string }> = []
  const rootChildren = children.get(root.handle) || []
  for (let i = rootChildren.length - 1; i >= 0; i--) stack.push({ node: rootChildren[i], base: '' })
  while (stack.length > 0) {
    const item = stack.pop()
    if (!item) break
    const node = item.node
    if (node.isDir) {
      const dirBase = item.base ? item.base + '/' + node.name : node.name
      const kids = children.get(node.handle) || []
      for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], base: dirBase })
      continue
    }
    totalFiles += 1
    if (isIgnoredMegaName(node.name)) continue
    if (files.length >= limit) {
      truncated = true
      continue
    }
    files.push({ node, relPath: item.base ? item.base + '/' + node.name : node.name })
  }
  return { title: root.name, files, totalFiles, truncated }
}

// ---------------------------------------------------------------------------
// 接口调用（参考 api.go:59-136）
// ---------------------------------------------------------------------------

const MEGA_ERROR_MESSAGES: Record<number, string> = {
  [-1]: 'Mega 服务器内部错误，请稍后重试',
  [-2]: 'Mega 请求参数错误，分享链接可能不完整',
  [-3]: 'Mega 服务器繁忙，请稍后重试',
  [-4]: 'Mega 请求太频繁，请稍后重试',
  [-6]: 'Mega 请求次数过多，请稍后重试',
  [-8]: 'Mega 分享链接已过期',
  [-9]: 'Mega 分享的文件不存在或已被删除',
  [-11]: 'Mega 分享没有访问权限，可能已被限制',
  [-14]: 'Mega 解密失败，分享密钥可能不正确',
  [-16]: 'Mega 分享因违反服务条款已被封禁',
  [-17]: 'Mega 账号流量配额已用完，请稍后再试',
  [-18]: 'Mega 服务暂时不可用，请稍后重试'
}

const MEGA_RETRYABLE_CODES = new Set<number>([-3, -4, -6, -18])

class MegaApiError extends Error {
  readonly code: number
  constructor(code: number) {
    super(MEGA_ERROR_MESSAGES[code] || 'Mega 请求失败（错误码 ' + String(code) + '），请稍后重试')
    this.name = 'MegaApiError'
    this.code = code
  }
  get retryable(): boolean {
    return MEGA_RETRYABLE_CODES.has(this.code)
  }
}

function abortError(): Error {
  const error = new Error('Mega 请求已取消')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal && signal.aborted) throw abortError()
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  const message = (error as { message?: unknown }).message
  return name === 'AbortError' || (typeof message === 'string' && message.indexOf('已取消') >= 0)
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof MegaApiError) return error.retryable
  if (isAbortLike(error)) return false
  const message = error instanceof Error ? error.message : ''
  if (/HTTP 5\d\d/.test(message)) return true
  if (message.indexOf('超时') >= 0) return true
  if (/fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(message)) return true
  return false
}

function toReadableError(error: unknown): Error {
  if (error instanceof MegaApiError) return error
  if (error instanceof Error) {
    const http = /mega 接口 HTTP (\d{3})/.exec(error.message)
    if (http) return new Error('Mega 服务暂时不可用（HTTP ' + http[1] + '），请稍后重试')
    if (error.message === 'mega 返回了无法识别的数据') {
      return new Error('Mega 返回了无法识别的数据，接口可能已变化，请稍后重试')
    }
    return error
  }
  return new Error('Mega 请求失败：' + String(error))
}

/** 递增的请求序号（参考 api.go:44-52） */
let megaSequence = Math.floor(Date.now() / 1000) % 1_000_000_000

function nextMegaRequestId(): string {
  megaSequence = (megaSequence + 1) % 1_000_000_000
  return String(megaSequence)
}

function parseMegaResponse<T>(data: unknown): T {
  // 出错时整个响应可能就是一个负数，或数组第一个元素是负数（参考 api.go:108-125）
  if (typeof data === 'number') throw new MegaApiError(data)
  if (Array.isArray(data)) {
    if (data.length === 0) throw new MegaApiError(-1)
    const first: unknown = data[0]
    if (typeof first === 'number') throw new MegaApiError(first)
    if (first && typeof first === 'object') return first as T
    throw new Error('Mega 返回了无法识别的数据')
  }
  if (data && typeof data === 'object') return data as T
  throw new Error('Mega 返回了无法识别的数据')
}

/**
 * 调用一次 Mega 接口。folder 非空时把公开文件夹 handle 放进 URL 的 &n=（参考 api.go:59-136）。
 * 对 -3/-4/-6/-18、5xx 和网络错误按 1/2/4/8/16 秒退避重试，最多 6 次。
 */
async function megaApiCall<T>(ctx: NetdiskContext, folderHandle: string, command: Record<string, unknown>): Promise<T> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < MEGA_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(1000 * Math.pow(2, attempt - 1), ctx.signal)
    throwIfAborted(ctx.signal)
    const url = megaApiBase + '?id=' + nextMegaRequestId() + (folderHandle ? '&n=' + encodeURIComponent(folderHandle) : '')
    try {
      const data = await fetchJson<unknown>(ctx, 'mega', url, { method: 'POST', json: [command] })
      return parseMegaResponse<T>(data)
    } catch (error) {
      if (ctx.signal && ctx.signal.aborted) throw abortError()
      if (isAbortLike(error) || !isRetryableError(error)) throw toReadableError(error)
      lastError = error
    }
  }
  throw toReadableError(lastError)
}

// ---------------------------------------------------------------------------
// 分享链接参数解析
// ---------------------------------------------------------------------------

interface MegaShare {
  shareId: string
  kind: 'file' | 'folder' | undefined
  /** 链接 # 后面的密钥（可能来自 extra.key / URL / pwd） */
  keyText: string
  /** 密钥是否来自用户输入的 pwd（用于错误文案：提示「密钥不正确」而不是「链接不完整」） */
  keyFromPwd: boolean
  /** 链接里指向的子目录/子文件 handle（兼容 "folder/xxx"、"file/xxx" 和裸 handle） */
  subId?: string
}

interface MegaUrlParts {
  id?: string
  kind?: 'file' | 'folder'
  key?: string
  sub?: string
}

function extraString(extra: NetdiskFileData | undefined, name: string): string | undefined {
  const value = extra ? extra[name] : undefined
  return typeof value === 'string' && value ? value : undefined
}

function dataString(data: NetdiskFileData | undefined, name: string): string | undefined {
  const value = data ? data[name] : undefined
  return typeof value === 'string' && value ? value : undefined
}

function normalizeSubId(value: string | undefined): { id: string; kind?: 'file' | 'folder' } | undefined {
  const raw = String(value || '').trim()
  if (!raw) return undefined
  const match = /^(file|folder)\/([A-Za-z0-9_-]+)$/i.exec(raw)
  if (match) {
    return { kind: match[1].toLowerCase() === 'folder' ? 'folder' : 'file', id: match[2] }
  }
  return { id: raw }
}

/** 从链接里拆出 id / kind / key / sub；兼容 modern 链接与旧式 #!ID!KEY、#F!ID!KEY!SUB */
function megaUrlParts(shareUrl: string): MegaUrlParts {
  const raw = String(shareUrl || '').trim()
  if (!raw) return {}
  const hashAt = raw.indexOf('#')
  const before = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).replace(/\/+$/, '')
  const hash = hashAt >= 0 ? raw.slice(hashAt + 1) : ''
  const parts: MegaUrlParts = {}
  const modern = /mega\.(?:nz|co\.nz|io)\/(file|folder)\/([A-Za-z0-9_-]{4,})/i.exec(before)
  if (modern) {
    parts.kind = modern[1].toLowerCase() === 'folder' ? 'folder' : 'file'
    parts.id = modern[2]
  }
  if (!hash) return parts
  if (hash.indexOf('!') >= 0) {
    const old = hash.replace(/^!/, '').split('!')
    const folder = (old[0] || '').toUpperCase() === 'F'
    const offset = folder ? 1 : 0
    if (!parts.id && old[offset]) parts.id = old[offset]
    if (!parts.kind) parts.kind = folder ? 'folder' : 'file'
    if (!parts.key && old[offset + 1]) parts.key = old[offset + 1]
    if (!parts.sub && old[offset + 2]) parts.sub = old[offset + 2]
    return parts
  }
  const segments = hash.split('/')
  if (segments.length >= 3 && /^(file|folder)$/i.test(segments[1])) {
    parts.key = segments[0]
    parts.sub = segments[1] + '/' + segments[2]
  } else {
    parts.key = segments[0]
  }
  return parts
}

function parseMegaShare(ref: NetdiskItemRef): MegaShare {
  const urlParts = megaUrlParts(ref.shareUrl)
  const fromExtra = extraString(ref.extra, 'kind')
  let kind: 'file' | 'folder' | undefined
  if (fromExtra === 'file' || fromExtra === 'folder') kind = fromExtra
  else if (urlParts.kind) kind = urlParts.kind
  const sub = normalizeSubId(extraString(ref.extra, 'sub') || urlParts.sub)
  if (!kind && sub && sub.kind) kind = sub.kind

  let shareId = String(ref.shareId || '').trim()
  if (!shareId || shareId.indexOf('#') >= 0 || shareId.indexOf('/') >= 0) {
    shareId = String(urlParts.id || '').trim()
  }
  if (!shareId) {
    throw new Error('Mega 分享链接缺少分享 ID，请重新粘贴完整的分享链接')
  }

  const extraKey = extraString(ref.extra, 'key') || urlParts.key
  const pwd = ref.pwd ? String(ref.pwd).trim().replace(/^#+/, '') : ''
  const keyText = extraKey || pwd
  const keyFromPwd = !extraKey && Boolean(pwd)
  if (!keyText) {
    throw new Error('Mega 分享缺少解密密钥（链接 # 后面的部分），请复制完整链接后重试')
  }
  return { shareId, kind, keyText, keyFromPwd, ...(sub ? { subId: sub.id } : {}) }
}

function badKeyMessage(fromPwd: boolean): string {
  return fromPwd
    ? 'Mega 解密密钥不正确，请检查输入的密钥后重试'
    : 'Mega 解密密钥不正确，分享链接可能不完整；请复制 # 后面的完整密钥后重试'
}

function decodeShareKey(share: MegaShare): Buffer {
  try {
    return decodeMegaKey(share.keyText)
  } catch (error) {
    if (share.keyFromPwd) throw new Error(badKeyMessage(true))
    throw error
  }
}

// ---------------------------------------------------------------------------
// 接口响应类型
// ---------------------------------------------------------------------------

interface MegaFolderResponse {
  f?: MegaRawNode[]
}

interface MegaFileInfoResponse {
  g?: string
  s?: number
  at?: string
  e?: number
}

// ---------------------------------------------------------------------------
// 适配器实现
// ---------------------------------------------------------------------------

/** 单文件分享：用 ssm:1 取大小与属性（参考 mega.go:61-77） */
async function listSingleFile(ref: NetdiskItemRef, share: MegaShare, fileKey: Buffer, ctx: NetdiskContext): Promise<NetdiskListResult> {
  const info = await megaApiCall<MegaFileInfoResponse>(ctx, '', { a: 'g', p: share.shareId, ssm: 1 })
  let name: string
  try {
    name = decryptAttrs(typeof info.at === 'string' ? info.at : '', splitFileKey(fileKey).aesKey)
  } catch {
    throw new Error(badKeyMessage(share.keyFromPwd))
  }
  const size = typeof info.s === 'number' ? info.s : ref.file ? ref.file.size : undefined
  const file: NetdiskFile = {
    fileId: share.shareId,
    name,
    ...(size !== undefined ? { size } : {}),
    relPath: name,
    isDir: false,
    data: { file: share.shareId, key: encodeMegaKey(fileKey), ...(size !== undefined ? { size } : {}) }
  }
  return { title: name, files: [file] }
}

/** 文件夹分享：拉取整棵树后展平（参考 mega.go:137-270） */
async function listFolder(share: MegaShare, folderKey: Buffer, ctx: NetdiskContext): Promise<NetdiskListResult> {
  const response = await megaApiCall<MegaFolderResponse>(ctx, share.shareId, { a: 'f', c: 1, ca: 1, r: 1 })
  const rawNodes = Array.isArray(response.f) ? response.f : []
  if (rawNodes.length === 0) {
    throw new Error('Mega 分享文件夹是空的，或分享链接已失效')
  }
  const nodes = decryptNodeList(rawNodes, share.shareId, folderKey)
  const root = findMegaRoot(nodes, share.shareId, share.subId)
  if (!root.key || !root.decrypted || root.name.indexOf(UNDECRYPTED_PREFIX) === 0) {
    throw new Error(badKeyMessage(share.keyFromPwd))
  }
  const flat = flattenMegaNodes(nodes, root.handle, MEGA_MAX_LIST_FILES)
  const files: NetdiskFile[] = flat.files.map((item) => {
    const node = item.node
    const data: NetdiskFileData = { folder: share.shareId, node: node.handle, size: node.size }
    if (node.key) data.key = encodeMegaKey(node.key)
    return {
      fileId: node.handle,
      name: node.name,
      size: node.size,
      relPath: item.relPath,
      isDir: false,
      data
    }
  })
  if (flat.truncated) {
    ctx.note?.('Mega 分享文件较多，仅列出前 ' + String(MEGA_MAX_LIST_FILES) + ' 个文件（共 ' + String(flat.totalFiles) + ' 个），其余文件未列出')
  }
  if (files.length === 0) {
    ctx.note?.('Mega 分享里没有可下载的文件（已忽略 .part 等临时文件）')
  }
  return { title: flat.title, files }
}

async function resolveMegaFile(ref: NetdiskItemRef, file: NetdiskFileRef, ctx: NetdiskContext): Promise<NetdiskResolveResult> {
  const share = parseMegaShare(ref)
  const data = file.data
  const dataKey = dataString(data, 'key')
  let fileKey: Buffer
  if (dataKey) {
    try {
      fileKey = decodeMegaKey(dataKey)
    } catch {
      throw new Error('下载任务里的 Mega 文件密钥已损坏，请重新解析分享链接后再下载')
    }
    if (fileKey.length !== 32) {
      throw new Error('下载任务里的 Mega 文件密钥不正确，请重新解析分享链接后再下载')
    }
  } else {
    // 兼容单文件分享：链接本身就是 32 字节文件密钥
    fileKey = decodeShareKey(share)
    if (fileKey.length !== 32) {
      throw new Error('Mega 分享链接里只有文件夹密钥，缺少文件密钥；请重新解析分享链接后再下载')
    }
  }

  const folderHandle = dataString(data, 'folder')
  const nodeHandle = dataString(data, 'node')
  const fileHandle = dataString(data, 'file')
  let command: Record<string, unknown>
  let apiFolder = ''
  if (folderHandle && nodeHandle) {
    // 文件夹里的文件：n=节点 handle，URL 带 &n=分享文件夹 handle（参考 mega.go:302-320）
    command = { a: 'g', g: 1, ssl: 2, n: nodeHandle }
    apiFolder = folderHandle
  } else if (fileHandle) {
    command = { a: 'g', g: 1, ssl: 2, p: fileHandle }
  } else if (nodeHandle) {
    command = { a: 'g', g: 1, ssl: 2, n: nodeHandle }
    apiFolder = share.shareId
  } else if (share.kind === 'file' || fileKey.length === 32) {
    command = { a: 'g', g: 1, ssl: 2, p: file.fileId || share.shareId }
  } else {
    throw new Error('下载任务缺少 Mega 文件定位信息，请重新解析分享链接后再下载')
  }

  const info = await megaApiCall<MegaFileInfoResponse>(ctx, apiFolder, command)
  if (typeof info.g !== 'string' || !info.g) {
    if (typeof info.e === 'number' && info.e < 0) throw new MegaApiError(info.e)
    throw new Error('Mega 没有返回下载地址，请稍后重试')
  }
  const { aesKey } = splitFileKey(fileKey)
  let filename = file.name || ''
  try {
    filename = decryptAttrs(typeof info.at === 'string' ? info.at : '', aesKey)
  } catch {
    // 与 Go 一致：属性解不开时忽略，沿用列表里的文件名（参考 mega.go:326-328）
  }
  if (!filename) filename = file.name || 'Mega 文件'
  const url = decryptDownloadUrl(info.g, fileKey)
  const size = typeof info.s === 'number' ? info.s : file.size
  if (typeof info.s !== 'number' && size === undefined) {
    throw new Error('Mega 没有返回文件大小，暂无法下载，请稍后重试')
  }
  return { url, filename, ...(size !== undefined ? { size } : {}) }
}

export const megaAdapter: NetdiskAdapter = {
  provider: 'mega',
  label: 'Mega',
  loginUrl: 'https://mega.nz',
  needsLogin: false,

  async list(ref: NetdiskItemRef, ctx: NetdiskContext): Promise<NetdiskListResult> {
    const share = parseMegaShare(ref)
    const key = decodeShareKey(share)
    // 链接类型优先；没有 kind 信息时按密钥长度判断（16=文件夹、32=单文件）
    const isFolder = share.kind === 'folder' ? true : share.kind === 'file' ? false : key.length === 16
    if (isFolder) {
      if (key.length !== 16) {
        throw new Error('Mega 文件夹分享的解密密钥长度不正确（应为 16 字节），请重新复制完整链接')
      }
      return listFolder(share, key, ctx)
    }
    if (key.length !== 32) {
      throw new Error('Mega 单文件分享的解密密钥长度不正确（应为 32 字节），请重新复制完整链接')
    }
    return listSingleFile(ref, share, key, ctx)
  },

  async resolve(ref: NetdiskItemRef, file: NetdiskFileRef, ctx: NetdiskContext): Promise<NetdiskResolveResult> {
    // 返回的是密文存储直链；下载引擎（engines/netdisk.ts）会用 file.data.key 做 AES-128-CTR 解密后落盘
    return resolveMegaFile(ref, file, ctx)
  }
}

// ---------------------------------------------------------------------------
// 能力与限制（移植自 link-downloader 2.7.0 的 Mega 适配器）
//
// 已实现：
//  - 匿名解析 Mega 公共分享，无需登录（needsLogin=false）：单个文件分享（32 字节密钥）、
//    文件夹分享（16 字节密钥）以及指向文件夹内子目录/子文件的链接（modern 的 #<key>/folder/<id>
//    和旧式 #!ID!KEY / #F!ID!KEY!SUB 都兼容）。
//  - list() 拉取整棵目录树、AES-ECB 解节点密钥、AES-CBC 解属性文件名、递归展平为 relPath，
//    目录优先/文件按名排序，跳过 .part/.tmp/.crdownload 等临时文件；超过 500 个文件时截断并 ctx.note 提示。
//  - resolve() 调 a=g 接口换取下载地址，返回 文件名/大小/URL；文件 key、folder handle、node handle
//    全部以 JSON 标量（字符串/数字）序列化进 NetdiskFile.data，可跨进程持久化后原样传回。
//  - 接口错误码 -1~-18 翻译成中文提示；对 -3/-4/-6/-18、5xx、网络错误做 6 次指数退避重试，支持 AbortSignal。
//  - 纯函数单独导出便于单测：decodeMegaKey / encodeMegaKey / splitFileKey / decryptAttrs /
//    decryptNodeKey / decryptNodeList / findMegaRoot / flattenMegaNodes / isIgnoredMegaName /
//    decryptDownloadUrl / decryptMegaContent / setMegaApiBaseUrl。
//
// 已知限制：
//  - Mega 文件内容是端到端加密的：g 接口返回的是密文存储直链，下载引擎目前没有按位置做 AES-128-CTR
//    解密的钩子（Go 版在 engine.NewCTRAt 里做）。本文件已导出 decryptMegaContent(fileKey, ciphertext, offset)
//    供后续接入；未接入前直接下载得到的是密文，也不能校验 Mega 的元 MAC。
//  - decryptDownloadUrl 兼容「https://g.api.mega.co.nz/ + 加密路径」的旧式直链；当前接口（与 Go 实现一致）
//    返回的是明文 https://gfs*.userstorage.mega.co.nz/... 地址，此时原样返回。该旧式路径缺少真实样本验证。
//  - 单文件分享用 a=g&p=<handle>&ssm=1 取文件名/大小，文件夹分享用 a=f&c=1&ca=1&r=1；接口字段若变化需要同步调整。
//  - 超长目录树（数万节点）会一次性拉回内存再截断到 500 个文件，Mega 接口本身没有分页参数。
//  - 需要登录的私有文件、失效分享、限流/配额不足只能给出中文错误提示，无法绕过。
// ---------------------------------------------------------------------------
