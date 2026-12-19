/**
 * 从剪贴板/分享文案粘贴时，链接有时会在「?」或「#」后换行。
 * 把常见的参数续行接回去，避免百度/夸克网盘因为链接被截断而丢提取码或目录参数。
 */
export function rejoinBrokenUrls(text: string): string {
  return String(text || '').replace(
    /(https?:\/\/[^\s"'<>]*[?&=#/])\s*\r?\n\s*((?:pwd|password|passcode|code|list|path|vmode|surl)[=/][^\s"'<>]*)/gi,
    '$1$2'
  )
}
