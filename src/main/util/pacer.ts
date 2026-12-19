/**
 * 全局限速器：按「字节数 → 时间片」预约同一条时间线。
 *
 * 之前的实现是「1 秒窗口内累加，超过配额就等待并重置窗口」，
 * 但多连接并发调用时每个连接都会把 windowStart / used 重置一遍，
 * 实际速率会明显超过设置值（连接越多超得越厉害）。
 * 现在改成按字节预约：谁先调用谁先占用时间片，总速率稳定在设定值附近。
 */
export class Pacer {
  private limitBytesPerSec: number
  /** 下一个可用的时间点（毫秒时间戳） */
  private nextFreeAt = 0

  constructor(limitKbps: number) {
    this.limitBytesPerSec = Math.max(0, limitKbps) * 1024
  }

  /** 用户中途改限速时，已经在跑的引擎也能跟着变 */
  setLimit(limitKbps: number): void {
    this.limitBytesPerSec = Math.max(0, limitKbps) * 1024
  }

  get enabled(): boolean {
    return this.limitBytesPerSec > 0
  }

  async consume(bytes: number): Promise<void> {
    if (!this.enabled || bytes <= 0) return
    const now = Date.now()
    // 长时间空闲（暂停/等待）后重新起算，避免预约队列把后续请求压住
    if (this.nextFreeAt < now - 1000) this.nextFreeAt = now
    const start = Math.max(now, this.nextFreeAt)
    const duration = (bytes / this.limitBytesPerSec) * 1000
    this.nextFreeAt = start + duration
    const wait = start + duration - now
    if (wait >= 4) await new Promise<void>((resolve) => setTimeout(resolve, wait))
  }
}

/**
 * 全局共享的限速器：设置里的「限速」是总带宽，不是每个任务的带宽。
 * 以前每个引擎实例 new 一个 Pacer，同时下 3 个任务时实际速度是 3 倍限速值。
 */
let sharedPacer: Pacer | null = null

export function getGlobalPacer(limitKbps: number): Pacer {
  if (!sharedPacer) sharedPacer = new Pacer(limitKbps)
  else sharedPacer.setLimit(limitKbps)
  return sharedPacer
}
