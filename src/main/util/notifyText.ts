/** 下载完成通知文案（纯函数，便于单测） */
export function notifyText(completed: number, failed: number): { title: string; body: string } {
  const done = Math.max(0, Math.floor(Number(completed) || 0))
  const bad = Math.max(0, Math.floor(Number(failed) || 0))
  return {
    title: bad > 0 ? 'OmniFetch · 下载完成（含失败）' : 'OmniFetch · 下载全部完成',
    body: `共 ${done} 个任务完成${bad > 0 ? `，${bad} 个失败` : ''}`
  }
}
