import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseNetdiskLink,
  isNetdiskShareUrl,
  unsupportedNetdiskLabel,
  detectNetdiskLinks,
  withNetdiskPwd
} from './.out/main/netdisk/detect.js'

test('百度网盘分享链接带提取码', () => {
  const link = parseNetdiskLink('https://pan.baidu.com/s/1AbCdEf?pwd=x9y8')
  assert.equal(link?.provider, 'baidu')
  assert.equal(link?.shareId, '1AbCdEf')
  assert.equal(link?.pwd, 'x9y8')
  assert.equal(link?.url, 'https://pan.baidu.com/s/1AbCdEf')
})

test('百度网盘 /share/init?surl= 形式', () => {
  const link = parseNetdiskLink('https://pan.baidu.com/share/init?surl=AbCdEf&pwd=1234')
  assert.equal(link?.provider, 'baidu')
  assert.equal(link?.shareId, 'AbCdEf')
  assert.equal(link?.pwd, '1234')
})

test('夸克网盘分享链接', () => {
  const link = parseNetdiskLink('https://pan.quark.cn/s/0a1b2c3d4e5f')
  assert.equal(link?.provider, 'quark')
  assert.equal(link?.shareId, '0a1b2c3d4e5f')
})

test('123 云盘分享链接（含 .html 和省略协议）', () => {
  const link = parseNetdiskLink('www.123pan.com/s/abc-DEF.html')
  assert.equal(link?.provider, 'pan123')
  assert.equal(link?.shareId, 'abc-DEF')
  const bare = parseNetdiskLink('123pan.cn/s/xyz?password=1234')
  assert.equal(bare?.provider, 'pan123')
  assert.equal(bare?.pwd, '1234')
})

test('Mega 新版链接保留密钥', () => {
  const link = parseNetdiskLink('https://mega.nz/folder/AbCdEfGh#0123456789abcdefABCDEF')
  assert.equal(link?.provider, 'mega')
  assert.equal(link?.shareId, 'AbCdEfGh')
  assert.equal(link?.extra?.key, '0123456789abcdefABCDEF')
})

test('Mega 旧版 #!ID!KEY 链接', () => {
  const link = parseNetdiskLink('https://mega.nz/#!AbCdEfGh!0123456789abcdefABCDEF')
  assert.equal(link?.provider, 'mega')
  assert.equal(link?.shareId, 'AbCdEfGh')
  assert.equal(link?.extra?.key, '0123456789abcdefABCDEF')
})

test('暂不支持的网盘能识别出平台名', () => {
  assert.equal(unsupportedNetdiskLabel('https://www.aliyundrive.com/s/xyz'), '阿里云盘')
  assert.equal(unsupportedNetdiskLabel('https://cloud.189.cn/t/abc'), '天翼云盘')
  assert.equal(unsupportedNetdiskLabel('https://pan.baidu.com/s/1AbCdEf'), null)
})

test('普通网页不是网盘链接', () => {
  assert.equal(parseNetdiskLink('https://example.com/video.mp4'), null)
  assert.equal(isNetdiskShareUrl('https://example.com/'), false)
})

test('从分享文案里同时识别链接和提取码', () => {
  const { links, unsupported } = detectNetdiskLinks('链接: https://pan.baidu.com/s/1AbCdEf 提取码：x9y8 复制这段内容打开App')
  assert.equal(links.length, 1)
  assert.equal(links[0].provider, 'baidu')
  assert.equal(links[0].pwd, 'x9y8')
  assert.deepEqual(unsupported, [])
})

test('多个链接去重、识别夸克提取码与暂不支持平台', () => {
  const text = 'quark: https://pan.quark.cn/s/abc 密码 q1w2 ；阿里 https://www.aliyundrive.com/s/xyz'
  const { links, unsupported } = detectNetdiskLinks(text)
  assert.equal(links.length, 1)
  assert.equal(links[0].pwd, 'q1w2')
  assert.deepEqual(unsupported, ['阿里云盘'])
})

test('Mega 密钥单独写在文案里也能关联', () => {
  const text = 'https://mega.nz/folder/AbCdEfGh 密钥 0123456789abcdefABCDEF'
  const { links } = detectNetdiskLinks(text)
  assert.equal(links.length, 1)
  assert.equal(links[0].extra?.key, '0123456789abcdefABCDEF')
})

test('withNetdiskPwd 补提取码', () => {
  const link = parseNetdiskLink('https://pan.baidu.com/s/1AbCdEf')
  assert.ok(link)
  link.pwd = 'x9y8'
  assert.equal(withNetdiskPwd(link), 'https://pan.baidu.com/s/1AbCdEf?pwd=x9y8')
})

// ---------------------------------------------------------------------------
// Mega 加密工具（下载引擎用它们把端到端加密的密文还原成原文件）
// ---------------------------------------------------------------------------
import { createCipheriv } from 'node:crypto'
import {
  decodeMegaKey,
  encodeMegaKey,
  splitFileKey,
  decryptMegaContent
} from './.out/main/netdisk/mega.js'

const megaKey = Buffer.from(Array.from({ length: 32 }, (_v, i) => (i * 7 + 3) & 0xff))

test('Mega 文件密钥 base64url 编解码可逆', () => {
  const encoded = encodeMegaKey(megaKey)
  assert.doesNotMatch(encoded, /[+/=]/)
  assert.deepEqual(decodeMegaKey(encoded), megaKey)
  assert.throws(() => decodeMegaKey(''), /缺少解密密钥/)
  assert.throws(() => decodeMegaKey(Buffer.alloc(8).toString('base64')), /长度不正确/)
})

test('Mega 文件密钥拆分：aesKey 异或、iv 为后 8 字节 nonce 加 8 字节 0', () => {
  const { aesKey, iv, metaMac } = splitFileKey(megaKey)
  assert.equal(aesKey.length, 16)
  for (let i = 0; i < 16; i++) assert.equal(aesKey[i], megaKey[i] ^ megaKey[i + 16])
  assert.equal(iv.length, 16)
  assert.deepEqual(iv.subarray(0, 8), megaKey.subarray(16, 24))
  assert.deepEqual(iv.subarray(8), Buffer.alloc(8))
  assert.deepEqual(metaMac, megaKey.subarray(24, 32))
})

test('Mega 内容 AES-128-CTR 解密与标准实现一致', () => {
  const { aesKey, iv } = splitFileKey(megaKey)
  const plain = Buffer.from('OmniFetch Mega 解密测试'.repeat(5) + '\x00\x01\x02', 'utf8')
  const cipher = createCipheriv('aes-128-ctr', aesKey, iv)
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  assert.deepEqual(decryptMegaContent(megaKey, ciphertext, 0), plain)
  // 与直接解整段一致：按任意偏移分段解密后拼接
  let joined = Buffer.alloc(0)
  for (let off = 0; off < ciphertext.length; off += 33) {
    const end = Math.min(ciphertext.length, off + 33)
    joined = Buffer.concat([joined, decryptMegaContent(megaKey, ciphertext.subarray(off, end), off)])
  }
  assert.equal(joined.length, plain.length)
  assert.deepEqual(joined, plain)
  // 非 16 对齐偏移也要正确
  for (const off of [1, 7, 15, 16, 17, 31, 100]) {
    assert.deepEqual(decryptMegaContent(megaKey, ciphertext.subarray(off), off), plain.subarray(off))
  }
})
