import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeProxyRules, parseNodeProxy, isValidProxy } from './.out/main/util/proxyRules.js'

test('normalizeProxyRules 补全协议', () => {
  assert.equal(normalizeProxyRules('127.0.0.1:7890'), 'http://127.0.0.1:7890')
  assert.equal(normalizeProxyRules('  127.0.0.1:7890  '), 'http://127.0.0.1:7890')
  assert.equal(normalizeProxyRules('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080')
  assert.equal(normalizeProxyRules('http=a:1;https=a:1'), 'http=a:1;https=a:1')
  assert.equal(normalizeProxyRules(''), '')
  assert.equal(normalizeProxyRules(undefined), '')
})

test('parseNodeProxy 只接受 http/https', () => {
  const plain = parseNodeProxy('127.0.0.1:7890')
  assert.equal(plain?.protocol, 'http:')
  assert.equal(plain?.hostname, '127.0.0.1')
  assert.equal(plain?.port, 7890)
  assert.equal(plain?.auth, undefined)

  assert.equal(parseNodeProxy('socks5://127.0.0.1:1080'), null, 'socks 在 Node 侧不实现')
  assert.equal(parseNodeProxy('http=a:1;https=a:1'), null, 'Electron 规则串 Node 侧不解析')
  assert.equal(parseNodeProxy(''), null)

  const auth = parseNodeProxy('http://user:p%40ss@1.2.3.4:8080')
  assert.equal(auth?.auth, 'Basic ' + Buffer.from('user:p@ss').toString('base64'))
  assert.equal(auth?.port, 8080)
})

test('isValidProxy 拦截坏值', () => {
  assert.equal(isValidProxy(''), true, '空值 = 不走代理')
  assert.equal(isValidProxy('127.0.0.1:7890'), true)
  assert.equal(isValidProxy('socks5://1.2.3.4:1080'), true)
  assert.equal(isValidProxy('http=a:1;https=a:1'), true)
  assert.equal(isValidProxy('127.0.0.1:99999'), false)
  assert.equal(isValidProxy('127.0.0.1'), false)
  assert.equal(isValidProxy('这不是代理'), false)
})
