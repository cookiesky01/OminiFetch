import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { AnalyzeHistoryEntry, AnalyzeOptions, AnalyzeResult } from '../shared/types'
import { userFile } from './paths'
import { writeFileAtomic } from './util/fsx'

const MAX_ENTRIES = 40
const MAX_ITEMS_PER_ENTRY = 400

function file(): string {
  return userFile('analyze-history.json')
}

function trimResults(results: AnalyzeResult[]): AnalyzeResult[] {
  let budget = MAX_ITEMS_PER_ENTRY
  return results.map((result) => {
    const items = result.items.slice(0, Math.max(0, budget))
    budget -= items.length
    return { ...result, items }
  })
}

function normalizeEntry(raw: unknown): AnalyzeHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Partial<AnalyzeHistoryEntry>
  if (!Array.isArray(value.results) || !value.results.length) return null
  const results = value.results
    .filter((item): item is AnalyzeResult => Boolean(item) && typeof item === 'object' && Array.isArray(item.items))
    .map((item) => ({
      ...item,
      url: typeof item.url === 'string' ? item.url : '',
      warnings: Array.isArray(item.warnings) ? item.warnings.filter((warning): warning is string => typeof warning === 'string') : [],
      elapsed: Number.isFinite(item.elapsed) ? Number(item.elapsed) : 0
    }))
  if (!results.length) return null
  const urls = Array.isArray(value.urls) ? value.urls.filter((url): url is string => typeof url === 'string') : []
  const options: AnalyzeOptions = {
    deepSniff: Boolean(value.options?.deepSniff),
    useYtdlp: Boolean(value.options?.useYtdlp),
    liveQuality: typeof value.options?.liveQuality === 'string' ? value.options.liveQuality : undefined
  }
  const trimmed = trimResults(results)
  return {
    id: typeof value.id === 'string' && value.id ? value.id : randomUUID(),
    createdAt: Number.isFinite(value.createdAt) ? Number(value.createdAt) : Date.now(),
    urls,
    options,
    results: trimmed,
    itemCount: trimmed.reduce((sum, result) => sum + result.items.length, 0)
  }
}

function load(): AnalyzeHistoryEntry[] {
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8')) as unknown
    if (!Array.isArray(data)) return []
    return data.map(normalizeEntry).filter((entry): entry is AnalyzeHistoryEntry => !!entry).slice(0, MAX_ENTRIES)
  } catch {
    return []
  }
}

let cache: AnalyzeHistoryEntry[] | null = null
let writeChain: Promise<void> = Promise.resolve()

function entries(): AnalyzeHistoryEntry[] {
  if (!cache) cache = load()
  return cache
}

function persist(): void {
  // 串行写盘：连续添加/删除时，避免旧的一次异步写覆盖新的结果
  writeChain = writeChain
    .then(() => writeFileAtomic(file(), JSON.stringify(entries(), null, 2)))
    .catch(() => undefined)
}

export function listAnalyzeHistory(): AnalyzeHistoryEntry[] {
  return entries().map((entry) => ({ ...entry }))
}

export function addAnalyzeHistory(input: {
  urls: string[]
  options: AnalyzeOptions
  results: AnalyzeResult[]
}): AnalyzeHistoryEntry | null {
  const entry = normalizeEntry({
    id: randomUUID(),
    createdAt: Date.now(),
    urls: input.urls,
    options: input.options,
    results: input.results
  })
  if (!entry) return null
  cache = [entry, ...entries()].slice(0, MAX_ENTRIES)
  persist()
  return { ...entry }
}

export function removeAnalyzeHistory(id: string): AnalyzeHistoryEntry[] {
  const target = String(id || '')
  if (target) cache = entries().filter((entry) => entry.id !== target)
  persist()
  return listAnalyzeHistory()
}

export function clearAnalyzeHistory(): AnalyzeHistoryEntry[] {
  cache = []
  persist()
  return []
}

/** 导入备份：整体替换解析记录（校验字段、裁剪条数） */
export function replaceAnalyzeHistory(input: unknown): AnalyzeHistoryEntry[] {
  const list = Array.isArray(input) ? input : []
  cache = list
    .map(normalizeEntry)
    .filter((entry): entry is AnalyzeHistoryEntry => !!entry)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_ENTRIES)
  persist()
  return listAnalyzeHistory()
}
