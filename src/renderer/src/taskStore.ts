import { useSyncExternalStore } from 'react'
import type { DownloadTask } from '../../shared/types'
import { api } from './api'

type TaskOp = { kind: 'upsert'; task: DownloadTask } | { kind: 'remove'; id: string }
type Listener = () => void

let tasks: DownloadTask[] = []
let initialized = 0
let offUpdate: (() => void) | null = null
let offRemove: (() => void) | null = null
let loadSeq = 0
let eventSeq = 0
let reloadInFlight = false
let pendingOps: Array<{ seq: number; op: TaskOp }> = []
const listeners = new Set<Listener>()

function emit(): void {
  for (const listener of [...listeners]) listener()
}

function setTasks(next: DownloadTask[]): void {
  tasks = next
  emit()
}

function applyOp(list: DownloadTask[], op: TaskOp): DownloadTask[] {
  if (op.kind === 'remove') {
    if (!list.some((task) => task.id === op.id)) return list
    return list.filter((task) => task.id !== op.id)
  }
  const index = list.findIndex((task) => task.id === op.task.id)
  if (index < 0) return [op.task, ...list]
  const next = list.slice()
  next[index] = op.task
  return next
}

function record(op: TaskOp): void {
  eventSeq += 1
  // 只有正在 reload 时才需要暂存事件；平时只更新本地任务，避免长时间下载时无限累积。
  if (reloadInFlight) pendingOps.push({ seq: eventSeq, op })
}

function onUpdate(task: DownloadTask): void {
  record({ kind: 'upsert', task })
  setTasks(applyOp(tasks, { kind: 'upsert', task }))
}

function onRemove(id: string): void {
  record({ kind: 'remove', id })
  setTasks(applyOp(tasks, { kind: 'remove', id }))
}

/** 重新拉取主进程任务列表；拉取期间的增量事件继续应用，避免旧快照覆盖新进度。 */
export async function reloadTasks(): Promise<void> {
  const seq = ++loadSeq
  const startEvent = eventSeq
  reloadInFlight = true
  try {
    const list = await api.tasks()
    if (seq !== loadSeq) return
    const ops = pendingOps.filter((entry) => entry.seq > startEvent).map((entry) => entry.op)
    let next = list
    for (const op of ops) next = applyOp(next, op)
    setTasks(next)
  } catch {
    // 读取失败时本地已收到的事件仍保留在 tasks 中，无需重放 pendingOps
  } finally {
    if (seq === loadSeq) {
      reloadInFlight = false
      pendingOps = []
    }
  }
}

/** 加入新任务：主进程可能已经先推送了进度事件，这里保证新任务排在最前且不重复。 */
export function upsertTasks(created: DownloadTask[]): void {
  if (!created.length) return
  const ids = new Set(created.map((task) => task.id))
  for (const task of created) record({ kind: 'upsert', task })
  setTasks([...created, ...tasks.filter((task) => !ids.has(task.id))])
}

/** 主进程删除结束后同步清理本地终态任务，避免等待 task:remove 事件期间的闪烁。 */
export function removeFinishedTasks(): void {
  const next = tasks.filter((task) => !['completed', 'failed', 'cancelled'].includes(task.status))
  if (next.length === tasks.length) return
  const kept = new Set(next.map((task) => task.id))
  for (const task of tasks) if (!kept.has(task.id)) record({ kind: 'remove', id: task.id })
  setTasks(next)
}

export function getTasks(): DownloadTask[] {
  return tasks
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** 在 App 根部挂载一次：建立唯一一份 task:update/task:remove 订阅并拉取初始列表。 */
export function initTaskStore(): () => void {
  initialized += 1
  if (initialized === 1) {
    offUpdate = api.onTaskUpdate(onUpdate)
    offRemove = api.onTaskRemove(onRemove)
    void reloadTasks()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    initialized -= 1
    if (initialized === 0) {
      offUpdate?.()
      offRemove?.()
      offUpdate = null
      offRemove = null
    }
  }
}

export function useTasks(): DownloadTask[] {
  return useSyncExternalStore(subscribe, getTasks, getTasks)
}

export interface TaskSummary {
  activeTasks: number
  recentDownloads: DownloadTask[]
  downloadedKeys: Set<string>
}

let summarySource: DownloadTask[] | null = null
let summaryCache: TaskSummary | null = null

function buildSummary(list: DownloadTask[]): TaskSummary {
  const activeTasks = list.filter((task) => task.status === 'downloading' || task.status === 'merging').length
  const recentDownloads = list
    .filter((task) => task.status === 'completed' && task.savePath)
    .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
    .slice(0, 3)
  const downloadedKeys = new Set(
    list.filter((task) => task.status === 'completed').flatMap((task) => [task.title, task.url])
  )
  return { activeTasks, recentDownloads, downloadedKeys }
}

function sameSummary(a: TaskSummary, b: TaskSummary): boolean {
  if (a.activeTasks !== b.activeTasks) return false
  if (a.recentDownloads.length !== b.recentDownloads.length) return false
  for (let i = 0; i < a.recentDownloads.length; i += 1) {
    if (a.recentDownloads[i] !== b.recentDownloads[i]) return false
  }
  if (a.downloadedKeys.size !== b.downloadedKeys.size) return false
  for (const key of a.downloadedKeys) if (!b.downloadedKeys.has(key)) return false
  return true
}

/**
 * 给 App 根组件用的派生视图：进度事件只改速度/进度时返回同一份快照，
 * 因而不会让整个根组件（侧栏、解析页等）每 250ms 重渲染一次。
 */
export function getTaskSummary(): TaskSummary {
  if (summarySource === tasks && summaryCache) return summaryCache
  const next = buildSummary(tasks)
  summarySource = tasks
  if (summaryCache && sameSummary(summaryCache, next)) return summaryCache
  summaryCache = next
  return next
}

export function useTaskSummary(): TaskSummary {
  return useSyncExternalStore(subscribe, getTaskSummary, getTaskSummary)
}
