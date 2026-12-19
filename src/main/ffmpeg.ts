import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolveBin } from './paths'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

export function ffmpegBin(): string {
  return resolveBin(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
}

export function hasFfmpeg(): boolean {
  return !!ffmpegBin()
}

export function runProcess(bin: string, args: string[], timeoutMs = 10 * 60 * 1000, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (!bin) {
      reject(new Error('未找到可执行程序'))
      return
    }
    if (signal?.aborted) {
      reject(Object.assign(new Error('ABORTED'), { name: 'AbortError' }))
      return
    }
    const child = spawn(bin, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(Object.assign(new Error('ABORTED'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(new Error('进程超时'))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8')
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000)
    })
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

export class FfmpegError extends Error {
  stderr: string
  constructor(message: string, stderr: string) {
    super(message)
    this.name = 'FfmpegError'
    this.stderr = stderr
  }
}

export async function ffmpegArgs(args: string[], timeoutMs?: number, signal?: AbortSignal): Promise<void> {
  const bin = ffmpegBin()
  if (!bin) throw new FfmpegError('未找到 ffmpeg，请检查安装目录下的 bin 文件夹', '')
  const result = await runProcess(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], timeoutMs, signal)
  if (result.code !== 0) {
    throw new FfmpegError('ffmpeg 处理失败 (exit ' + result.code + ')', result.stderr.slice(-3000))
  }
}

export async function ffmpegVersion(): Promise<string> {
  const bin = ffmpegBin()
  if (!bin) return ''
  try {
    const res = await runProcess(bin, ['-version'], 15000)
    const first = res.stdout.split(/\r?\n/)[0] || ''
    return first.replace(/^ffmpeg version\s*/i, '').split(' ')[0]
  } catch {
    return ''
  }
}

/** 用 concat 列表合并分片（TS 或 fMP4） */
export async function concatWithList(listFile: string, dest: string, inputDir: string): Promise<void> {
  const tsArgs = ['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', dest]
  try {
    await ffmpegArgs(tsArgs)
    return
  } catch (err) {
    console.warn('[ffmpeg] concat with aac_adtstoasc failed, retry plain copy', (err as Error).message)
  }
  const plain = ['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', dest]
  try {
    await ffmpegArgs(plain)
    return
  } catch (err) {
    throw err
  }
}

/**
 * 合并直播录制分段为单个文件（无损，不转码）。
 * 直播断流重连会生成多个独立 FLV 分段，直接追加字节会破坏文件；
 * 这里用 concat demuxer 按顺序拼接，秒级完成。
 */
async function ffmpegArgsAllowFail(args: string[], timeoutMs?: number): Promise<boolean> {
  const bin = ffmpegBin()
  if (!bin) throw new FfmpegError('未找到 ffmpeg，请检查安装目录下的 bin 文件夹', '')
  const result = await runProcess(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], timeoutMs)
  if (result.code !== 0) {
    console.warn('[ffmpeg] 分段转换未完全成功，保留已处理内容：' + result.stderr.slice(-500))
    return false
  }
  return true
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/** 用 concat demuxer 顺序拼接同等编码的分段 */
async function concatFiles(files: string[], dest: string): Promise<void> {
  const listFile = path.join(path.dirname(dest), '.live-concat-' + Date.now() + '.txt')
  try {
    fs.writeFileSync(
      listFile,
      files.map((file) => "file '" + file.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'").join('\n'),
      'utf8'
    )
    try {
      await ffmpegArgs(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-fflags', '+genpts', dest])
    } catch (err) {
      console.warn('[ffmpeg] live concat copy failed, retry with aac bsf', (err as Error).message)
      await ffmpegArgs([
        '-f', 'concat', '-safe', '0', '-i', listFile,
        '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-fflags', '+genpts', dest
      ])
    }
  } finally {
    safeUnlink(listFile)
  }
}

export async function mergeLiveSegments(parts: string[], dest: string): Promise<void> {
  const usable = parts.filter((file) => fileSize(file) > 0)
  if (!usable.length) throw new Error('没有可合并的录制分段')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  // 直播分段是从直播流中间被切断的 FLV：末尾几帧常常是半包。
  // 单段直接 remux 会把半帧原样写进成品（播放器在结尾报「Invalid NAL unit size」/花屏）；
  // 多段用 concat demuxer 更会一遇半包就中断（且 ffmpeg 仍返回 0），结果只剩第一段的长度
  // ——用户看到的是「录了一小时，文件只有几秒」。
  // 所以先把每段转成 TS（转换时 ffmpeg 会丢掉半包，非 0 退出时已写出的内容依然可用），
  // 再按 TS 列表拼接，最后封装成目标文件。
  const workDir = path.join(path.dirname(dest), '.live-merge-' + Date.now())
  fs.mkdirSync(workDir, { recursive: true })
  try {
    const tsFiles: string[] = []
    for (let i = 0; i < usable.length; i++) {
      const ts = path.join(workDir, 'seg-' + String(i).padStart(4, '0') + '.ts')
      await ffmpegArgsAllowFail(['-fflags', '+genpts', '-i', usable[i], '-c', 'copy', '-f', 'mpegts', ts])
      if (fileSize(ts) <= 0) {
        throw new FfmpegError('合并录制分段失败：第 ' + (i + 1) + '/' + usable.length + ' 段无法读取', '')
      }
      tsFiles.push(ts)
    }
    const inputTotal = usable.reduce((sum, file) => sum + fileSize(file), 0)
    const tsTotal = tsFiles.reduce((sum, file) => sum + fileSize(file), 0)
    // 转换丢失过多（极少见）时退回直接拼接原始分段，避免把内容合丢
    if (tsTotal < inputTotal * 0.5) {
      console.warn('[ffmpeg] live segment 转 TS 丢数据过多，退回直接拼接原始分段')
      await concatFiles(usable, dest)
      return
    }
    await concatFiles(tsFiles, dest)
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/** 单个 MP4 / m4s 文件重封装 */
export async function remuxSingle(input: string, dest: string): Promise<void> {
  await ffmpegArgs(['-i', input, '-c', 'copy', '-movflags', '+faststart', dest])
}

/** 视频+音频分别合并 */
export async function muxTracks(video: string, audio: string | undefined, dest: string): Promise<void> {
  if (audio) {
    await ffmpegArgs(['-i', video, '-i', audio, '-c', 'copy', '-movflags', '+faststart', dest])
  } else {
    await remuxSingle(video, dest)
  }
}

/**
 * 用 ffmpeg 自身读取视频宽高（替代 ffprobe，省掉 80MB 的第二个二进制）。
 * ffmpeg -i 会把流信息打到 stderr，即使没有输出文件也够用。
 */
export async function probeVideoSize(file: string): Promise<{ width: number; height: number } | null> {
  const bin = ffmpegBin()
  if (!bin) return null
  try {
    const res = await runProcess(bin, ['-hide_banner', '-i', file], 20000)
    const text = res.stderr || res.stdout
    const match = /Stream[^\n]*Video:[\s\S]{0,200}?(\d{2,5})x(\d{2,5})/.exec(text)
    if (!match) return null
    const width = Number(match[1])
    const height = Number(match[2])
    if (!width || !height) return null
    return { width, height }
  } catch {
    return null
  }
}

export async function concatBinary(parts: string[], dest: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(dest)
    let i = 0
    out.on('error', reject)
    const next = () => {
      if (i >= parts.length) {
        out.end(() => resolve())
        return
      }
      const input = fs.createReadStream(parts[i++])
      input.on('error', reject)
      input.on('end', next)
      input.pipe(out, { end: false })
    }
    next()
  })
}

export function safeUnlink(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch {
    /* ignore */
  }
}

export function dirOf(file: string): string {
  return path.dirname(file)
}
