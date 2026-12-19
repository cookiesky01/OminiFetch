import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  douyuStreamAuth,
  douyuQualities,
  parseDouyuRoomId,
  md5Hex
} from './.out/main/util/douyuSign.js'

const md5 = (value) => crypto.createHash('md5').update(value, 'utf8').digest('hex')

test('斗鱼流签名：enc_time 次加盐后再拼 key 与 rid+ts', () => {
  const randStr = 'rI4wcXlrVqG15ETf'
  const key = 'abc123'
  const rid = '9999'
  const ts = 1797001121
  assert.equal(
    douyuStreamAuth({ randStr, key, encTime: 0, isSpecial: false, rid, ts }),
    md5(randStr + key + rid + ts)
  )
  assert.equal(
    douyuStreamAuth({ randStr, key, encTime: 1, isSpecial: false, rid, ts }),
    md5(md5(randStr + key) + key + rid + ts)
  )
  assert.equal(
    douyuStreamAuth({ randStr, key, encTime: 3, isSpecial: false, rid, ts }),
    md5(md5(md5(md5(randStr + key) + key) + key) + key + rid + ts)
  )
})

test('斗鱼流签名：特殊房间只拼 key，不拼 rid+ts', () => {
  const input = { randStr: 'seed', key: 'k', encTime: 1, isSpecial: true, rid: '1', ts: 2 }
  assert.equal(douyuStreamAuth(input), md5(md5('seed' + 'k') + 'k'))
})

test('斗鱼流签名：enc_time 异常值退化为 0 次迭代', () => {
  const base = { randStr: 'seed', key: 'k', isSpecial: false, rid: '9', ts: 7 }
  const expected = md5('seed' + 'k' + '9' + '7')
  for (const encTime of [Number.NaN, Number.POSITIVE_INFINITY, -3, undefined]) {
    assert.equal(douyuStreamAuth({ ...base, encTime }), expected)
  }
})

test('md5Hex 输出 32 位小写十六进制', () => {
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72')
})

test('斗鱼房间号解析：房间页 / 裸房间号 / 非房间页', () => {
  assert.equal(parseDouyuRoomId('https://www.douyu.com/9999'), '9999')
  assert.equal(parseDouyuRoomId('https://www.douyu.com/9999?dyshid=1'), '9999')
  assert.equal(parseDouyuRoomId('douyu.com/123456'), '123456')
  assert.equal(parseDouyuRoomId(' 9999 '), '9999')
  assert.equal(parseDouyuRoomId('https://www.douyu.com/topic/summer'), '')
  assert.equal(parseDouyuRoomId('https://v.douyu.com/show/abc'), '')
  assert.equal(parseDouyuRoomId('https://www.douyu.com/'), '')
})

test('清晰度列表：按码率降序、去掉重复与非法项', () => {
  const list = douyuQualities([
    { rate: 3, name: '超清', bit: 2000 },
    { rate: 0, name: '原画2K60', bit: 12491 },
    { rate: 8, name: '蓝光8M', bit: 8000 },
    { rate: 12, name: '蓝光8M', bit: 8000 },
    { rate: 8, name: '蓝光8M(重复)', bit: 8000 },
    { rate: -1, name: '非法' },
    { rate: Number.NaN, name: '非法2' }
  ])
  assert.deepEqual(
    list.map((item) => item.id),
    ['0', '8', '12', '3']
  )
  assert.equal(list[0].label, '原画2K60')
  assert.deepEqual(douyuQualities(undefined), [])
})
