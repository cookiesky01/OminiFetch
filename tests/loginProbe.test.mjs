import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseBaiduLoginProbe } from './.out/main/util/loginProbe.js'

test('百度网盘登录探测：未登录返回 errno=-6', () => {
  // 实测匿名请求 https://pan.baidu.com/api/gettemplatevariable?fields=["username","uk"]
  assert.equal(parseBaiduLoginProbe('{"errno":-6,"result":[],"request_id":9155071626635627391}'), false)
})

test('百度网盘登录探测：有效 BDUSS 返回带用户名的 result 数组', () => {
  assert.equal(parseBaiduLoginProbe('{"errno":0,"result":["某某某",2549416556],"request_id":1}'), true)
})

test('百度网盘登录探测：result 是对象时读 username', () => {
  assert.equal(parseBaiduLoginProbe('{"errno":0,"result":{"username":"abc","uk":1}}'), true)
  assert.equal(parseBaiduLoginProbe('{"errno":0,"result":{"username":""}}'), false)
})

test('百度网盘登录探测：空用户名、非 0 errno、坏 JSON 一律按未登录', () => {
  assert.equal(parseBaiduLoginProbe('{"errno":0,"result":[""]}'), false)
  assert.equal(parseBaiduLoginProbe('{"errno":0,"result":[]}'), false)
  assert.equal(parseBaiduLoginProbe('{"errno":2,"result":["abc"]}'), false)
  assert.equal(parseBaiduLoginProbe('{"errno":0}'), false)
  assert.equal(parseBaiduLoginProbe('<html>oops</html>'), false)
  assert.equal(parseBaiduLoginProbe(''), false)
})
