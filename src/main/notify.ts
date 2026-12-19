// 下载完成通知：系统通知（窗口不在前台时）+ 提示音（一批任务全部完成时）
import { BrowserWindow, Notification, shell } from 'electron'
import { getSettings } from './settings'

/** 一批任务是否全部结束（没有排队 / 下载中 / 合并中 / 暂停的任务） */
export function batchAllDone(tasks: Array<{ status: string }>): boolean {
  if (!tasks.length) return false
  return !tasks.some((t) => ['queued', 'downloading', 'merging', 'paused'].includes(t.status))
}

/** 窗口是否在前台 */
function windowFocused(): boolean {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
  if (!win) return false
  try {
    return win.isFocused() && win.isVisible()
  } catch {
    return false
  }
}

/** 下载全部完成：按设置弹系统通知与提示音 */
export function notifyBatchComplete(completed: number, failed: number): void {
  const settings = getSettings()
  if (settings.notifyOnComplete && !windowFocused() && Notification.isSupported()) {
    try {
      const title = failed > 0 ? 'OmniFetch · 下载完成（含失败）' : 'OmniFetch · 下载全部完成'
      const body = `共 ${completed} 个任务完成${failed > 0 ? `，${failed} 个失败` : ''}`
      new Notification({ title, body, silent: false }).show()
    } catch {
      /* ignore */
    }
  }
  if (settings.playSoundOnComplete) {
    try {
      shell.beep()
    } catch {
      /* ignore */
    }
  }
}
