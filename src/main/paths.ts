import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

/** 候选 bin 目录：可执行文件同级 / 打包后资源目录 / 开发目录（均相对于程序运行路径） */
export function candidateBinDirs(): string[] {
  const dirs: string[] = []
  try {
    dirs.push(path.join(path.dirname(app.getPath('exe')), 'bin'))
  } catch {
    /* ignore */
  }
  if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, 'bin'))
  try {
    dirs.push(path.join(app.getAppPath(), 'resources', 'bin'))
  } catch {
    /* ignore */
  }
  return [...new Set(dirs)]
}

export function resolveBin(name: string): string {
  for (const dir of candidateBinDirs()) {
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      /* ignore */
    }
  }
  return ''
}

export function ensureDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 默认下载目录：放在用户下载目录，升级安装不会覆盖 */
export function defaultDownloadDir(): string {
  try {
    const dir = path.join(app.getPath('downloads'), 'OmniFetch')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return path.join(process.cwd(), 'downloads')
  }
}

/** 旧版本默认目录（安装目录下的 downloads，升级时容易丢失） */
export function legacyDefaultDir(): string {
  try {
    const base = app.isPackaged ? path.dirname(app.getPath('exe')) : app.getAppPath()
    return path.join(base, 'downloads')
  } catch {
    return ''
  }
}

/** 把旧安装目录下的下载文件搬到用户下载目录，重复文件自动跳过 */
export async function migrateDownloadDir(from: string, to: string): Promise<void> {
  if (!from || !to || path.resolve(from) === path.resolve(to)) return
  try {
    await fs.promises.access(from)
  } catch {
    return
  }
  try {
    await fs.promises.mkdir(to, { recursive: true })
    const entries = await fs.promises.readdir(from, { withFileTypes: true })
    for (const entry of entries) {
      const source = path.join(from, entry.name)
      let target = path.join(to, entry.name)
      if (fs.existsSync(target)) {
        const ext = path.extname(entry.name)
        const base = path.basename(entry.name, ext)
        target = path.join(to, base + ' (migrated)' + ext)
        if (fs.existsSync(target)) continue
      }
      try {
        await fs.promises.rename(source, target)
      } catch {
        try {
          await fs.promises.cp(source, target, { recursive: true, errorOnExist: false })
          await fs.promises.rm(source, { recursive: true, force: true })
        } catch {
          /* 单个文件失败不影响其他文件 */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

export function tempRoot(): string {
  const dir = path.join(app.getPath('temp'), 'omnifetch')
  ensureDir(dir)
  return dir
}

export function userFile(name: string): string {
  return path.join(app.getPath('userData'), name)
}
