import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Icon } from '../icons'
import type { NetdiskAccount, NetdiskLoginQr } from '../../../shared/netdisk'

type Phase = 'loading' | 'qr' | 'scanned' | 'confirmed' | 'expired' | 'rejected' | 'error' | 'logged'

interface Props {
  onClose: () => void
  onToast: (text: string, kind?: 'ok' | 'err' | 'info') => void
  /** 扫码确认成功后回调：调用方可以借此刷新解析结果里的登录提示 */
  onLoggedIn?: () => void
}

const POLL_MS = 1600

/**
 * 123 云盘扫码登录：下载接口只认扫码换来的令牌（浏览器 Cookie 用不了），
 * 所以这里在主进程生成二维码、轮询扫码结果，成功后令牌加密保存在本机。
 */
export function NetdiskLoginModal({ onClose, onToast, onLoggedIn }: Props) {
  const modalRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [phase, setPhase] = useState<Phase>('loading')
  const [qr, setQr] = useState<NetdiskLoginQr | null>(null)
  const [account, setAccount] = useState<NetdiskAccount | null>(null)
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)

  // 弹窗可访问性：打开时把焦点移进来，Tab 循环留在弹窗内，Esc / 外部点击关闭，关闭后焦点还原
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const node = modalRef.current
    node?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab' || !node) return
      const focusable = [...node.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      if (!focusable.length) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      previous?.focus?.()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms)
      })

    /** 本次流程的二维码（不能用 state，闭包里拿到的永远是初始值） */
    let activeQr: NetdiskLoginQr | null = null

    const run = async (): Promise<void> => {
      setMessage('')
      setQr(null)
      setPhase('loading')
      try {
        const state = await api.netdiskLoginState()
        if (cancelled) return
        if (state.loggedIn) {
          setAccount(state.account ?? null)
          setPhase('logged')
          return
        }
        const next = await api.netdiskLoginStart()
        if (cancelled) return
        activeQr = next
        setQr(next)
        setPhase('qr')
      } catch (err) {
        if (cancelled) return
        setMessage((err as Error).message || '生成登录二维码失败')
        setPhase('error')
        return
      }

      let networkErrors = 0
      while (!cancelled) {
        await sleep(POLL_MS)
        if (cancelled) return
        if (!activeQr) continue
        try {
          const result = await api.netdiskLoginPoll(activeQr.uniId)
          if (cancelled) return
          networkErrors = 0
          if (result.status === 'confirmed') {
            setAccount(result.account)
            setPhase('confirmed')
            onToast('123 云盘登录成功，现在可以下载分享里的文件了', 'ok')
            onLoggedIn?.()
            await sleep(900)
            if (!cancelled) onClose()
            return
          }
          if (result.status === 'scanned') {
            setPhase('scanned')
            continue
          }
          if (result.status === 'expired' || result.status === 'rejected') {
            setPhase(result.status)
            return
          }
        } catch (err) {
          if (cancelled) return
          networkErrors += 1
          if (networkErrors >= 3) {
            setMessage((err as Error).message || '查询扫码结果失败')
            setPhase('error')
            return
          }
        }
      }
    }

    void run()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // attempt 只用于「重新获取二维码」时重跑整段流程
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt])

  const retry = (): void => setAttempt((value) => value + 1)

  const logout = async (): Promise<void> => {
    try {
      await api.netdiskLogout()
      onToast('已退出 123 云盘登录', 'info')
      retry()
    } catch (err) {
      onToast('退出登录失败：' + (err as Error).message, 'err')
    }
  }

  const statusText: Record<Phase, string> = {
    loading: '正在生成二维码…',
    qr: '请用 123云盘 App 或微信扫码',
    scanned: '已扫码，请在手机上确认登录',
    confirmed: '登录成功',
    expired: '二维码已过期，请重新获取',
    rejected: '扫码登录被拒绝，请重新获取二维码',
    error: message || '登录失败，请重试',
    logged: '已登录'
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal netdisk-login-modal"
        ref={modalRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="netdisk-login-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="modal-head">
          <div className="modal-title-wrap">
            <h3 className="modal-title" id="netdisk-login-title">登录 123 云盘</h3>
            <div className="modal-sub">
              123 云盘的下载接口需要登录令牌，登录一次即可长期复用（令牌加密保存在本机）
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭" aria-label="关闭">
            <Icon name="close" size={18} />
          </button>
        </header>

        <div className="modal-body netdisk-login-body">
          {phase === 'logged' || phase === 'confirmed' ? (
            <div className="netdisk-login-account">
              <div className="netdisk-login-avatar">
                <Icon name="shield" size={26} />
              </div>
              <div className="netdisk-login-account-info">
                <div className="netdisk-login-account-name">
                  {account?.nickname || '123 云盘账号'}
                  {account?.vip ? <span className="chip chip-vip">{account.vipLabel || 'VIP'}</span> : null}
                </div>
                <div className="netdisk-login-account-hint">
                  {phase === 'confirmed' ? '登录成功，正在关闭窗口…' : '已登录：下载网盘分享时会自动使用该账号'}
                </div>
              </div>
              {phase === 'logged' ? (
                <button className="btn btn-sm" onClick={() => void logout()}>
                  退出登录
                </button>
              ) : null}
            </div>
          ) : (
            <div className="netdisk-login-qr-wrap">
              <div className="netdisk-login-qr">
                {phase === 'loading' || !qr ? (
                  <div className="netdisk-login-qr-placeholder">
                    <Icon name="download" size={28} />
                  </div>
                ) : (
                  <img src={qr.qrImage} alt="123 云盘登录二维码" draggable={false} />
                )}
              </div>
              <div className={'netdisk-login-status' + (phase === 'error' ? ' is-error' : '')}>
                {statusText[phase]}
              </div>
              {phase === 'qr' || phase === 'scanned' ? (
                <div className="field-hint">扫码后请在手机上确认；二维码约 2 分钟内有效</div>
              ) : null}
              {phase === 'expired' || phase === 'rejected' || phase === 'error' ? (
                <button className="btn btn-primary btn-sm" onClick={retry}>
                  <Icon name="refresh" size={15} /> 重新获取二维码
                </button>
              ) : null}
            </div>
          )}

          <div className="netdisk-login-note">
            夸克网盘、百度网盘、Mega 不需要在这里登录：点资源卡片上的「登录」会在内置浏览器里打开对应网站，登录后关闭窗口即可。
          </div>
        </div>
      </div>
    </div>
  )
}
