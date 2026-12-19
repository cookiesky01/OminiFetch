/**
 * 按站点自适应的连接数 / 并发控制。
 *
 * 同一个站点被 429/503 限流后，继续用满并发只会把后续请求也打进限流里。
 * 这里按 hostname 记住「这个站点当前适合几条连接」：限流一次就把并发减半，
 * 进入短暂冷却；之后只要连续成功，再慢慢把并发加回去。
 * 所有模块（HTTP 多连接、HLS/DASH 分片、播放列表请求）共享同一份状态。
 */
interface SiteAdaptiveState {
  /** 当前允许的并发/连接数（自适应下调后的值） */
  limit: number
  /** 调用方希望的最大并发（取见过的最大值，用于恢复上限） */
  desired: number
  /** 冷却截止时间戳：冷却期内不恢复并发 */
  cooldownUntil: number
  /** 连续成功次数，攒够后恢复一档 */
  okStreak: number
}

const DEFAULT_CONNECTIONS = 8
const MIN_CONNECTIONS = 1
/** 限流后的最短冷却：这段时间内不恢复并发 */
const MIN_COOLDOWN_MS = 30_000
const MAX_COOLDOWN_MS = 120_000
/** 连续成功多少次恢复一档并发 */
const RECOVER_EVERY = 5

const states = new Map<string, SiteAdaptiveState>()

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return ''
  }
}

function clampDesired(desired: number | undefined): number {
  const value = Math.floor(Number(desired) || 0)
  return value >= MIN_CONNECTIONS ? value : DEFAULT_CONNECTIONS
}

function stateFor(url: string, desired?: number): SiteAdaptiveState | undefined {
  const host = hostOf(url)
  if (!host) return undefined
  const wanted = clampDesired(desired)
  let state = states.get(host)
  if (!state) {
    state = { limit: wanted, desired: wanted, cooldownUntil: 0, okStreak: 0 }
    states.set(host, state)
  } else if (wanted > state.desired) {
    // 有任务希望用更多连接：仅抬高恢复上限，当前并发仍以 limit 为准
    state.desired = wanted
  }
  return state
}

/** 这个 URL 的站点当前建议使用的最大连接/并发数（不会超过调用方期望值） */
export function siteMaxConnections(url: string, desired?: number): number {
  const state = stateFor(url, desired)
  const wanted = clampDesired(desired)
  if (!state) return wanted
  return Math.max(MIN_CONNECTIONS, Math.min(wanted, state.limit))
}

/** 该站点是否还在限流冷却期内（新任务可据此决定是否先等一会） */
export function siteCooldownRemainingMs(url: string, now = Date.now()): number {
  const host = hostOf(url)
  if (!host) return 0
  const state = states.get(host)
  if (!state) return 0
  return Math.max(0, state.cooldownUntil - now)
}

/**
 * 记录一次限流：并发减半（最低 1），并根据 Retry-After 进入冷却。
 * 返回下调后的并发值，方便调用方在提示里说明。
 */
export function noteSiteRateLimit(url: string, retryAfterMs = 0, now = Date.now()): number {
  const state = stateFor(url)
  if (!state) return 0
  state.limit = Math.max(MIN_CONNECTIONS, Math.floor(state.limit / 2))
  state.okStreak = 0
  const cooldown = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.floor(retryAfterMs) || 0))
  state.cooldownUntil = Math.max(state.cooldownUntil, now + cooldown)
  return state.limit
}

/** 记录一次成功：冷却期结束后每连续成功若干次恢复一档并发 */
export function noteSiteSuccess(url: string, now = Date.now()): void {
  const host = hostOf(url)
  if (!host) return
  const state = states.get(host)
  if (!state) return
  if (now < state.cooldownUntil) return
  state.okStreak++
  if (state.okStreak < RECOVER_EVERY) return
  state.okStreak = 0
  if (state.limit < state.desired) state.limit++
}

/** 仅供测试/诊断：查看某站点当前状态 */
export function siteAdaptiveSnapshot(url: string): {
  limit: number
  desired: number
  cooldownMs: number
  okStreak: number
} | null {
  const host = hostOf(url)
  if (!host) return null
  const state = states.get(host)
  if (!state) return null
  return {
    limit: state.limit,
    desired: state.desired,
    cooldownMs: Math.max(0, state.cooldownUntil - Date.now()),
    okStreak: state.okStreak
  }
}

/** 仅供测试：清空所有站点的自适应状态 */
export function resetSiteAdaptive(): void {
  states.clear()
}

