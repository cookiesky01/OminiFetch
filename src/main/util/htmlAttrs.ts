/**
 * 读取 HTML 标签上的属性值。
 * 属性名必须位于空白之后：避免查 `src` 时误命中 `data-src` / `srcset` 等属性。
 */
export function attrOf(tag: string, name: string): string {
  const m = new RegExp('\\s' + name + '\\s*=\\s*["\']([^"\']+)["\']', 'i').exec(tag)
  return m ? m[1] : ''
}

/**
 * 把 img 标签的 src 替换为 data URI，并移除 srcset / data-srcset。
 * 只替换真正的 src 属性，保留 data-src 等懒加载属性原值不变。
 */
export function inlineImgSrc(tag: string, dataUri: string): string {
  return tag
    .replace(/(\ssrc\s*=\s*)(["'])[^"']*\2/i, (_m, prefix: string, quote: string) => prefix + quote + dataUri + quote)
    .replace(/\s(srcset|data-srcset)\s*=\s*["'][^"']*["']/gi, '')
}
