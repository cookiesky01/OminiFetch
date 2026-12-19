import { globalShortcut } from 'electron'
import type { HotkeyStatus } from '../shared/types'
import { getSettings } from './settings'

let handler: (() => void) | null = null
let currentAccelerator = ''
let lastError = ''

/** 把设置里的 Ctrl+Alt+D 转成 Electron accelerator */
function toAccelerator(shortcut: string): string {
  return shortcut
    .split('+')
    .map((part) => {
      const lower = part.trim().toLowerCase()
      if (lower === 'ctrl' || lower === 'control') return 'Control'
      if (lower === 'meta' || lower === 'win' || lower === 'cmd') return 'Super'
      if (lower === 'alt') return 'Alt'
      if (lower === 'shift') return 'Shift'
      return part.trim()
    })
    .join('+')
}

function status(shortcut: string, accelerator: string): HotkeyStatus {
  const active = currentAccelerator
  let registered = false
  try {
    registered = Boolean(accelerator && active === accelerator && globalShortcut.isRegistered(accelerator))
  } catch {
    registered = false
  }
  return {
    shortcut,
    accelerator,
    registered,
    active,
    error: registered ? undefined : lastError || undefined
  }
}

export function refreshParseHotkey(): HotkeyStatus {
  const shortcut = String(getSettings().parseShortcut || '').trim()
  const accelerator = shortcut ? toAccelerator(shortcut) : ''
  if (!handler) {
    lastError = '快捷键模块尚未就绪'
    return status(shortcut, accelerator)
  }
  if (!accelerator) {
    if (currentAccelerator) {
      try {
        globalShortcut.unregister(currentAccelerator)
      } catch {
        /* ignore */
      }
      currentAccelerator = ''
    }
    lastError = ''
    return status(shortcut, accelerator)
  }
  if (accelerator === currentAccelerator) {
    try {
      if (globalShortcut.isRegistered(accelerator)) {
        lastError = ''
        return status(shortcut, accelerator)
      }
    } catch {
      /* 继续尝试重新注册 */
    }
    currentAccelerator = ''
  }
  try {
    // 先注册新键；失败就保留旧键，避免用户改成一个被占用的组合后两个都不能用
    if (!globalShortcut.register(accelerator, handler)) {
      lastError = '快捷键已被其它程序占用'
      if (currentAccelerator === accelerator) currentAccelerator = ''
      return status(shortcut, accelerator)
    }
    const previous = currentAccelerator
    currentAccelerator = accelerator
    lastError = ''
    if (previous && previous !== accelerator) {
      try {
        globalShortcut.unregister(previous)
      } catch {
        /* ignore */
      }
    }
    return status(shortcut, accelerator)
  } catch (err) {
    lastError = '快捷键注册失败：' + (err as Error).message
    return status(shortcut, accelerator)
  }
}

export function getParseHotkeyStatus(): HotkeyStatus {
  return refreshParseHotkey()
}

export function setParseHotkeyHandler(fn: () => void): void {
  handler = fn
}

export function stopParseHotkey(): void {
  if (currentAccelerator) {
    try {
      globalShortcut.unregister(currentAccelerator)
    } catch {
      /* ignore */
    }
  }
  currentAccelerator = ''
  lastError = ''
  handler = null
}
