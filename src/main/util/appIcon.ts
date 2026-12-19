import { app, nativeImage } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

/**
 * 统一的应用图标路径。
 * 打包后安装包会把 resources/icon.png 复制到 process.resourcesPath；
 * 开发模式直接读项目内的 resources/icon.png，避免任务栏/托盘退回 Electron 默认图标。
 */
export function appIconPath(): string {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.png'),
        path.join(process.resourcesPath, 'app.asar', 'build', 'icon.ico')
      ]
    : [
        path.join(app.getAppPath(), 'resources', 'icon.png'),
        path.join(__dirname, '..', '..', '..', 'resources', 'icon.png'),
        path.join(app.getAppPath(), 'build', 'icon.ico')
      ]
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* ignore */
    }
  }
  return candidates[0]
}

/** 托盘/通知用的 NativeImage，加载失败时回退到 ico */
export function appIconImage(): Electron.NativeImage {
  const primary = nativeImage.createFromPath(appIconPath())
  if (!primary.isEmpty()) return primary
  const fallback = app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar', 'build', 'icon.ico')
    : path.join(app.getAppPath(), 'build', 'icon.ico')
  return nativeImage.createFromPath(fallback)
}
