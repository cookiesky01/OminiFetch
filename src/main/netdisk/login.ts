// 网盘「应用内登录」：目前 123 云盘下载接口只认扫码换来的令牌（浏览器 Cookie 用不了），
// 这里把 123 的二维码登录跑在主进程里，令牌用 safeStorage（Windows DPAPI）加密后落盘，
// 下次启动自动恢复，不必每次重新扫码。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import QRCode from 'qrcode'
import type { NetdiskAccount, NetdiskLoginPoll, NetdiskLoginQr, NetdiskLoginState } from '../../shared/netdisk'
import { writeFileAtomic } from '../util/fsx'
import {
  getPan123Token,
  loginPan123WithToken,
  pollPan123Login,
  setPan123Token,
  startPan123Login,
  type Pan123Account
} from './pan123'

const AUTH_FILE = 'netdisk-auth.json'
const AUTH_VERSION = 1

interface Pan123AuthEntry {
  token: string
  account?: NetdiskAccount
  savedAt?: number
}

interface AuthFile {
  version?: number
  pan123?: Pan123AuthEntry
}

/** 进程内缓存的账号信息（仅供界面展示，令牌以 pan123.ts 的模块状态为准） */
let pan123Account: NetdiskAccount | null = null

function authPath(): string {
  return path.join(app.getPath('userData'), AUTH_FILE)
}

/**
 * 令牌加密：safeStorage 可用时用系统凭据（Windows DPAPI）加密；
 * 不可用（极少数无密钥环环境）时退回 base64，至少不让人一眼看到明文。
 */
function encodeSecret(token: string): string {
  try {
    if (token && safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(token).toString('base64')
    }
  } catch {
    /* 加密失败时退回 base64 */
  }
  return 'plain:' + Buffer.from(token, 'utf8').toString('base64')
}

function decodeSecret(value: string): string {
  if (!value) return ''
  try {
    if (value.startsWith('enc:')) {
      if (!safeStorage.isEncryptionAvailable()) return ''
      return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
    }
    if (value.startsWith('plain:')) return Buffer.from(value.slice(6), 'base64').toString('utf8')
  } catch {
    return ''
  }
  return ''
}

function toAccountView(account: Pan123Account | null | undefined): NetdiskAccount | undefined {
  if (!account) return undefined
  return {
    uid: account.uid,
    nickname: account.nickname,
    vip: Boolean(account.vip),
    vipLabel: account.vipLabel
  }
}

function readAuthFile(): AuthFile {
  try {
    if (!existsSync(authPath())) return {}
    const parsed: unknown = JSON.parse(readFileSync(authPath(), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as AuthFile
  } catch {
    return {}
  }
}

async function persistPan123(token: string, account?: NetdiskAccount): Promise<void> {
  const current = readAuthFile()
  const entry: Pan123AuthEntry = { token: encodeSecret(token), savedAt: Date.now() }
  if (account) entry.account = account
  await writeFileAtomic(authPath(), JSON.stringify({ ...current, version: AUTH_VERSION, pan123: entry }, null, 2)).catch(
    () => undefined
  )
}

/** 应用启动时调用：恢复上次扫码得到的令牌 */
export function loadNetdiskAuth(): void {
  const file = readAuthFile()
  const entry = file.pan123
  if (!entry || !entry.token) return
  const token = decodeSecret(entry.token)
  if (!token) return
  setPan123Token(token)
  pan123Account = entry.account ? toAccountView(entry.account as Pan123Account) ?? null : null
}

function clearFileEntry(): Promise<void> {
  const current = readAuthFile()
  delete current.pan123
  const next: AuthFile = { ...current, version: AUTH_VERSION }
  return writeFileAtomic(authPath(), JSON.stringify(next, null, 2)).catch(() => undefined)
}

export function getNetdiskLoginState(): NetdiskLoginState {
  return {
    provider: 'pan123',
    loggedIn: Boolean(getPan123Token()),
    account: pan123Account ?? undefined
  }
}

let lastProbeAt = 0
let probePromise: Promise<NetdiskLoginState> | null = null

/**
 * 带在线校验的登录状态：本地有令牌不代表还有效（过期 / 被踢 / 换账号）。
 * 60 秒内复用结果；网络错误时保持原状态，避免断网把已登录误报成未登录。
 */
export async function probeNetdiskLoginState(): Promise<NetdiskLoginState> {
  const state = getNetdiskLoginState()
  if (!state.loggedIn) return state
  if (Date.now() - lastProbeAt < 60_000) return state
  if (probePromise) return probePromise
  probePromise = (async () => {
    try {
      // 网络慢/断网时不能让“点下载”卡 25 秒：5 秒内没结果先按本地令牌返回
      const probe = loginPan123WithToken(getPan123Token()).then(
        (account) => ({ account, error: null as Error | null }),
        (error: Error) => ({ account: null, error })
      )
      const outcome = await Promise.race([
        probe,
        new Promise<{ account: null; error: Error }>((resolve) => {
          const timer = setTimeout(() => resolve({ account: null, error: new Error('登录状态探测超时') }), 5000)
          timer.unref?.()
        })
      ])
      if (outcome.error) throw outcome.error
      pan123Account = toAccountView(outcome.account) ?? pan123Account
      lastProbeAt = Date.now()
      return { provider: 'pan123' as const, loggedIn: true, account: pan123Account ?? undefined }
    } catch (err) {
      const message = (err as Error)?.message ?? ''
      if (/登录已过期|未登录|401/.test(message)) {
        setPan123Token('')
        pan123Account = null
        await clearFileEntry()
        return { provider: 'pan123' as const, loggedIn: false }
      }
      lastProbeAt = Date.now()
      return state
    }
  })().finally(() => {
    probePromise = null
  })
  return probePromise
}

/** 生成登录二维码（二维码内容是 123 的登录确认页地址） */
export async function startNetdiskLogin(): Promise<NetdiskLoginQr> {
  const qr = await startPan123Login()
  const qrImage = await QRCode.toDataURL(qr.qrUrl, {
    margin: 1,
    // 与弹窗里的二维码框内容区保持 1:1，扫码时不会因缩放发虚
    width: 200,
    errorCorrectionLevel: 'M',
    color: { dark: '#0b1220', light: '#ffffff' }
  })
  return { provider: 'pan123', uniId: qr.uniId, qrImage, hint: qr.hint }
}

/** 轮询扫码结果；确认后保存令牌并返回账号信息 */
export async function pollNetdiskLogin(uniId: string): Promise<NetdiskLoginPoll> {
  const result = await pollPan123Login(uniId)
  if (result.status !== 'confirmed') return { status: result.status }
  const account = toAccountView(result.account)
  const token = result.token || getPan123Token()
  if (!token) throw new Error('123 云盘扫码成功但登录令牌为空，请重新扫码')
  setPan123Token(token)
  if (account) pan123Account = account
  await persistPan123(token, account)
  return { status: 'confirmed', account: account ?? { uid: '', nickname: '', vip: false, vipLabel: '' } }
}

/** 退出登录：清空内存令牌并删除本地保存的令牌 */
export async function logoutNetdiskLogin(): Promise<NetdiskLoginState> {
  setPan123Token('')
  pan123Account = null
  await clearFileEntry()
  return getNetdiskLoginState()
}
