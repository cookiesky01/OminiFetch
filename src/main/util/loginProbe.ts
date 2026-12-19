/**
 * 网盘「是否真的还登录着」的在线探测结果解析。
 *
 * 单独放在这里是因为要在 node:test 里直接跑（不加载 electron）。
 */

/**
 * 百度网盘：`/api/gettemplatevariable` 未登录返回 `{"errno":-6,"result":[]}`，
 * 登录后返回 `errno=0` 且 `result` 里带用户名（按 fields 顺序的数组，或对象）。
 * BDUSS 会在服务端先失效，只看 Cookie 名会把「看起来已登录、实际已掉线」标成已登录。
 */
export function parseBaiduLoginProbe(text: string): boolean {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return false
  }
  if (!json || typeof json !== 'object') return false
  const body = json as { errno?: unknown; result?: unknown }
  if (body.errno !== 0) return false
  const result = body.result
  if (Array.isArray(result)) return typeof result[0] === 'string' && result[0].trim().length > 0
  if (result && typeof result === 'object') {
    const username = (result as { username?: unknown }).username
    return typeof username === 'string' && username.trim().length > 0
  }
  return false
}
