import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function exists(file: string): boolean {
  try {
    return fs.existsSync(file)
  } catch {
    return false
  }
}

export function statSize(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

export function uniquePath(desired: string): string {
  if (!exists(desired)) return desired
  const dir = path.dirname(desired)
  const ext = path.extname(desired)
  const base = path.basename(desired, ext)
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, base + ' (' + i + ')' + ext)
    if (!exists(candidate)) return candidate
  }
  return path.join(dir, base + '-' + Date.now() + ext)
}

export async function rmrf(target: string): Promise<void> {
  try {
    await fs.promises.rm(target, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

export async function writeStreamTo(file: string, data: Buffer): Promise<void> {
  await fs.promises.writeFile(file, data)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** 按「精确字节数」拼接分片（分片可能因工作窃取多写了尾部，这里只取有效部分） */
export async function concatSlices(
  slices: Array<{ file: string; bytes: number }>,
  dest: string
): Promise<void> {
  const bufferSize = 4 * 1024 * 1024
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(dest, { highWaterMark: bufferSize })
    let index = 0
    out.on('error', reject)
    const next = () => {
      if (index >= slices.length) {
        out.end(() => resolve())
        return
      }
      const slice = slices[index++]
      const input = fs.createReadStream(slice.file, {
        start: 0,
        end: Math.max(0, slice.bytes - 1),
        highWaterMark: bufferSize
      })
      input.on('error', reject)
      input.on('end', next)
      input.pipe(out, { end: false })
    }
    next()
  })
}

export async function concatFiles(parts: string[], dest: string): Promise<void> {
  // 大文件合并用 4MB 缓冲，减少系统调用次数（分片多时合并更快）
  const bufferSize = 4 * 1024 * 1024
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(dest, { highWaterMark: bufferSize })
    let index = 0
    out.on('error', reject)
    const next = () => {
      if (index >= parts.length) {
        out.end(() => resolve())
        return
      }
      const part = parts[index++]
      const input = fs.createReadStream(part, { highWaterMark: bufferSize })
      input.on('error', reject)
      input.on('end', next)
      input.pipe(out, { end: false })
    }
    next()
  })
}

/** Windows 上 rename 偶尔会被杀毒 / 索引服务短暂占用，报 EPERM / EACCES / EBUSY 时重试几次 */
async function renameWithRetry(tmp: string, file: string): Promise<void> {
  const transient = new Set(['EPERM', 'EACCES', 'EBUSY'])
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(tmp, file)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (!code || !transient.has(code) || attempt >= 5) throw err
      await sleep(30 * (attempt + 1))
    }
  }
}

/**
 * 原子写文件：先写同目录临时文件再 rename 覆盖，避免进程中断留下半截文件。
 * 跨设备 rename 报 EXDEV 时退化为复制 + 删除临时文件。
 */
export async function writeFileAtomic(file: string, data: string | Buffer): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp'
  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(tmp, 'w')
    await handle.writeFile(data)
    // fsync 失败（部分文件系统不支持）不阻断后续 rename
    await handle.sync().catch(() => undefined)
    await handle.close()
    handle = null
    try {
      await renameWithRetry(tmp, file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
      await fs.promises.copyFile(tmp, file)
      await fs.promises.unlink(tmp).catch(() => undefined)
    }
  } catch (err) {
    try {
      if (handle) await handle.close()
    } catch {
      /* ignore */
    }
    await fs.promises.unlink(tmp).catch(() => undefined)
    throw err
  }
}
