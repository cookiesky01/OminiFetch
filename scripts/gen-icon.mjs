import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'

/**
 * 从 SVG 源文件生成应用图标。
 * 源文件：resources/icon.svg（蓝白曲奇，白色背景 + 蓝色曲奇 + 白色巧克力豆）
 * 产物：build/icon.ico（多尺寸）、build/icon.png、resources/icon.png、src/renderer/public/icon.png
 * 运行：npm run gen:icon
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SVG_PATH = path.join(ROOT, 'resources', 'icon.svg')
const svg = fs.readFileSync(SVG_PATH)

function renderPng(size) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: size },
    font: { loadSystemFonts: false }
  })
  const image = resvg.render()
  if (image.width !== size || image.height !== size) {
    throw new Error(`渲染尺寸异常: ${image.width}x${image.height}, 期望 ${size}x${size}`)
  }
  return image.asPng()
}

function encodeIco(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  const entries = Buffer.alloc(16 * images.length)
  let offset = 6 + 16 * images.length
  images.forEach((img, index) => {
    const e = entries.subarray(index * 16, (index + 1) * 16)
    const dim = img.size >= 256 ? 0 : img.size
    e[0] = dim
    e[1] = dim
    e.writeUInt16LE(1, 4) // 色深平面数
    e.writeUInt16LE(32, 6) // 每像素位数
    e.writeUInt32LE(img.data.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += img.data.length
  })
  return Buffer.concat([header, entries, ...images.map((img) => img.data)])
}

const sizes = [16, 24, 32, 48, 64, 128, 256]
const pngs = sizes.map((size) => ({ size, data: renderPng(size) }))
const png256 = pngs.find((p) => p.size === 256).data

const targets = [
  path.join(ROOT, 'build', 'icon.png'),
  path.join(ROOT, 'resources', 'icon.png'),
  path.join(ROOT, 'src', 'renderer', 'public', 'icon.png')
]
for (const target of targets) fs.mkdirSync(path.dirname(target), { recursive: true })
fs.writeFileSync(path.join(ROOT, 'build', 'icon.ico'), encodeIco(pngs))
for (const target of targets) fs.writeFileSync(target, png256)

console.log('图标已从 resources/icon.svg 生成：')
console.log('  build/icon.ico  ', fs.statSync(path.join(ROOT, 'build', 'icon.ico')).size, 'bytes (7 尺寸)')
for (const target of targets) {
  console.log('  ' + path.relative(ROOT, target).padEnd(34), png256.length, 'bytes (256x256)')
}
