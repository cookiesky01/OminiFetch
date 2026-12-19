import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  compareVersions,
  isNewerVersion,
  normalizeVersion,
  parseGithubRelease,
  cleanReleaseNotes
} from './.out/main/util/updateCheck.js'

function release(overrides = {}) {
  return {
    tag_name: 'v1.8.0',
    body: '## 更新\n- 修复若干问题',
    draft: false,
    prerelease: false,
    published_at: '2026-12-20T01:02:03Z',
    assets: [
      {
        name: 'OmniFetch-1.8.0-Setup.exe',
        browser_download_url:
          'https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe',
        size: 120 * 1024 * 1024,
        digest: 'sha256:' + 'a'.repeat(64)
      }
    ],
    ...overrides
  }
}

test('版本号规范化与比较', () => {
  assert.equal(normalizeVersion('v1.8.0'), '1.8.0')
  assert.equal(normalizeVersion('1.8.0-beta.2'), '1.8.0-beta.2')
  assert.equal(normalizeVersion('release-1.8.0'), '')
  assert.equal(normalizeVersion('1.8'), '1.8')
  assert.equal(normalizeVersion('1'), '')
  assert.equal(compareVersions('1.8.0', '1.7.1'), 1)
  assert.equal(compareVersions('1.7.1', '1.7.1'), 0)
  assert.equal(compareVersions('1.8.0-beta.1', '1.8.0'), -1)
  assert.equal(compareVersions('1.8.0-beta.10', '1.8.0-beta.2'), 1)
  assert.equal(isNewerVersion('1.8.0', '1.7.1'), true)
  assert.equal(isNewerVersion('1.7.1', '1.7.1'), false)
  assert.equal(isNewerVersion('bad', '1.7.1'), false)
})

test('解析 GitHub Release：版本、直链、SHA-256 与说明', () => {
  const parsed = parseGithubRelease(release())
  assert.ok(parsed)
  assert.equal(parsed.version, '1.8.0')
  assert.equal(parsed.installer, 'OmniFetch-1.8.0-Setup.exe')
  assert.equal(parsed.url, 'https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe')
  assert.equal(parsed.sha256, 'a'.repeat(64))
  assert.equal(parsed.releaseDate, '2026-12-20')
  assert.match(parsed.notes, /修复若干问题/)
  assert.deepEqual(parsed.mirrors, [
    'https://ghproxy.net/https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe',
    'https://gh-proxy.com/https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe',
    'https://ghfast.top/https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe'
  ])
})

test('忽略草稿、预发布和不匹配的资产', () => {
  assert.equal(parseGithubRelease(release({ draft: true })), null)
  assert.equal(parseGithubRelease(release({ prerelease: true })), null)
  assert.equal(
    parseGithubRelease(
      release({
        tag_name: 'v1.8.1',
        assets: [
          {
            name: 'OmniFetch-1.8.0-Setup.exe',
            browser_download_url:
              'https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.1/OmniFetch-1.8.0-Setup.exe',
            size: 120 * 1024 * 1024
          }
        ]
      })
    ),
    null
  )
  assert.equal(
    parseGithubRelease(
      release({
        assets: [
          {
            name: 'OmniFetch-1.8.0-Setup.exe.blockmap',
            browser_download_url:
              'https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe.blockmap',
            size: 100
          }
        ]
      })
    ),
    null
  )
  assert.equal(
    parseGithubRelease(
      release({
        assets: [
          {
            name: 'OmniFetch-1.8.0-Setup.exe',
            browser_download_url: 'https://evil.example.com/OmniFetch-1.8.0-Setup.exe',
            size: 120 * 1024 * 1024
          }
        ]
      })
    ),
    null
  )
})

test('无 digest 的旧资产不伪造 SHA-256；tag 不匹配则拒绝', () => {
  const parsed = parseGithubRelease(
    release({
      assets: [
        {
          name: 'OmniFetch-1.8.0-Setup.exe',
          browser_download_url:
            'https://github.com/cookiesky01/OminiFetch/releases/download/v1.8.0/OmniFetch-1.8.0-Setup.exe',
          size: 120 * 1024 * 1024
        }
      ]
    })
  )
  assert.ok(parsed)
  assert.equal(parsed.sha256, undefined)
  assert.equal(parseGithubRelease(release({ tag_name: '1.8.0' }))?.version, '1.8.0')
})

test('更新说明清理：空串与超长截断', () => {
  assert.equal(cleanReleaseNotes('  \n '), undefined)
  const long = 'x'.repeat(2000)
  const notes = cleanReleaseNotes(long)
  assert.equal(notes?.length, 1501)
  assert.ok(notes?.endsWith('…'))
})
