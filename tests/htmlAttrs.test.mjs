import { test } from 'node:test'
import assert from 'node:assert/strict'

import { attrOf, inlineImgSrc } from './.out/main/util/htmlAttrs.js'

test('attrOf 只匹配独立属性名，不误命中 data-src / srcset', () => {
  const tag = '<img data-src="/lazy.png" srcset="/a.png 2x" src="/real.png">'
  assert.equal(attrOf(tag, 'src'), '/real.png')
  assert.equal(attrOf('<img srcset="/a.png 2x" src="/b.png">', 'src'), '/b.png')
  assert.equal(attrOf('<img data-src="/lazy.png">', 'src'), '')
  assert.equal(attrOf('<link rel="stylesheet" href="/a.css">', 'href'), '/a.css')
})

test('inlineImgSrc 替换真实 src 并移除 srcset，保留 data-src 原值', () => {
  const tag = '<img srcset="/i.png 2x" data-src="/data-image.png" src="/i.png">'
  const out = inlineImgSrc(tag, 'data:image/png;base64,AAA')
  assert.equal(out, '<img data-src="/data-image.png" src="data:image/png;base64,AAA">')
})

test('inlineImgSrc 对 data-src 在 src 之后的标签同样正确', () => {
  const tag = '<img alt="x" src="/i.png" data-src="/lazy.png" srcset="/i.png 2x">'
  const out = inlineImgSrc(tag, 'data:image/png;base64,BBB')
  assert.equal(out, '<img alt="x" src="data:image/png;base64,BBB" data-src="/lazy.png">')
})
