// 下载完成通知：自绘桌面通知（窗口不在前台时）+ 提示音（一批任务全部完成时）
// 注意：不能用 Windows 系统 Toast（Notification）——它被点击时系统会激活宿主窗口，
// 把 Electron 主界面/任务栏窗口调到前台；这里改用与剪贴板提示一致的自绘通知窗。
import { BrowserWindow, shell } from 'electron'
import { getSettings } from './settings'
import { isClipboardToastWindow } from './clipboardToast'
import { isNotifyToastWindow, showNotifyToast } from './notifyToast'

/** 一批任务是否全部结束（没有排队 / 下载中 / 合并中 / 暂停的任务） */
export function batchAllDone(tasks: Array<{ status: string }>): boolean {
  if (!tasks.length) return false
  return !tasks.some((t) => ['queued', 'downloading', 'merging', 'paused'].includes(t.status))
}

/** 主窗口是否在前台（排除自绘提示/通知窗自身，它们也是 BrowserWindow） */
function windowFocused(): boolean {
  const wins = BrowserWindow.getAllWindows().filter(
    (w) => !w.isDestroyed() && !isClipboardToastWindow(w) && !isNotifyToastWindow(w)
  )
  return wins.some((win) => {
    try {
      return win.isFocused() && win.isVisible()
    } catch {
      return false
    }
  })
}

/** 下载全部完成：按设置弹自绘通知与提示音 */
export function notifyBatchComplete(completed: number, failed: number): void {
  const settings = getSettings()
  if (settings.notifyOnComplete && !windowFocused()) {
    try {
      showNotifyToast(completed, failed)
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
