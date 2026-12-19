import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasAuthCookie, LOGIN_RULES } from './.out/main/util/loginRules.js'

const ruleOf = (host) => LOGIN_RULES.find((r) => r.host === host)

test('匿名访客 Cookie 不算登录', () => {
  // 这些是各站点给未登录访客也会下发的 Cookie
  const guest = ['buvid3', 'buvid4', 'b_nut', 'bili_ticket', '_uuid', 'PVID']
  assert.equal(hasAuthCookie(guest, ruleOf('bilibili.com')), false)

  const dyGuest = ['ttwid', 'odin_tt', 'UIFID', 'passport_csrf_token', 's_v_web_id']
  assert.equal(hasAuthCookie(dyGuest, ruleOf('douyin.com')), false)

  const xhsGuest = ['a1', 'webId', 'gid', 'xsecappid', 'abRequestId', 'loadts']
  assert.equal(hasAuthCookie(xhsGuest, ruleOf('xiaohongshu.com')), false)

  const neteaseGuest = ['NMTID', 'JSESSIONID-WYYY', 'sDeviceId', 'WEVNSM']
  assert.equal(hasAuthCookie(neteaseGuest, ruleOf('music.163.com')), false)

  const baiduGuest = ['BAIDUID', 'BAIDUID_BFESS', 'BIDUPSID', 'H_PS_PSSID', 'PANWEB']
  assert.equal(hasAuthCookie(baiduGuest, ruleOf('pan.baidu.com')), false)
})

test('真正的登录 Cookie 能被识别', () => {
  assert.equal(hasAuthCookie(['buvid3', 'SESSDATA'], ruleOf('bilibili.com')), true)
  assert.equal(hasAuthCookie(['ttwid', 'sessionid'], ruleOf('douyin.com')), true)
  assert.equal(hasAuthCookie(['ttwid', 'sid_tt'], ruleOf('douyin.com')), true)
  assert.equal(hasAuthCookie(['a1', 'web_session'], ruleOf('xiaohongshu.com')), true)
  assert.equal(hasAuthCookie(['BAIDUID', 'BDUSS'], ruleOf('pan.baidu.com')), true)
  assert.equal(hasAuthCookie(['NMTID', 'MUSIC_U'], ruleOf('music.163.com')), true)
  assert.equal(hasAuthCookie(['SUB'], ruleOf('weibo.com')), true)
  assert.equal(hasAuthCookie(['z_c0'], ruleOf('zhihu.com')), true)
  assert.equal(hasAuthCookie(['SID'], ruleOf('youtube.com')), true)
})

test('需要在线二次确认的站点：小红书与百度网盘', () => {
  const needVerify = LOGIN_RULES.filter((r) => r.needsVerify).map((r) => r.host)
  assert.deepEqual(needVerify, ['xiaohongshu.com', 'pan.baidu.com'])
})

test('每个规则都有站点名与登录 Cookie 名单', () => {
  for (const rule of LOGIN_RULES) {
    assert.ok(rule.host && rule.label, 'host/label 不能为空')
    assert.ok(rule.auth.length > 0, rule.host + ' 缺少登录 Cookie 名单')
  }
})
